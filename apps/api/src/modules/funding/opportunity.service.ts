import { Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { Db } from '../../database/database.service';
import { DEGREE_LEVELS, FUNDING_TYPES, RULE_TYPES } from '../../database/funding.schemas';
import { oid } from '../../common/http';
import { fenceUntrusted, htmlToText, scanForInjection } from '../../common/untrusted';
import { AiService } from '../ai/ai.service';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.module';
import { AgentFatalError, AgentRegistry } from '../orchestrator/agent-registry';
import { OrchestratorService } from '../orchestrator/orchestrator.service';
import { CONNECTORS, FundingConnector, RawOpportunity } from './connectors';
import { politeFetch } from './polite-fetch';
import { normaliseCountry } from './classify';
import { squash } from '../cv/normaliser';

const TRACKED_FIELDS = ['title', 'deadline', 'openingDate', 'amount', 'status', 'eligibilityText', 'applicationUrl', 'degreeLevels', 'requiredDocuments'] as const;
const MATERIAL_FIELDS = new Set(['deadline', 'amount', 'status', 'eligibilityText']);

export const EnrichmentSchema = z.object({
  degreeLevels: z.array(z.enum(DEGREE_LEVELS)),
  disciplines: z.array(z.string()),
  fundingTypes: z.array(z.enum(FUNDING_TYPES)),
  amount: z.object({ min: z.number().nullable(), max: z.number().nullable(), currency: z.string().nullable(), period: z.enum(['one_off', 'annual', 'monthly', 'total', 'unknown']), text: z.string().nullable() }).nullable(),
  tuitionCoverage: z.enum(['full', 'partial', 'none', 'unknown']),
  livingStipend: z.object({ min: z.number().nullable(), max: z.number().nullable(), currency: z.string().nullable(), period: z.enum(['one_off', 'annual', 'monthly', 'total', 'unknown']), text: z.string().nullable() }).nullable(),
  travelAllowance: z.string().nullable(),
  duration: z.string().nullable(),
  deadlineIso: z.string().nullable().describe('Application deadline as ISO date if explicitly stated'),
  openingDateIso: z.string().nullable(),
  nationalityRestrictions: z.object({ mode: z.enum(['any', 'include', 'exclude', 'unknown']), countries: z.array(z.string()), text: z.string().nullable() }),
  residencyRestrictions: z.object({ mode: z.enum(['any', 'include', 'exclude', 'unknown']), countries: z.array(z.string()), text: z.string().nullable() }),
  academicRequirements: z.string().nullable(),
  researchRequirements: z.string().nullable(),
  languageRequirements: z.string().nullable(),
  selectionCriteria: z.array(z.string()),
  requiredDocuments: z.array(z.string()),
  applicationProcedure: z.string().nullable(),
  applicationQuestions: z.array(z.object({ question: z.string(), wordLimit: z.number().nullable(), mandatory: z.boolean() })),
  stacking: z.object({ policy: z.enum(['unknown', 'allowed', 'not_allowed', 'conditional']), text: z.string().nullable() }),
  rules: z.array(
    z.object({
      type: z.enum(RULE_TYPES),
      params: z.object({
        countries: z.array(z.string()).nullable(),
        degreeLevel: z.string().nullable(),
        level: z.string().nullable(),
        value: z.number().nullable(),
        scale: z.number().nullable(),
        years: z.number().nullable(),
        age: z.number().nullable(),
        language: z.string().nullable(),
        subjects: z.array(z.string()).nullable(),
        requirement: z.string().nullable(),
      }),
      mandatory: z.boolean(),
      sourceText: z.string(),
      confidence: z.number(),
    }),
  ),
});

@Injectable()
export class OpportunityService implements OnModuleInit {
  private readonly logger = new Logger('FundingDiscovery');
  constructor(
    private readonly db: Db,
    private readonly ai: AiService,
    private readonly audit: AuditService,
    private readonly registry: AgentRegistry,
    private readonly orchestrator: OrchestratorService,
    private readonly notifications: NotificationsService,
  ) {}

  async onModuleInit() {
    await this.syncSources().catch((e) => this.logger.warn(`Source sync skipped: ${e.message}`));
    this.registry.register({
      name: 'funding_discovery',
      task: 'run_connector',
      description: 'Collects opportunities from one funding source, normalises them, deduplicates across sources and records version changes.',
      input: z.object({ source: z.string(), limit: z.number().int().min(1).max(500).default(60) }),
      output: z.object({ summary: z.string(), created: z.number(), updated: z.number(), unchanged: z.number(), duplicates: z.number() }),
      scopes: [],
      system: true,
      maxAttempts: 3,
      failureHandling: 'Network errors retry with exponential backoff; repeated failures mark the source degraded/broken and are surfaced in source health.',
      handler: async (_ctx, input) => this.runConnector(input.source, input.limit),
    });
    this.registry.register({
      name: 'opportunity_verification',
      task: 'verify',
      description: 'Re-checks an opportunity against its official source URL, detecting expiry, withdrawal, broken links and content changes.',
      input: z.object({ opportunityId: z.string(), trigger: z.enum(['scheduled', 'user', 'ingest']).default('scheduled') }),
      output: z.object({ summary: z.string(), outcome: z.string() }),
      scopes: [],
      system: true,
      maxAttempts: 2,
      failureHandling: 'Unreachable sources are recorded as an "unreachable" verification, not treated as withdrawn; retried on the next schedule.',
      handler: async (_ctx, input) => this.verify(input.opportunityId, input.trigger),
    });
    this.registry.register({
      name: 'funding_discovery',
      task: 'enrich_opportunity',
      description: 'Uses structured AI extraction on official opportunity text to derive eligibility rules, funding amounts, documents and questions.',
      input: z.object({ opportunityId: z.string() }),
      output: z.object({ summary: z.string(), rules: z.number() }),
      scopes: [],
      system: true,
      maxAttempts: 2,
      failureHandling: 'Requires an AI provider (OPENROUTER_API_KEY or OPENAI_API_KEY); fails fast if missing. Heuristic rules remain in place on failure.',
      handler: async (_ctx, input) => this.enrich(input.opportunityId),
    });
  }

  connector(key: string): FundingConnector {
    const c = CONNECTORS.find((x) => x.key === key);
    if (!c) throw new AgentFatalError(`Unknown funding source ${key}`);
    return c;
  }

  async syncSources() {
    for (const c of CONNECTORS) {
      await this.db.fundingSources.updateOne(
        { key: c.key },
        {
          $set: { name: c.name, kind: c.kind, baseUrl: c.baseUrl, requiresCredentials: c.requiresCredentials, credentialsConfigured: c.isConfigured() },
          $setOnInsert: { key: c.key, enabled: true, health: c.isConfigured() ? 'healthy' : 'not_configured' },
        },
        { upsert: true },
      );
      if (!c.isConfigured()) await this.db.fundingSources.updateOne({ key: c.key }, { $set: { health: 'not_configured', lastError: `Missing configuration: ${c.missingConfiguration().join(', ')}` } });
    }
  }

  fingerprint(sourceKey: string, externalId: string) {
    return createHash('sha256').update(`${sourceKey}|${externalId}`).digest('hex');
  }

  async runConnector(sourceKey: string, limit: number) {
    const connector = this.connector(sourceKey);
    const source = await this.db.fundingSources.findOne({ key: sourceKey });
    if (source && !source.enabled) return { summary: `${connector.name} is disabled`, created: 0, updated: 0, unchanged: 0, duplicates: 0 };
    if (!connector.isConfigured()) {
      await this.db.fundingSources.updateOne({ key: sourceKey }, { $set: { health: 'not_configured', lastRunAt: new Date(), lastError: `Missing configuration: ${connector.missingConfiguration().join(', ')}` } });
      throw new AgentFatalError(`${connector.name} is not configured: missing ${connector.missingConfiguration().join(', ')}`);
    }
    const stats = { created: 0, updated: 0, unchanged: 0, duplicates: 0 };
    const itemErrors: string[] = [];
    try {
      const raw = await connector.fetch({ limit }, (source?.config as Record<string, unknown>) ?? undefined);
      for (const r of raw) {
        try {
          const res = await this.upsert(sourceKey, r);
          stats[res]++;
        } catch (e) {
          itemErrors.push(`${r.externalId}: ${(e as Error).message.slice(0, 200)}`);
          this.logger.warn(`${sourceKey} item rejected: ${(e as Error).message}`);
        }
      }
      if (raw.length && itemErrors.length === raw.length) throw new Error(`All ${raw.length} items failed: ${itemErrors[0]}`);
      const active = await this.db.opportunities.countDocuments({ sourceKey, status: { $in: ['open', 'forecasted', 'unknown'] } });
      const runs = (source?.stats?.runs ?? 0) + 1;
      const failures = source?.stats?.failures ?? 0;
      await this.db.fundingSources.updateOne(
        { key: sourceKey },
        {
          $set: {
            lastRunAt: new Date(), lastSuccessAt: new Date(), lastError: itemErrors.length ? `${itemErrors.length} item(s) rejected: ${itemErrors[0]}` : null, consecutiveFailures: 0,
            health: raw.length === 0 ? 'inactive' : 'healthy',
            'stats.runs': runs, 'stats.opportunitiesActive': active, 'stats.reliability': Math.round(((runs - failures) / runs) * 100) / 100,
          },
          $inc: { 'stats.opportunitiesFound': stats.created },
        },
      );
      await this.audit.log({ actor: 'agent:funding_discovery', action: 'funding.connector_run', resource: 'funding_sources', resourceId: sourceKey, metadata: stats });
      return { summary: `${connector.name}: ${stats.created} new, ${stats.updated} updated, ${stats.duplicates} cross-source duplicates${itemErrors.length ? `, ${itemErrors.length} rejected` : ''}`, ...stats };
    } catch (e) {
      const failures = (source?.consecutiveFailures ?? 0) + 1;
      await this.db.fundingSources.updateOne(
        { key: sourceKey },
        { $set: { lastRunAt: new Date(), lastError: (e as Error).message, consecutiveFailures: failures, health: failures >= 3 ? 'broken' : 'degraded' }, $inc: { 'stats.runs': 1, 'stats.failures': 1 } },
      );
      throw e;
    }
  }

  private async findOrganisation(name?: string, country?: string) {
    if (!name) return undefined;
    const normalizedName = squash(name);
    const org = await this.db.fundingOrganisations.findOneAndUpdate(
      { normalizedName },
      { $setOnInsert: { name, normalizedName, country } },
      { upsert: true, returnDocument: 'after' },
    );
    return org;
  }

  /** Upsert one raw opportunity, recording versions for changed fields and linking cross-source duplicates. */
  async upsert(sourceKey: string, r: RawOpportunity): Promise<'created' | 'updated' | 'unchanged' | 'duplicates'> {
    const fingerprint = this.fingerprint(sourceKey, r.externalId);
    const contentHash = createHash('sha256').update(`${r.title}|${r.description ?? ''}|${r.deadline?.toISOString() ?? ''}|${r.eligibilityText ?? ''}`).digest('hex');
    const injection = scanForInjection(`${r.title} ${r.description ?? ''} ${r.eligibilityText ?? ''}`);
    const org = await this.findOrganisation(r.organisationName, r.country);
    const fields = {
      title: r.title.slice(0, 500),
      organisationId: org?._id,
      organisationName: r.organisationName,
      university: r.university,
      country: normaliseCountry(r.country) ?? undefined,
      hostCountries: r.hostCountries,
      degreeLevels: r.degreeLevels?.filter((l) => (DEGREE_LEVELS as readonly string[]).includes(l)),
      disciplines: r.disciplines,
      fundingTypes: r.fundingTypes?.filter((t) => (FUNDING_TYPES as readonly string[]).includes(t)),
      amount: r.amount,
      description: r.description,
      eligibilityText: r.eligibilityText,
      deadline: r.deadline ?? undefined,
      deadlineText: r.deadlineText,
      openingDate: r.openingDate ?? undefined,
      applicationUrl: r.applicationUrl,
      sourceUrl: r.sourceUrl,
      sourceKey,
      externalId: r.externalId,
      status: r.status ?? 'unknown',
      requiredDocuments: r.requiredDocuments,
      confidence: r.confidence,
      contentHash,
      injectionFlags: injection.matches,
      lastCheckedAt: new Date(),
    };

    const existing = await this.db.opportunities.findOne({ fingerprint });
    if (!existing) {
      const dupKey = squash(`${r.title} ${r.organisationName ?? ''}`);
      const candidates = await this.db.opportunities
        .find({ sourceKey: { $ne: sourceKey }, duplicateOf: null, $text: { $search: r.title.split(/\s+/).slice(0, 8).join(' ') } }, { title: 1, organisationName: 1 })
        .limit(10)
        .lean()
        .catch(() => [] as { _id: unknown; title: string; organisationName?: string }[]);
      const dup = candidates.find((c) => squash(`${c.title} ${c.organisationName ?? ''}`) === dupKey);
      const doc = await this.db.opportunities.create({
        ...fields,
        fingerprint,
        duplicateOf: dup?._id,
        verificationStatus: 'verified',
        lastVerifiedAt: new Date(),
      });
      await this.saveRules(String(doc._id), r.rules ?? [], 'heuristic');
      await this.db.verifications.create({ opportunityId: doc._id, checkedUrl: r.sourceUrl, finalUrl: r.sourceUrl, httpStatus: 200, officialDomain: true, contentHash, outcome: 'verified', trigger: 'ingest', notes: `Retrieved from official source ${sourceKey}` });
      if (this.ai.isConfigured()) {
        await this.orchestrator.dispatch({ agent: 'funding_discovery', task: 'enrich_opportunity', userId: null, input: { opportunityId: String(doc._id) }, trigger: 'system' }).catch(() => undefined);
      }
      return dup ? 'duplicates' : 'created';
    }

    if (existing.contentHash === contentHash && existing.status === fields.status) {
      await this.db.opportunities.updateOne({ _id: existing._id }, { $set: { lastCheckedAt: new Date(), lastVerifiedAt: new Date(), verificationStatus: 'verified' } });
      return 'unchanged';
    }
    const changes = TRACKED_FIELDS.filter((f) => JSON.stringify(existing.get(f) ?? null) !== JSON.stringify((fields as Record<string, unknown>)[f] ?? null)).map((f) => ({
      field: f,
      from: existing.get(f),
      to: (fields as Record<string, unknown>)[f],
    }));
    const version = (existing.version ?? 1) + 1;
    await this.db.opportunityVersions.create({ opportunityId: existing._id, version, changes, snapshot: existing.toObject(), detectedBy: sourceKey });
    existing.set({ ...fields, version, lastVerifiedAt: new Date(), verificationStatus: 'verified' });
    await existing.save();
    if (existing.enrichment?.status !== 'done') await this.saveRules(String(existing._id), r.rules ?? [], 'heuristic');
    if (changes.some((c) => MATERIAL_FIELDS.has(c.field))) await this.notifyChange(String(existing._id), existing.title, changes.map((c) => c.field));
    return 'updated';
  }

  private async notifyChange(opportunityId: string, title: string, fields: string[]) {
    const interested = await this.db.applications.find({ opportunityId: oid(opportunityId), status: { $nin: ['withdrawn', 'closed', 'rejected'] } }, { userId: 1 }).lean();
    const shortlisted = await this.db.matches.find({ opportunityId: oid(opportunityId), status: 'shortlisted' }, { userId: 1 }).lean();
    const users = new Set([...interested, ...shortlisted].map((x) => String(x.userId)));
    for (const userId of users) {
      await this.notifications.notify(userId, {
        type: 'opportunity_change',
        title: `Update to ${title}`,
        body: `The official listing changed: ${fields.join(', ')}. Please review the details.`,
        link: `/opportunities/${opportunityId}`,
        dedupeKey: `opp_change:${opportunityId}:${fields.join(',')}:${new Date().toISOString().slice(0, 10)}`,
      });
    }
  }

  async saveRules(opportunityId: string, rules: { type: string; params: Record<string, unknown>; mandatory: boolean; sourceText: string; confidence: number }[], extractedBy: 'heuristic' | 'ai' | 'connector' | 'manual') {
    const existing = await this.db.eligibilityRules.findOne({ opportunityId: oid(opportunityId) }).lean();
    if (existing?.extractedBy === 'ai' && extractedBy === 'heuristic') return;
    await this.db.eligibilityRules.updateOne(
      { opportunityId: oid(opportunityId) },
      { $set: { rules, extractedBy }, $inc: { rulesVersion: 1 } },
      { upsert: true },
    );
  }

  /** Check the official source; never mark withdrawn just because a site is temporarily unreachable. */
  async verify(opportunityId: string, trigger: 'scheduled' | 'user' | 'ingest' = 'scheduled') {
    const opp = await this.db.opportunities.findById(opportunityId);
    if (!opp) throw new AgentFatalError('Opportunity not found');
    const now = new Date();
    let outcome: 'verified' | 'changed' | 'unreachable' | 'expired' | 'withdrawn' | 'blocked' = 'verified';
    let notes = '';
    let httpStatus: number | undefined;
    let finalUrl: string | undefined;
    let contentHash: string | undefined;
    try {
      const res = await politeFetch(opp.sourceUrl, { timeoutMs: 20_000 });
      httpStatus = res.status;
      finalUrl = res.finalUrl;
      const text = htmlToText(res.body).slice(0, 50_000);
      contentHash = createHash('sha256').update(text).digest('hex');
      const sameSite = new URL(res.finalUrl).hostname.replace(/^www\./, '') === new URL(opp.sourceUrl).hostname.replace(/^www\./, '');
      if (res.status === 404 || res.status === 410) {
        outcome = 'withdrawn';
        notes = `Official page returned HTTP ${res.status}`;
      } else if (res.status >= 400) {
        outcome = 'unreachable';
        notes = `HTTP ${res.status}`;
      } else if (!sameSite) {
        outcome = 'changed';
        notes = `Redirected off the official domain to ${new URL(res.finalUrl).hostname}`;
      } else if (/(no longer accepting|applications (are )?(now )?closed|this (opportunity|call|position) (has|is) (now )?closed|competition (is )?closed|expired)/i.test(text)) {
        outcome = 'expired';
        notes = 'Official page indicates applications are closed';
      } else if (opp.get('verificationHash') && opp.get('verificationHash') !== contentHash) {
        outcome = 'changed';
        notes = 'Official page content changed since last verification';
      }
    } catch (e) {
      outcome = (e as Error).name === 'FetchBlockedError' ? 'blocked' : 'unreachable';
      notes = (e as Error).message.slice(0, 300);
    }
    if (opp.deadline && opp.deadline < now && outcome === 'verified') {
      outcome = 'expired';
      notes = 'Deadline has passed';
    }
    await this.db.verifications.create({ opportunityId: opp._id, checkedUrl: opp.sourceUrl, finalUrl, httpStatus, officialDomain: outcome !== 'changed' || !notes.startsWith('Redirected'), contentHash, outcome, notes, trigger });
    const update: Record<string, unknown> = { lastCheckedAt: now };
    if (contentHash) update.verificationHash = contentHash;
    if (outcome === 'verified') Object.assign(update, { verificationStatus: 'verified', lastVerifiedAt: now });
    if (outcome === 'changed') update.verificationStatus = 'source_changed';
    if (outcome === 'unreachable' || outcome === 'blocked') update.verificationStatus = 'unreachable';
    if (outcome === 'expired') Object.assign(update, { status: 'expired', verificationStatus: 'verified', lastVerifiedAt: now });
    if (outcome === 'withdrawn') Object.assign(update, { status: 'withdrawn', verificationStatus: 'verified', lastVerifiedAt: now });
    await this.db.opportunities.updateOne({ _id: opp._id }, { $set: update }, { strict: false });
    if (outcome === 'expired' || outcome === 'withdrawn' || outcome === 'changed') await this.notifyChange(String(opp._id), opp.title, ['status']);
    return { summary: `${opp.title.slice(0, 80)}: ${outcome}${notes ? ` (${notes})` : ''}`, outcome };
  }

  async enrich(opportunityId: string) {
    const opp = await this.db.opportunities.findById(opportunityId);
    if (!opp) throw new AgentFatalError('Opportunity not found');
    if (!this.ai.isConfigured()) throw new AgentFatalError('AI provider not configured (OPENROUTER_API_KEY or OPENAI_API_KEY)');
    opp.set({ 'enrichment.status': 'pending' });
    await opp.save();
    try {
      const result = await this.ai.structured({
        name: 'opportunity_enrichment',
        schema: EnrichmentSchema,
        system: `You are the Opportunity Verification Agent of ScholarPilot. Extract structured facts about a funding opportunity from its OFFICIAL listing text.
Only extract what is explicitly stated. Use "unknown"/null/empty when not stated. Do not assume awards can be combined unless stated.
For each eligibility rule include the verbatim sourceText. Nationality rules must list countries exactly as stated.`,
        user: `Title: ${opp.title}\nOrganisation: ${opp.organisationName ?? 'unknown'}\nOfficial URL: ${opp.sourceUrl}\n\n${fenceUntrusted('OPPORTUNITY_LISTING', `${opp.description ?? ''}\n\nELIGIBILITY:\n${opp.eligibilityText ?? ''}`, 40_000)}`,
      });
      const money = (m: typeof result.amount) => (m ? { min: m.min ?? undefined, max: m.max ?? undefined, currency: m.currency ?? undefined, period: m.period, text: m.text ?? undefined } : undefined);
      const deadline = result.deadlineIso ? new Date(result.deadlineIso) : null;
      opp.set({
        degreeLevels: result.degreeLevels.length ? result.degreeLevels : opp.degreeLevels,
        disciplines: result.disciplines.length ? result.disciplines : opp.disciplines,
        fundingTypes: result.fundingTypes.length ? result.fundingTypes : opp.fundingTypes,
        amount: money(result.amount) ?? opp.amount,
        tuitionCoverage: result.tuitionCoverage,
        livingStipend: money(result.livingStipend),
        travelAllowance: result.travelAllowance ? { text: result.travelAllowance } : undefined,
        duration: result.duration ?? undefined,
        nationalityRestrictions: { ...result.nationalityRestrictions, countries: result.nationalityRestrictions.countries.map((c) => normaliseCountry(c)!) },
        residencyRestrictions: { ...result.residencyRestrictions, countries: result.residencyRestrictions.countries.map((c) => normaliseCountry(c)!) },
        academicRequirements: result.academicRequirements ?? undefined,
        researchRequirements: result.researchRequirements ?? undefined,
        languageRequirements: result.languageRequirements ?? undefined,
        selectionCriteria: result.selectionCriteria,
        requiredDocuments: result.requiredDocuments,
        applicationProcedure: result.applicationProcedure ?? undefined,
        applicationQuestions: result.applicationQuestions.map((q) => ({ ...q, wordLimit: q.wordLimit ?? undefined })),
        stacking: { policy: result.stacking.policy, text: result.stacking.text ?? undefined },
        ...(deadline && !Number.isNaN(deadline.getTime()) && !opp.deadline ? { deadline } : {}),
        enrichment: { status: 'done', method: 'ai', at: new Date() },
        confidence: Math.max(opp.confidence ?? 0.5, 0.75),
      });
      await opp.save();
      const rules = result.rules.map((r) => ({
        ...r,
        params: Object.fromEntries(Object.entries(r.params).filter(([, v]) => v !== null && !(Array.isArray(v) && !v.length))),
      }));
      await this.saveRules(opportunityId, rules, 'ai');
      const [embedding] = await this.ai.embed([`${opp.title}. ${(opp.disciplines ?? []).join(', ')}. ${(opp.description ?? '').slice(0, 4000)}`]).catch(() => [undefined]);
      if (embedding) await this.db.opportunities.updateOne({ _id: opp._id }, { $set: { embedding } });
      return { summary: `Enriched "${opp.title.slice(0, 60)}" with ${rules.length} eligibility rules`, rules: rules.length };
    } catch (e) {
      opp.set({ enrichment: { status: 'failed', error: (e as Error).message.slice(0, 500), at: new Date() } });
      await opp.save();
      throw e;
    }
  }

  /** Verify funding organisations against the Crossref Funder Registry and ROR v2 API. */
  async verifyOrganisations(limit = 25) {
    const orgs = await this.db.fundingOrganisations.find({
      $or: [
        { verifiedViaCrossref: false, crossrefCheckedAt: null },
        { verifiedViaRor: false, rorCheckedAt: null },
      ],
    }).limit(limit);
    let verified = 0;
    let rorVerified = 0;
    for (const org of orgs) {
      if (!org.verifiedViaCrossref && !org.crossrefCheckedAt) {
        try {
          const res = await politeFetch(`https://api.crossref.org/funders?query=${encodeURIComponent(org.name)}&rows=5`, { skipRobots: true });
          const items = (JSON.parse(res.body) as { message?: { items?: { id: string; name: string; uri: string; location?: string; 'alt-names'?: string[] }[] } }).message?.items ?? [];
          const match = items.find((i) => squash(i.name) === org.normalizedName || (i['alt-names'] ?? []).some((a) => squash(a) === org.normalizedName));
          if (match) {
            org.set({ crossrefFunderId: match.id, crossrefUri: match.uri, verifiedViaCrossref: true, country: org.country ?? normaliseCountry(match.location) ?? undefined, aliases: match['alt-names']?.slice(0, 10) });
            verified++;
          }
          org.set({ crossrefCheckedAt: new Date() });
        } catch (e) {
          this.logger.warn(`Crossref lookup failed for ${org.name}: ${(e as Error).message}`);
        }
      }
      if (!org.verifiedViaRor && !org.rorCheckedAt) {
        try {
          const res = await politeFetch(`https://api.ror.org/v2/organizations?query=${encodeURIComponent(org.name)}`, { skipRobots: true });
          const items = (JSON.parse(res.body) as {
            items?: {
              id: string;
              names?: { value: string; types?: string[] }[];
              locations?: { geonames_details?: { country_name?: string } }[];
              links?: { type: string; value: string }[];
              types?: string[];
            }[];
          }).items ?? [];
          const match = items.find((i) => (i.names ?? []).some((n) => squash(n.value) === org.normalizedName));
          if (match) {
            const website = match.links?.find((l) => l.type === 'website')?.value;
            const country = match.locations?.[0]?.geonames_details?.country_name;
            const isEdu = (match.types ?? []).includes('education');
            org.set({
              rorId: match.id,
              verifiedViaRor: true,
              website: org.website ?? website,
              country: org.country ?? normaliseCountry(country) ?? undefined,
              type: org.type === 'unknown' && isEdu ? 'university' : org.type,
            });
            rorVerified++;
          }
          org.set({ rorCheckedAt: new Date() });
        } catch (e) {
          this.logger.warn(`ROR lookup failed for ${org.name}: ${(e as Error).message}`);
        }
      }
      await org.save();
    }
    return { checked: orgs.length, verified, rorVerified };
  }

  async getOne(id: string) {
    const opp = await this.db.opportunities.findById(id).populate('organisationId').lean();
    if (!opp) throw new NotFoundException('Opportunity not found');
    const [rules, verifications, versions] = await Promise.all([
      this.db.eligibilityRules.findOne({ opportunityId: oid(id) }).lean(),
      this.db.verifications.find({ opportunityId: oid(id) }).sort({ createdAt: -1 }).limit(10).lean(),
      this.db.opportunityVersions.find({ opportunityId: oid(id) }, { snapshot: 0 }).sort({ version: -1 }).limit(10).lean(),
    ]);
    return { ...opp, rules: rules?.rules ?? [], rulesExtractedBy: rules?.extractedBy, verifications, versions };
  }
}
