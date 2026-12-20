import { BadRequestException, Body, Controller, Get, HttpCode, Injectable, Logger, Module, OnModuleInit, Param, Patch, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { env } from '../../config/env';
import { Db } from '../../database/database.service';
import { AuthUser, CurrentUser, ObjectIdPipe, oid, paginate, paginationSchema, ZodPipe } from '../../common/http';
import { AuditService } from '../audit/audit.service';
import { AgentFatalError, AgentRegistry } from '../orchestrator/agent-registry';
import { OrchestratorService } from '../orchestrator/orchestrator.service';
import type { ScopedProfile } from '../privacy/permission-gateway.service';
import { politeFetch } from '../funding/polite-fetch';
import { normaliseDoi, squash } from '../cv/normaliser';
import {
  ExtractedExternalProfile,
  parseExternalProfileUrl,
  parseGoogleScholarHtml,
  parseResearchGateHtml,
  researchGateSlugToName,
} from './profile-import';

const COUNTRY_CODES: Record<string, string> = {
  'United Kingdom': 'GB', 'United States': 'US', Canada: 'CA', Australia: 'AU', 'New Zealand': 'NZ', Germany: 'DE', France: 'FR', Netherlands: 'NL',
  Sweden: 'SE', Finland: 'FI', Switzerland: 'CH', Japan: 'JP', 'South Korea': 'KR', China: 'CN', Singapore: 'SG', Ireland: 'IE', Norway: 'NO',
  Denmark: 'DK', Belgium: 'BE', Austria: 'AT', Spain: 'ES', Italy: 'IT', Portugal: 'PT', 'South Africa': 'ZA', Nigeria: 'NG', Kenya: 'KE', Ghana: 'GH',
};

@Injectable()
export class ResearchService implements OnModuleInit {
  private readonly logger = new Logger('ResearchMatching');
  constructor(
    private readonly db: Db,
    private readonly registry: AgentRegistry,
    private readonly audit: AuditService,
  ) {}

  onModuleInit() {
    this.registry.register({
      name: 'research_matching',
      task: 'refresh',
      description: 'Finds potential supervisors (OpenAlex), active UK-funded projects (GtR), research groups and advertised positions matching approved research interests.',
      input: z.object({}),
      output: z.object({ summary: z.string(), supervisors: z.number(), projects: z.number(), groups: z.number(), positions: z.number() }),
      scopes: ['research_interests'],
      optionalScopes: ['academic_qualifications', 'research_publications'],
      background: true,
      maxAttempts: 3,
      failureHandling: 'Each external source is queried independently; a failing source is reported without discarding results from the others. Retries with backoff.',
      handler: async (ctx) => this.refresh(ctx.userId!, await ctx.profile()),
    });
    this.registry.register({
      name: 'research_matching',
      task: 'import_orcid',
      description: 'Imports public works from the user’s ORCID record as publications pending user confirmation.',
      input: z.object({ orcidId: z.string().regex(/^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/) }),
      output: z.object({ summary: z.string(), imported: z.number(), skipped: z.number() }),
      scopes: ['research_publications'],
      maxAttempts: 2,
      failureHandling: 'ORCID errors are surfaced to the user; nothing is imported partially without review.',
      handler: async (ctx, input) => this.importOrcid(ctx.userId!, await ctx.profile(), input.orcidId),
    });
    this.registry.register({
      name: 'research_matching',
      task: 'verify_publications',
      description: 'Verifies publication DOIs against Crossref and records citation counts with their source.',
      input: z.object({}),
      output: z.object({ summary: z.string(), verified: z.number(), mismatched: z.number() }),
      scopes: ['research_publications'],
      background: true,
      maxAttempts: 2,
      failureHandling: 'Unverifiable DOIs are left unverified (never removed) and flagged for the user.',
      handler: async (ctx) => this.verifyPublications(ctx.userId!, await ctx.profile()),
    });
    this.registry.register({
      name: 'research_matching',
      task: 'import_profile',
      description: 'Imports publications and citation metrics from a public Google Scholar or ResearchGate profile URL for user review.',
      input: z.object({ url: z.string().url() }),
      output: z.object({
        summary: z.string(),
        provider: z.enum(['google_scholar', 'researchgate']),
        usedFallback: z.boolean(),
        authorName: z.string().optional(),
        metrics: z.object({
          totalCitations: z.number().optional(),
          hIndex: z.number().optional(),
          i10Index: z.number().optional(),
        }),
        imported: z.number(),
        updated: z.number(),
        skipped: z.number(),
      }),
      scopes: ['research_publications'],
      maxAttempts: 2,
      failureHandling: 'Bot blocks or unreachable profiles are surfaced clearly; nothing is confirmed automatically.',
      handler: async (ctx, input) => this.importExternalProfile(ctx.userId!, await ctx.profile(), input.url),
    });
  }

  private openalex(path: string, params: Record<string, string>) {
    const url = new URL(`https://api.openalex.org/${path}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    if (env().OPENALEX_API_KEY) url.searchParams.set('api_key', env().OPENALEX_API_KEY!);
    if (env().OPENALEX_MAILTO) url.searchParams.set('mailto', env().OPENALEX_MAILTO!);
    return politeFetch(url.toString(), { skipRobots: true }).then((r) => {
      if (r.status === 429) throw new Error('OpenAlex rate limit reached; set OPENALEX_API_KEY for a dedicated budget');
      if (r.status !== 200) throw new Error(`OpenAlex returned HTTP ${r.status}`);
      return JSON.parse(r.body) as { results: any[]; group_by?: any[] };
    });
  }

  private interests(p: ScopedProfile): string[] {
    const topics = (p.researchInterests ?? []).map((r: any) => r.topic as string);
    const fromGoals = ((p.goals as any)?.targetDisciplines ?? []) as string[];
    return [...new Set([...topics, ...fromGoals])].filter(Boolean).slice(0, 6);
  }

  private async upsertMatch(userId: string, m: { kind: string; source: string; externalId: string; name: string; institution?: string; country?: string; url?: string; topics: string[]; score: number; rationale: string; metrics?: Record<string, unknown> }) {
    await this.db.researchMatches.updateOne(
      { userId: oid(userId), kind: m.kind, source: m.source, externalId: m.externalId },
      { $set: { name: m.name, institution: m.institution, country: m.country, url: m.url, topics: m.topics, score: Math.round(m.score), rationale: m.rationale, metrics: m.metrics }, $setOnInsert: { status: 'new' } },
      { upsert: true },
    );
  }

  async refresh(userId: string, profile: ScopedProfile) {
    const interests = this.interests(profile);
    if (!interests.length) throw new AgentFatalError('Add at least one research interest to discover supervisors and research groups.');
    const countries: string[] = ((profile.goals as any)?.targetCountries ?? []).map((c: string) => COUNTRY_CODES[c]).filter(Boolean);
    const counts = { supervisors: 0, projects: 0, groups: 0, positions: 0 };
    const errors: string[] = [];

    // 1. Resolve interests to OpenAlex topics
    const topicIds = new Map<string, string>();
    for (const interest of interests) {
      try {
        const res = await this.openalex('topics', { search: interest, per_page: '2', select: 'id,display_name' });
        for (const t of res.results) topicIds.set(t.id.replace('https://openalex.org/', ''), t.display_name);
      } catch (e) {
        errors.push(`OpenAlex topics: ${(e as Error).message}`);
        break;
      }
    }

    // 2. Potential supervisors: active academics publishing on those topics
    if (topicIds.size) {
      try {
        const filter = [`topics.id:${[...topicIds.keys()].slice(0, 6).join('|')}`, 'last_known_institutions.type:education', ...(countries.length ? [`last_known_institutions.country_code:${countries.join('|')}`] : [])].join(',');
        const res = await this.openalex('authors', { filter, sort: 'cited_by_count:desc', per_page: '50', select: 'id,display_name,orcid,last_known_institutions,summary_stats,topics,counts_by_year,works_count' });
        for (const a of res.results) {
          const recent = (a.counts_by_year ?? []).filter((c: any) => c.year >= new Date().getFullYear() - 2).reduce((s: number, c: any) => s + (c.works_count ?? 0), 0);
          if (recent === 0) continue;
          const shared = (a.topics ?? []).filter((t: any) => topicIds.has(t.id.replace('https://openalex.org/', ''))).map((t: any) => t.display_name);
          const inst = a.last_known_institutions?.[0];
          const score = Math.min(100, shared.length * 25 + Math.min(recent, 20) * 1.5 + Math.min(a.summary_stats?.h_index ?? 0, 40) * 0.5);
          await this.upsertMatch(userId, {
            kind: 'supervisor', source: 'openalex', externalId: a.id, name: a.display_name, institution: inst?.display_name, country: inst?.country_code, url: a.orcid ?? a.id,
            topics: shared.length ? shared : (a.topics ?? []).slice(0, 3).map((t: any) => t.display_name), score,
            rationale: `Publishes on ${shared.slice(0, 3).join(', ') || 'related topics'}; ${recent} works in the last two years.`,
            metrics: { hIndex: a.summary_stats?.h_index, worksCount: a.works_count, recentWorks: recent },
          });
          counts.supervisors++;
        }
      } catch (e) {
        errors.push(`OpenAlex authors: ${(e as Error).message}`);
      }

      // 3. Research groups: institutions most active on these topics recently
      try {
        const res = await this.openalex('works', { filter: `topics.id:${[...topicIds.keys()].slice(0, 6).join('|')},from_publication_date:${new Date().getFullYear() - 3}-01-01${countries.length ? `,institutions.country_code:${countries.join('|')}` : ''}`, group_by: 'authorships.institutions.lineage', per_page: '25' });
        const max = res.group_by?.[0]?.count ?? 1;
        for (const g of (res.group_by ?? []).slice(0, 20)) {
          await this.upsertMatch(userId, { kind: 'research_group', source: 'openalex', externalId: g.key, name: g.key_display_name, url: g.key, topics: [...topicIds.values()].slice(0, 3), score: Math.round((g.count / max) * 100), rationale: `${g.count} recent publications on your topics.`, metrics: { recentWorks: g.count } });
          counts.groups++;
        }
      } catch (e) {
        errors.push(`OpenAlex institutions: ${(e as Error).message}`);
      }
    }

    // 4. Active UKRI-funded projects (Gateway to Research v3) and their investigators
    for (const interest of interests.slice(0, 4)) {
      try {
        const res = await politeFetch(`https://gtr.ukri.org/api/v3/awards?query=${encodeURIComponent(interest)}`, { skipRobots: true });
        if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
        const awards = (JSON.parse(res.body).awardList ?? []).map((x: any) => x.awardListItem).filter((a: any) => a.projectStatus === 'Active');
        for (const a of awards) {
          await this.upsertMatch(userId, {
            kind: 'funded_project', source: 'gtr', externalId: a.id, name: a.projectTitle, institution: a.leadOrgName, country: 'GB', url: `https://gtr.ukri.org${a.uiPath}`,
            topics: [interest], score: 70 + (a.grantCategory === 'Studentship' ? 20 : 0),
            rationale: `Active ${a.grantCategory ?? 'award'} funded by ${a.fundingOrgName}; led by ${a.leadPersonName?.preferredName ?? 'unknown'} (${a.leadOrgName}). Ends ${a.endDate?.slice(0, 10) ?? 'n/a'}.`,
            metrics: { value: a.totalGrantValue, funder: a.fundingOrgName, endDate: a.endDate, leadPerson: a.leadPersonName?.preferredName },
          });
          counts.projects++;
          if (a.leadPersonName?.preferredName && a.leadPersonId) {
            await this.upsertMatch(userId, { kind: 'supervisor', source: 'gtr', externalId: a.leadPersonId, name: a.leadPersonName.preferredName, institution: a.leadOrgName, country: 'GB', url: `https://gtr.ukri.org${a.leadPersonUiPath}`, topics: [interest], score: 65, rationale: `Leads an active UKRI-funded project: "${a.projectTitle}".`, metrics: { activeAwards: 1 } });
            counts.supervisors++;
          }
        }
      } catch (e) {
        errors.push(`GtR: ${(e as Error).message}`);
      }
    }

    // 5. Advertised doctoral/research positions already discovered (EURAXESS etc.)
    const positions = await this.db.opportunities
      .find({ fundingTypes: 'research_position', status: { $in: ['open', 'unknown'] }, duplicateOf: null, $text: { $search: interests.join(' ') } }, { score: { $meta: 'textScore' }, title: 1, university: 1, country: 1, sourceUrl: 1, deadline: 1 })
      .sort({ score: { $meta: 'textScore' } })
      .limit(25)
      .lean()
      .catch(() => [] as any[]);
    for (const p of positions) {
      await this.upsertMatch(userId, { kind: 'position', source: 'euraxess', externalId: String(p._id), name: p.title, institution: p.university, country: p.country, url: `/opportunities/${p._id}`, topics: interests.slice(0, 2), score: Math.min(100, Math.round((p.score ?? 1) * 20)), rationale: `Advertised position${p.deadline ? `, deadline ${new Date(p.deadline).toISOString().slice(0, 10)}` : ''}.` });
      counts.positions++;
    }

    if (!counts.supervisors && !counts.projects && !counts.groups && errors.length) throw new Error(errors.join('; '));
    return { summary: `${counts.supervisors} potential supervisors, ${counts.projects} funded projects, ${counts.groups} research groups, ${counts.positions} positions${errors.length ? ` (partial: ${errors.join('; ')})` : ''}`, ...counts };
  }

  async importOrcid(userId: string, profile: ScopedProfile, orcidId: string) {
    const res = await politeFetch(`https://pub.orcid.org/v3.0/${orcidId}/works`, { headers: { accept: 'application/json' }, skipRobots: true });
    if (res.status === 404) throw new AgentFatalError('ORCID iD not found');
    if (res.status !== 200) throw new Error(`ORCID returned HTTP ${res.status}`);
    const groups = (JSON.parse(res.body).group ?? []) as any[];
    const existing = new Set((profile.publications ?? []).map((p: any) => p.doi ?? squash(p.title)));
    const pending = await this.db.publications.find({ userId: oid(userId), status: 'pending_review' }, { doi: 1, title: 1 }).lean();
    for (const p of pending) existing.add(p.doi ?? squash(p.title));
    let imported = 0;
    let skipped = 0;
    for (const g of groups) {
      const w = g['work-summary']?.[0];
      if (!w?.title?.title?.value) continue;
      const doiId = (g['external-ids']?.['external-id'] ?? []).find((x: any) => x['external-id-type'] === 'doi');
      const doi = normaliseDoi(doiId?.['external-id-value']);
      const title = w.title.title.value as string;
      if (existing.has(doi ?? '') || existing.has(squash(title))) {
        skipped++;
        continue;
      }
      const pd = w['publication-date'];
      await this.db.publications.create({
        userId: oid(userId),
        status: 'pending_review',
        title,
        venue: w['journal-title']?.value,
        venueType: /conference/.test(w.type ?? '') ? 'conference' : /journal/.test(w.type ?? '') ? 'journal' : /preprint/.test(w.type ?? '') ? 'preprint' : 'other',
        publicationDate: [pd?.year?.value, pd?.month?.value].filter(Boolean).join('-') || undefined,
        doi: doi ?? undefined,
        url: w.url?.value,
        provenance: { source: 'orcid', sourceRef: `https://orcid.org/${orcidId} put-code ${w['put-code']}`, extractionMethod: 'api', verificationStatus: 'externally_verified', confidence: 0.95, userConfirmed: false },
      });
      imported++;
    }
    await this.db.academicProfiles.updateOne({ userId: oid(userId) }, { $set: { orcidId } });
    await this.audit.log({ userId, actor: 'agent:research_matching', action: 'research.orcid_imported', metadata: { orcidId, imported, skipped } });
    return { summary: `Imported ${imported} works from ORCID for your review (${skipped} already present)`, imported, skipped };
  }

  async verifyPublications(userId: string, profile: ScopedProfile) {
    let verified = 0;
    let mismatched = 0;
    for (const p of (profile.publications ?? []).filter((x: any) => x.doi)) {
      try {
        const res = await politeFetch(`https://api.crossref.org/works/${encodeURIComponent(p.doi)}`, { skipRobots: true });
        if (res.status === 404) {
          mismatched++;
          await this.db.publications.updateOne({ _id: oid(p._id) }, { $set: { doiVerified: false, 'provenance.verificationStatus': 'disputed' } });
          continue;
        }
        if (res.status !== 200) continue;
        const msg = JSON.parse(res.body).message;
        const title = (msg.title?.[0] ?? '') as string;
        const sameTitle = squash(title).slice(0, 40) === squash(p.title).slice(0, 40) || squash(title).includes(squash(p.title).slice(0, 30));
        await this.db.publications.updateOne(
          { _id: oid(p._id) },
          { $set: { doiVerified: sameTitle, citationCount: msg['is-referenced-by-count'], citationSource: 'crossref', citationCheckedAt: new Date(), ...(sameTitle ? { 'provenance.verificationStatus': 'externally_verified' } : { 'provenance.verificationStatus': 'disputed' }) } },
        );
        sameTitle ? verified++ : mismatched++;
      } catch (e) {
        this.logger.warn(`Crossref DOI check failed: ${(e as Error).message}`);
      }
    }
    return { summary: `${verified} DOI(s) verified via Crossref, ${mismatched} need attention`, verified, mismatched };
  }

  private async fetchOpenAlexAuthorByName(name: string): Promise<ExtractedExternalProfile | null> {
    const authorsRes = await this.openalex('authors', {
      search: name,
      per_page: '3',
      select: 'id,display_name,last_known_institutions,summary_stats,cited_by_count',
    });
    const author = authorsRes.results?.[0];
    if (!author?.id) return null;
    const authorId = String(author.id).replace('https://openalex.org/', '');
    const worksRes = await this.openalex('works', {
      filter: `authorships.author.id:${authorId}`,
      sort: 'cited_by_count:desc',
      per_page: '100',
      select: 'id,title,publication_year,doi,cited_by_count,primary_location,authorships,type',
    });
    const papers = (worksRes.results ?? [])
      .filter((w: any) => w.title)
      .map((w: any) => {
        const venue = w.primary_location?.source?.display_name as string | undefined;
        const doi = normaliseDoi(w.doi) ?? undefined;
        return {
          title: String(w.title),
          authors: (w.authorships ?? []).map((a: any) => a.author?.display_name).filter(Boolean) as string[],
          venue,
          venueType: (w.type === 'proceedings-article' ? 'conference' : w.type === 'preprint' ? 'preprint' : w.type === 'article' ? 'journal' : 'other') as 'journal' | 'conference' | 'preprint' | 'other',
          publicationDate: w.publication_year ? String(w.publication_year) : undefined,
          doi,
          url: w.primary_location?.landing_page_url ?? (doi ? `https://doi.org/${doi}` : w.id),
          citationCount: typeof w.cited_by_count === 'number' ? w.cited_by_count : undefined,
        };
      });
    return {
      authorName: author.display_name,
      affiliation: author.last_known_institutions?.[0]?.display_name,
      metrics: {
        totalCitations: typeof author.cited_by_count === 'number' ? author.cited_by_count : undefined,
        hIndex: typeof author.summary_stats?.h_index === 'number' ? author.summary_stats.h_index : undefined,
        i10Index: typeof author.summary_stats?.i10_index === 'number' ? author.summary_stats.i10_index : undefined,
      },
      papers,
    };
  }

  async importExternalProfile(userId: string, profile: ScopedProfile, rawUrl: string) {
    const parsed = parseExternalProfileUrl(rawUrl);
    if (!parsed) {
      throw new AgentFatalError('Enter a valid Google Scholar profile URL (scholar.google.com/citations?user=...) or ResearchGate profile URL (researchgate.net/profile/...).');
    }

    const browserHeaders = {
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'accept-language': 'en-US,en;q=0.9',
      'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    };

    let extracted: ExtractedExternalProfile = { metrics: {}, papers: [] };
    let usedFallback = false;

    if (parsed.provider === 'google_scholar') {
      const allPapers: ExtractedExternalProfile['papers'] = [];
      for (let cstart = 0; cstart < 300; cstart += 100) {
        const pageUrl = `${parsed.normalisedUrl}&cstart=${cstart}&pagesize=100`;
        const res = await politeFetch(pageUrl, { headers: browserHeaders, skipRobots: true });
        if (res.status === 429 || res.status === 403 || /gs_captcha|unusual traffic|not a robot/i.test(res.body)) {
          if (cstart === 0) {
            throw new AgentFatalError('Google Scholar temporarily blocked automated access to this profile. Try again later or import via ORCID.');
          }
          break;
        }
        if (res.status === 404) throw new AgentFatalError('Google Scholar profile not found. Check the user ID in the link.');
        if (res.status !== 200) throw new Error(`Google Scholar returned HTTP ${res.status}`);
        const page = parseGoogleScholarHtml(res.body);
        if (cstart === 0) extracted = { authorName: page.authorName, affiliation: page.affiliation, metrics: page.metrics, papers: [] };
        allPapers.push(...page.papers);
        if (page.papers.length < 100) break;
      }
      extracted.papers = allPapers;
    } else {
      const res = await politeFetch(parsed.normalisedUrl, { headers: browserHeaders, skipRobots: true }).catch(() => ({ status: 403, body: '', url: parsed.normalisedUrl, contentType: '' }));
      if (res.status === 200 && !/cf-browser-verification|just a moment|attention required/i.test(res.body)) {
        extracted = parseResearchGateHtml(res.body);
      }
      if (!extracted.papers.length && parsed.researchGateSlug) {
        const guessName = researchGateSlugToName(parsed.researchGateSlug);
        const oa = await this.fetchOpenAlexAuthorByName(guessName).catch(() => null);
        if (oa && oa.papers.length) {
          extracted = oa;
          usedFallback = true;
        } else if (res.status === 403 || res.status === 429) {
          throw new AgentFatalError('ResearchGate blocked direct access and no matching OpenAlex record was found for this profile name. Try importing via ORCID or Google Scholar.');
        }
      }
    }

    const existingDocs = [
      ...(profile.publications ?? []),
      ...(await this.db.publications.find({ userId: oid(userId), status: 'pending_review' }).lean()),
    ];
    const byKey = new Map<string, any>();
    for (const doc of existingDocs) {
      if (doc.doi) byKey.set(normaliseDoi(doc.doi) ?? doc.doi, doc);
      if (doc.title) byKey.set(squash(doc.title), doc);
    }

    const sourceTag = usedFallback ? 'openalex' : parsed.provider;
    let imported = 0;
    let updated = 0;
    let skipped = 0;

    for (const paper of extracted.papers) {
      const keyDoi = paper.doi ? normaliseDoi(paper.doi) : null;
      const keyTitle = squash(paper.title);
      const match = (keyDoi ? byKey.get(keyDoi) : undefined) ?? byKey.get(keyTitle);

      if (match) {
        if (typeof paper.citationCount === 'number' && paper.citationCount !== match.citationCount) {
          await this.db.publications.updateOne(
            { _id: oid(String(match._id ?? match.id)) },
            { $set: { citationCount: paper.citationCount, citationSource: sourceTag, citationCheckedAt: new Date() } },
          );
          updated++;
        } else {
          skipped++;
        }
        continue;
      }

      const created = await this.db.publications.create({
        userId: oid(userId),
        status: 'confirmed',
        title: paper.title,
        authors: paper.authors,
        venue: paper.venue,
        venueType: paper.venueType,
        publicationDate: paper.publicationDate,
        doi: keyDoi ?? undefined,
        url: paper.url,
        citationCount: paper.citationCount,
        citationSource: typeof paper.citationCount === 'number' ? sourceTag : undefined,
        citationCheckedAt: typeof paper.citationCount === 'number' ? new Date() : undefined,
        provenance: {
          source: sourceTag,
          sourceRef: parsed.normalisedUrl,
          extractionMethod: usedFallback ? 'api' : 'heuristic',
          verificationStatus: usedFallback ? 'externally_verified' : 'user_confirmed',
          confidence: usedFallback ? 0.85 : 0.9,
          userConfirmed: true,
          confirmedAt: new Date(),
        },
      });
      byKey.set(keyTitle, created);
      if (keyDoi) byKey.set(keyDoi, created);
      imported++;
    }

    const field = parsed.provider === 'google_scholar' ? 'externalProfiles.googleScholarUrl' : 'externalProfiles.researchGateUrl';
    await this.db.academicProfiles.updateOne({ userId: oid(userId) }, { $set: { [field]: parsed.normalisedUrl } });
    await this.audit.log({
      userId,
      actor: 'agent:research_matching',
      action: 'research.profile_imported',
      metadata: { provider: parsed.provider, url: parsed.normalisedUrl, usedFallback, imported, updated, skipped, metrics: extracted.metrics },
    });

    const label = parsed.provider === 'google_scholar' ? 'Google Scholar' : usedFallback ? 'ResearchGate (via OpenAlex)' : 'ResearchGate';
    const citeNote = typeof extracted.metrics.totalCitations === 'number' ? ` · ${extracted.metrics.totalCitations.toLocaleString()} citations` : '';
    const hNote = typeof extracted.metrics.hIndex === 'number' ? ` · h-index ${extracted.metrics.hIndex}` : '';
    return {
      summary: `Imported ${imported} paper(s) from ${label}${updated ? `, updated citations on ${updated}` : ''} (${skipped} already present)${citeNote}${hNote}.`,
      provider: parsed.provider,
      usedFallback,
      authorName: extracted.authorName,
      metrics: extracted.metrics,
      imported,
      updated,
      skipped,
    };
  }
}

const MatchesQuery = paginationSchema.extend({
  kind: z.enum(['supervisor', 'research_group', 'funded_project', 'position']).optional(),
  status: z.enum(['new', 'saved', 'dismissed', 'contacted']).optional(),
});

@Controller('research')
export class ResearchController {
  constructor(
    private readonly db: Db,
    private readonly orchestrator: OrchestratorService,
  ) {}

  @Get('matches')
  async matches(@CurrentUser() user: AuthUser, @Query(new ZodPipe(MatchesQuery)) q: z.infer<typeof MatchesQuery>) {
    const filter: Record<string, unknown> = { userId: oid(user.id), status: q.status ?? { $ne: 'dismissed' } };
    if (q.kind) filter.kind = q.kind;
    const { skip, limit } = paginate(q.page, q.pageSize);
    const [items, total, counts] = await Promise.all([
      this.db.researchMatches.find(filter).sort({ score: -1 }).skip(skip).limit(limit).lean(),
      this.db.researchMatches.countDocuments(filter),
      this.db.researchMatches.aggregate([{ $match: { userId: oid(user.id), status: { $ne: 'dismissed' } } }, { $group: { _id: '$kind', n: { $sum: 1 } } }]),
    ]);
    return { items, total, page: q.page, pageSize: q.pageSize, counts: Object.fromEntries(counts.map((c) => [c._id, c.n])) };
  }

  @Get('supervisors')
  supervisors(@CurrentUser() user: AuthUser, @Query(new ZodPipe(MatchesQuery)) q: z.infer<typeof MatchesQuery>) {
    return this.matches(user, { ...q, kind: 'supervisor' });
  }

  @Post('refresh')
  @HttpCode(200)
  refresh(@CurrentUser() user: AuthUser) {
    return this.orchestrator.run({ agent: 'research_matching', task: 'refresh', userId: user.id, input: {} });
  }

  @Patch('matches/:id')
  async update(@CurrentUser() user: AuthUser, @Param('id', ObjectIdPipe) id: string, @Body(new ZodPipe(z.object({ status: z.enum(['new', 'saved', 'dismissed', 'contacted']) }))) body: { status: string }) {
    const r = await this.db.researchMatches.findOneAndUpdate({ _id: oid(id), userId: oid(user.id) }, { $set: { status: body.status } }, { returnDocument: 'after' }).lean();
    if (!r) throw new BadRequestException('Match not found');
    return r;
  }

  @Post('orcid/import')
  @HttpCode(200)
  importOrcid(@CurrentUser() user: AuthUser, @Body(new ZodPipe(z.object({ orcidId: z.string().regex(/^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/, 'Format: 0000-0000-0000-0000') }))) body: { orcidId: string }) {
    return this.orchestrator.run({ agent: 'research_matching', task: 'import_orcid', userId: user.id, input: body });
  }

  @Post('profile/import')
  @HttpCode(200)
  importProfile(@CurrentUser() user: AuthUser, @Body(new ZodPipe(z.object({ url: z.string().trim().url('Enter a valid profile URL') }))) body: { url: string }) {
    return this.orchestrator.run({ agent: 'research_matching', task: 'import_profile', userId: user.id, input: body });
  }

  @Post('publications/verify')
  @HttpCode(200)
  verify(@CurrentUser() user: AuthUser) {
    return this.orchestrator.run({ agent: 'research_matching', task: 'verify_publications', userId: user.id, input: {} });
  }
}

@Module({ controllers: [ResearchController], providers: [ResearchService], exports: [ResearchService] })
export class ResearchModule {}
