import { XMLParser } from 'fast-xml-parser';
import { env } from '../../config/env';
import { decodeEntities, htmlToText } from '../../common/untrusted';
import { classifyDegreeLevels, classifyFundingTypes, extractRulesHeuristically, ExtractedRule, normaliseCountry, parseMoney } from './classify';
import { politeFetch } from './polite-fetch';

export interface RawOpportunity {
  externalId: string;
  title: string;
  organisationName?: string;
  university?: string;
  country?: string;
  hostCountries?: string[];
  degreeLevels?: string[];
  disciplines?: string[];
  fundingTypes?: string[];
  amount?: { min?: number; max?: number; currency?: string; period?: string; text?: string };
  description?: string;
  eligibilityText?: string;
  deadline?: Date | null;
  deadlineText?: string;
  openingDate?: Date | null;
  applicationUrl?: string;
  sourceUrl: string;
  status?: 'open' | 'forecasted' | 'closed' | 'unknown';
  rules?: ExtractedRule[];
  confidence: number;
  requiredDocuments?: string[];
}

export interface ConnectorRunOptions {
  limit: number;
  keywords?: string[];
}

export interface FundingConnector {
  key: string;
  name: string;
  kind: 'api' | 'rss' | 'official_page' | 'licensed_api';
  baseUrl: string;
  requiresCredentials: boolean;
  isConfigured(): boolean;
  missingConfiguration(): string[];
  fetch(opts: ConnectorRunOptions, config?: Record<string, unknown>): Promise<RawOpportunity[]>;
}

const xml = new XMLParser({ ignoreAttributes: false, cdataPropName: false, processEntities: true });

function parseDate(s: string | undefined | null): Date | null {
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

function statusFromDates(open: Date | null | undefined, close: Date | null | undefined): RawOpportunity['status'] {
  const now = Date.now();
  if (close && close.getTime() < now) return 'closed';
  if (open && open.getTime() > now) return 'forecasted';
  if (close || open) return 'open';
  return 'unknown';
}

/** Grants.gov public Search2 + fetchOpportunity APIs (no key required). */
export class GrantsGovConnector implements FundingConnector {
  key = 'grants_gov';
  name = 'Grants.gov';
  kind = 'api' as const;
  baseUrl = 'https://api.grants.gov/v1/api';
  requiresCredentials = false;
  isConfigured() {
    return true;
  }
  missingConfiguration() {
    return [];
  }

  async fetch(opts: ConnectorRunOptions): Promise<RawOpportunity[]> {
    const keywords = opts.keywords ?? ['fellowship', 'scholarship', 'dissertation', 'doctoral', 'postdoctoral', 'graduate research', 'training grant'];
    const hits = new Map<string, { id: string; title: string; agency: string; openDate: string; closeDate: string; oppStatus: string; number: string }>();
    for (const keyword of keywords) {
      const res = await politeFetch(`${this.baseUrl}/search2`, {
        method: 'POST',
        body: JSON.stringify({ keyword, oppStatuses: 'forecasted|posted', rows: Math.min(50, opts.limit) }),
        headers: { 'content-type': 'application/json' },
        skipRobots: true,
      });
      if (res.status !== 200) throw new Error(`Grants.gov search2 returned HTTP ${res.status}`);
      const data = JSON.parse(res.body) as { errorcode: number; msg: string; data?: { oppHits?: typeof hits extends Map<string, infer V> ? V[] : never } };
      if (data.errorcode !== 0) throw new Error(`Grants.gov error: ${data.msg}`);
      for (const h of data.data?.oppHits ?? []) hits.set(h.id, h);
      if (hits.size >= opts.limit) break;
    }
    const out: RawOpportunity[] = [];
    for (const hit of [...hits.values()].slice(0, opts.limit)) {
      const detail = await politeFetch(`${this.baseUrl}/fetchOpportunity`, {
        method: 'POST',
        body: JSON.stringify({ opportunityId: Number(hit.id) }),
        headers: { 'content-type': 'application/json' },
        skipRobots: true,
      });
      const syn = detail.status === 200 ? ((JSON.parse(detail.body) as { data?: { synopsis?: Record<string, any> } }).data?.synopsis ?? {}) : {};
      const applicantTypes: string[] = (syn.applicantTypes ?? []).map((a: { description: string }) => a.description);
      const description = htmlToText(syn.synopsisDesc ?? '');
      const eligibility = [htmlToText(syn.applicantEligibilityDesc ?? ''), applicantTypes.length ? `Eligible applicants: ${applicantTypes.join('; ')}` : ''].filter(Boolean).join('\n');
      const individualsEligible = applicantTypes.some((a) => /individual/i.test(a));
      const text = `${hit.title} ${description}`;
      if (!individualsEligible && !/fellowship|scholarship|dissertation|trainee|student/i.test(hit.title)) continue;
      const close = parseDate(syn.responseDate ?? hit.closeDate);
      const open = parseDate(hit.openDate);
      const rules = extractRulesHeuristically(`${description}\n${eligibility}`);
      if (!individualsEligible && applicantTypes.length) {
        rules.push({
          type: 'other',
          params: { requirement: `Applications are submitted by institutions (${applicantTypes.slice(0, 3).join('; ')}), not directly by individuals` },
          mandatory: true,
          sourceText: eligibility.slice(0, 500),
          confidence: 0.9,
        });
      }
      out.push({
        externalId: hit.id,
        title: decodeEntities(hit.title),
        organisationName: syn.agencyName ?? hit.agency,
        country: 'United States',
        hostCountries: ['United States'],
        degreeLevels: classifyDegreeLevels(text),
        fundingTypes: classifyFundingTypes(text),
        amount: syn.awardCeiling && syn.awardCeiling !== 'none' ? { max: Number(syn.awardCeiling), min: Number(syn.awardFloor) || undefined, currency: 'USD', period: 'total', text: `Award ceiling ${syn.awardCeilingFormatted ?? syn.awardCeiling}` } : undefined,
        description: description.slice(0, 20000),
        eligibilityText: eligibility.slice(0, 10000),
        deadline: close,
        deadlineText: syn.responseDateDesc ?? undefined,
        openingDate: open,
        applicationUrl: syn.fundingDescLinkUrl || `https://www.grants.gov/search-results-detail/${hit.id}`,
        sourceUrl: `https://www.grants.gov/search-results-detail/${hit.id}`,
        status: hit.oppStatus === 'forecasted' ? 'forecasted' : statusFromDates(open, close),
        rules,
        confidence: 0.85,
      });
    }
    return out;
  }
}

/** UKRI official funding finder RSS feed + opportunity page summary table. */
export class UkriConnector implements FundingConnector {
  key = 'ukri_opportunities';
  name = 'UKRI Funding Finder';
  kind = 'rss' as const;
  baseUrl = 'https://www.ukri.org/opportunity/feed/';
  requiresCredentials = false;
  isConfigured() {
    return true;
  }
  missingConfiguration() {
    return [];
  }

  async fetch(opts: ConnectorRunOptions): Promise<RawOpportunity[]> {
    const out: RawOpportunity[] = [];
    for (let page = 1; page <= 5 && out.length < opts.limit; page++) {
      const res = await politeFetch(`${this.baseUrl}${page > 1 ? `?paged=${page}` : ''}`);
      if (res.status !== 200) break;
      const items = [xml.parse(res.body)?.rss?.channel?.item ?? []].flat() as Record<string, any>[];
      if (!items.length) break;
      for (const item of items) {
        if (out.length >= opts.limit) break;
        const link = String(item.link);
        const summary = htmlToText(String(item.description ?? '')).replace(/\b(UKRI-wide|AHRC|BBSRC|EPSRC|ESRC|Innovate UK|MRC|NERC|STFC|Research England)(\s+(AHRC|BBSRC|EPSRC|ESRC|Innovate UK|MRC|NERC|STFC|Research England))*\s*$/, '').trim();
        const detail = await politeFetch(link).catch(() => null);
        const html = detail?.status === 200 ? detail.body : '';
        const cell = (label: string) => {
          const m = html.match(new RegExp(`${label}:\\s*</dt>\\s*<dd[^>]*>([\\s\\S]*?)</dd>`, 'i'));
          return m ? m[1] : '';
        };
        const timeAttr = (s: string) => s.match(/datetime="([^"]+)"/)?.[1];
        const open = parseDate(timeAttr(cell('Opening date')));
        const close = parseDate(timeAttr(cell('Closing date')));
        const statusText = htmlToText(cell('Opportunity status')).toLowerCase();
        const funders = htmlToText(cell('Funders'));
        const bodyMatch = html.match(/<div class="description">([\s\S]*?)<\/div>/);
        const description = bodyMatch ? htmlToText(bodyMatch[1]) : summary;
        const eligibility = html.match(/<h2[^>]*>\s*Who can apply\s*<\/h2>([\s\S]*?)<h2/i)?.[1];
        const eligibilityText = eligibility ? htmlToText(eligibility) : description;
        const text = `${item.title} ${description}`;
        const levels = classifyDegreeLevels(text);
        out.push({
          externalId: link,
          title: decodeEntities(String(item.title)),
          organisationName: funders ? (funders.split(/,\s*(?=[A-Z])/)[0].slice(0, 200) + (funders.includes(',') ? ' (with co-funders)' : '')) : 'UK Research and Innovation',
          country: 'United Kingdom',
          hostCountries: ['United Kingdom'],
          degreeLevels: levels.length ? levels : ['researcher', 'postdoc'],
          fundingTypes: classifyFundingTypes(`${text} ${htmlToText(cell('Funding type'))}`),
          amount: parseMoney(description.match(/[^.]*£[\d,]+[^.]*/)?.[0]),
          description: description.slice(0, 20000),
          eligibilityText: eligibilityText.slice(0, 10000),
          deadline: close,
          deadlineText: htmlToText(cell('Closing date')) || undefined,
          openingDate: open,
          applicationUrl: link,
          sourceUrl: link,
          status: /closed/.test(statusText) ? 'closed' : /upcoming/.test(statusText) ? 'forecasted' : /open/.test(statusText) ? 'open' : statusFromDates(open, close),
          rules: extractRulesHeuristically(eligibilityText),
          confidence: html ? 0.85 : 0.6,
        });
      }
    }
    return out;
  }
}

/** EURAXESS official job feed (research positions, doctoral and postdoctoral funding across Europe). */
export class EuraxessConnector implements FundingConnector {
  key = 'euraxess';
  name = 'EURAXESS';
  kind = 'rss' as const;
  baseUrl = 'https://euraxess.ec.europa.eu/job-feed';
  requiresCredentials = false;
  isConfigured() {
    return true;
  }
  missingConfiguration() {
    return [];
  }

  async fetch(opts: ConnectorRunOptions): Promise<RawOpportunity[]> {
    const res = await politeFetch(this.baseUrl);
    if (res.status !== 200) throw new Error(`EURAXESS feed returned HTTP ${res.status}`);
    const items = [xml.parse(res.body)?.rss?.channel?.item ?? []].flat() as Record<string, any>[];
    const relevant = items.filter((i) => /(ph\.?d|doctoral|postdoc|fellowship|scholarship|studentship|research(er)? (position|fellow)|grant)/i.test(`${i.title} ${i.description}`));
    const out: RawOpportunity[] = [];
    for (const item of relevant.slice(0, opts.limit)) {
      const link = String(item.link);
      const detail = await politeFetch(link).catch(() => null);
      const html = detail?.status === 200 ? detail.body : '';
      const field = (label: string) => {
        const i = html.indexOf(`>${label}<`);
        if (i < 0) return '';
        return htmlToText(html.slice(i, i + 600)).replace(label, '').trim().split('\n')[0]?.trim() ?? '';
      };
      const deadlineAttr = html.match(/Application Deadline[\s\S]{0,400}?datetime="([^"]+)"/)?.[1];
      const country = html.match(/<dt[^>]*>\s*Country\s*<\/dt>\s*<dd[^>]*>([\s\S]*?)<\/dd>/i)?.[1];
      const researchField = field('Research Field');
      const profile = field('Researcher Profile');
      const funded = html.match(/Is the job funded through the EU Research Framework Programme\?[\s\S]{0,200}?<dd[^>]*>([\s\S]*?)<\/dd>/i)?.[1];
      const description = htmlToText(String(item.description ?? ''));
      const offer = html.match(/Offer Description[\s\S]*?<div[^>]*>([\s\S]*?)<\/div>/i)?.[1];
      const body = offer ? htmlToText(offer) : description;
      const text = `${item.title} ${profile} ${body}`;
      const deadline = parseDate(deadlineAttr);
      out.push({
        externalId: String(item.guid?.['#text'] ?? item.guid ?? link),
        title: decodeEntities(String(item.title)).slice(0, 500),
        organisationName: String(item['dc:creator'] ?? '').trim() || undefined,
        university: String(item['dc:creator'] ?? '').trim() || undefined,
        country: normaliseCountry(country ? htmlToText(country) : null) ?? undefined,
        hostCountries: country ? [normaliseCountry(htmlToText(country))!] : [],
        degreeLevels: classifyDegreeLevels(text),
        disciplines: researchField ? researchField.split('»').map((s) => s.trim()).filter(Boolean).slice(0, 4) : [],
        fundingTypes: ['research_position', ...classifyFundingTypes(text).filter((t) => t !== 'other' && t !== 'research_position')],
        description: body.slice(0, 20000),
        eligibilityText: [profile && `Researcher profile: ${profile}`, funded && `EU programme funding: ${htmlToText(funded)}`].filter(Boolean).join('\n'),
        deadline,
        openingDate: parseDate(String(item.pubDate)),
        applicationUrl: link,
        sourceUrl: link,
        status: statusFromDates(null, deadline),
        rules: extractRulesHeuristically(body),
        confidence: html ? 0.8 : 0.55,
      });
    }
    return out;
  }
}

/**
 * Official institutional and government scholarship pages. Pages are fetched politely and
 * stored with their official URL; structured details are extracted by the enrichment agent.
 */
export class OfficialPagesConnector implements FundingConnector {
  key = 'official_pages';
  name = 'Official scholarship pages';
  kind = 'official_page' as const;
  baseUrl = '';
  requiresCredentials = false;
  isConfigured() {
    return true;
  }
  missingConfiguration() {
    return [];
  }

  async fetch(opts: ConnectorRunOptions, config?: Record<string, unknown>): Promise<RawOpportunity[]> {
    const pages = ((config?.pages as OfficialPage[]) ?? DEFAULT_OFFICIAL_PAGES).slice(0, opts.limit);
    const out: RawOpportunity[] = [];
    for (const page of pages) {
      const res = await politeFetch(page.url).catch((e: Error) => ({ status: 0, body: '', finalUrl: page.url, contentType: '', error: e.message }));
      if (res.status !== 200 || !/html/.test(res.contentType)) continue;
      const html = res.body;
      const title = htmlToText(html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1] ?? html.match(/<title>([\s\S]*?)<\/title>/i)?.[1] ?? page.name).slice(0, 300) || page.name;
      const main = html.match(/<main[\s\S]*?<\/main>/i)?.[0] ?? html.match(/<article[\s\S]*?<\/article>/i)?.[0] ?? html;
      const text = htmlToText(main).slice(0, 20000);
      out.push({
        externalId: page.url,
        title: page.name || title,
        organisationName: page.organisation,
        country: page.country,
        hostCountries: page.country ? [page.country] : [],
        degreeLevels: page.degreeLevels ?? classifyDegreeLevels(text),
        fundingTypes: page.fundingTypes ?? classifyFundingTypes(`${title} ${text.slice(0, 3000)}`),
        description: text,
        eligibilityText: text.match(/(eligib[\s\S]{0,3000})/i)?.[1],
        sourceUrl: res.finalUrl,
        applicationUrl: res.finalUrl,
        status: 'unknown',
        rules: extractRulesHeuristically(text),
        confidence: 0.4,
      });
    }
    return out;
  }
}

export interface OfficialPage {
  url: string;
  name: string;
  organisation: string;
  country?: string;
  degreeLevels?: string[];
  fundingTypes?: string[];
}

export const DEFAULT_OFFICIAL_PAGES: OfficialPage[] = [
  { url: 'https://www.chevening.org/scholarships/', name: 'Chevening Scholarships', organisation: 'UK Foreign, Commonwealth & Development Office', country: 'United Kingdom', degreeLevels: ['masters'], fundingTypes: ['government_scholarship'] },
  { url: 'https://cscuk.fcdo.gov.uk/scholarships/', name: 'Commonwealth Scholarships', organisation: 'Commonwealth Scholarship Commission in the UK', country: 'United Kingdom', degreeLevels: ['masters', 'phd'], fundingTypes: ['government_scholarship'] },
  { url: 'https://www.gatescambridge.org/apply/', name: 'Gates Cambridge Scholarship', organisation: 'Gates Cambridge Trust', country: 'United Kingdom', degreeLevels: ['masters', 'phd'], fundingTypes: ['foundation_scholarship'] },
  { url: 'https://www.rhodeshouse.ox.ac.uk/scholarships/the-rhodes-scholarship/', name: 'Rhodes Scholarship', organisation: 'Rhodes Trust', country: 'United Kingdom', degreeLevels: ['masters', 'phd'], fundingTypes: ['foundation_scholarship'] },
  { url: 'https://foreign.fulbrightonline.org/about/foreign-fulbright', name: 'Fulbright Foreign Student Program', organisation: 'U.S. Department of State', country: 'United States', degreeLevels: ['masters', 'phd'], fundingTypes: ['government_scholarship'] },
  { url: 'https://www.daad.de/en/study-and-research-in-germany/scholarships/', name: 'DAAD Scholarships', organisation: 'German Academic Exchange Service (DAAD)', country: 'Germany', degreeLevels: ['masters', 'phd', 'postdoc'], fundingTypes: ['government_scholarship'] },
  { url: 'https://www.sbfi.admin.ch/sbfi/en/home/education/scholarships-and-grants/swiss-government-excellence-scholarships.html', name: 'Swiss Government Excellence Scholarships', organisation: 'Swiss Confederation (SERI)', country: 'Switzerland', degreeLevels: ['phd', 'postdoc'], fundingTypes: ['government_scholarship'] },
  { url: 'https://www.studyinjapan.go.jp/en/planning/scholarships/mext-scholarships/', name: 'MEXT Japanese Government Scholarship', organisation: 'Japanese Ministry of Education (MEXT)', country: 'Japan', degreeLevels: ['undergraduate', 'masters', 'phd'], fundingTypes: ['government_scholarship'] },
  { url: 'https://www.studyinkorea.go.kr/en/sub/gks/allnew_invite.do', name: 'Global Korea Scholarship', organisation: 'National Institute for International Education (Korea)', country: 'South Korea', degreeLevels: ['undergraduate', 'masters', 'phd'], fundingTypes: ['government_scholarship'] },
  { url: 'https://www.a-star.edu.sg/Scholarships/for-graduate-studies/singapore-international-graduate-award-singa', name: 'Singapore International Graduate Award (SINGA)', organisation: 'A*STAR Singapore', country: 'Singapore', degreeLevels: ['phd'], fundingTypes: ['government_scholarship'] },
  { url: 'https://www.dfat.gov.au/people-to-people/australia-awards/australia-awards-scholarships', name: 'Australia Awards Scholarships', organisation: 'Australian Department of Foreign Affairs and Trade', country: 'Australia', degreeLevels: ['undergraduate', 'masters', 'phd'], fundingTypes: ['government_scholarship'] },
  { url: 'https://www.nzscholarships.govt.nz/', name: 'Manaaki New Zealand Scholarships', organisation: 'New Zealand Ministry of Foreign Affairs and Trade', country: 'New Zealand', degreeLevels: ['undergraduate', 'masters', 'phd'], fundingTypes: ['government_scholarship'] },
  { url: 'https://si.se/en/apply/scholarships/swedish-institute-scholarships-for-global-professionals/', name: 'Swedish Institute Scholarships for Global Professionals', organisation: 'Swedish Institute', country: 'Sweden', degreeLevels: ['masters'], fundingTypes: ['government_scholarship'] },
  { url: 'https://www.studyinholland.nl/finances/nl-scholarship', name: 'NL Scholarship', organisation: 'Nuffic / Dutch Ministry of Education', country: 'Netherlands', degreeLevels: ['undergraduate', 'masters'], fundingTypes: ['government_scholarship'] },
  { url: 'https://mastercardfdn.org/en/what-we-do/our-programs/mastercard-foundation-scholars-program/', name: 'Mastercard Foundation Scholars Program', organisation: 'Mastercard Foundation', degreeLevels: ['undergraduate', 'masters'], fundingTypes: ['foundation_scholarship'] },
  { url: 'https://www.campuschina.org/scholarships/index.html', name: 'Chinese Government Scholarship', organisation: 'China Scholarship Council', country: 'China', degreeLevels: ['undergraduate', 'masters', 'phd'], fundingTypes: ['government_scholarship'] },
  { url: 'https://marie-sklodowska-curie-actions.ec.europa.eu/actions/postdoctoral-fellowships', name: 'MSCA Postdoctoral Fellowships', organisation: 'European Commission', degreeLevels: ['postdoc'], fundingTypes: ['fellowship'] },
  { url: 'https://www.eacea.ec.europa.eu/scholarships/erasmus-mundus-catalogue_en', name: 'Erasmus Mundus Joint Masters Scholarships', organisation: 'European Commission (EACEA)', degreeLevels: ['masters'], fundingTypes: ['scholarship'] },
];

/** StudyQA licensed API. Requires a commercial licence; disabled until credentials are configured. */
export class StudyQaConnector implements FundingConnector {
  key = 'studyqa';
  name = 'StudyQA (licensed)';
  kind = 'licensed_api' as const;
  baseUrl = env().STUDYQA_API_URL ?? '';
  requiresCredentials = true;
  isConfigured() {
    return Boolean(env().STUDYQA_API_KEY && env().STUDYQA_API_URL);
  }
  missingConfiguration() {
    return [!env().STUDYQA_API_KEY && 'STUDYQA_API_KEY', !env().STUDYQA_API_URL && 'STUDYQA_API_URL'].filter(Boolean) as string[];
  }

  async fetch(opts: ConnectorRunOptions): Promise<RawOpportunity[]> {
    if (!this.isConfigured()) throw new Error(`StudyQA connector requires ${this.missingConfiguration().join(' and ')} (commercial licence)`);
    const url = new URL('/scholarships', env().STUDYQA_API_URL);
    url.searchParams.set('limit', String(opts.limit));
    const res = await fetch(url, { headers: { authorization: `Bearer ${env().STUDYQA_API_KEY}`, accept: 'application/json' }, signal: AbortSignal.timeout(30_000) });
    if (res.status === 401 || res.status === 403) throw new Error('StudyQA rejected the configured credentials');
    if (!res.ok) throw new Error(`StudyQA returned HTTP ${res.status}`);
    const body = (await res.json()) as { data?: Record<string, any>[] } | Record<string, any>[];
    const rows = Array.isArray(body) ? body : (body.data ?? []);
    return rows.map((r) => {
      const deadline = parseDate(r.deadline);
      const text = `${r.title ?? r.name} ${r.description ?? ''}`;
      return {
        externalId: String(r.id),
        title: String(r.title ?? r.name),
        organisationName: r.provider ?? r.university,
        university: r.university,
        country: normaliseCountry(r.country) ?? undefined,
        degreeLevels: classifyDegreeLevels(`${text} ${r.level ?? ''}`),
        fundingTypes: classifyFundingTypes(text),
        amount: parseMoney(r.amount ? String(r.amount) : undefined),
        description: htmlToText(String(r.description ?? '')),
        eligibilityText: htmlToText(String(r.eligibility ?? '')),
        deadline,
        sourceUrl: r.official_url ?? r.url,
        applicationUrl: r.application_url ?? r.official_url ?? r.url,
        status: statusFromDates(null, deadline),
        rules: extractRulesHeuristically(String(r.eligibility ?? '')),
        confidence: 0.6,
      } satisfies RawOpportunity;
    });
  }
}

/** EU Funding & Tenders Portal public Search API (free, no key required). */
export class EuFundingTendersConnector implements FundingConnector {
  key = 'eu_funding_tenders';
  name = 'EU Funding & Tenders Portal';
  kind = 'api' as const;
  baseUrl = 'https://api.tech.ec.europa.eu/search-api/prod/rest/search';
  requiresCredentials = false;
  isConfigured() {
    return true;
  }
  missingConfiguration() {
    return [];
  }

  async fetch(opts: ConnectorRunOptions): Promise<RawOpportunity[]> {
    const keywords = opts.keywords ?? ['fellowship', 'doctoral', 'postdoctoral', 'MSCA', 'ERC', 'research grant'];
    const seen = new Map<string, Record<string, any>>();
    const queryPayload = JSON.stringify({
      bool: {
        must: [
          { terms: { type: ['1', '2'] } },
          { terms: { status: ['31094501', '31094502'] } },
        ],
      },
    });

    for (const kw of keywords) {
      const form = new FormData();
      form.append('query', new Blob([queryPayload], { type: 'application/json' }));
      const url = `${this.baseUrl}?apiKey=SEDIA&text=${encodeURIComponent(kw)}&pageSize=${Math.min(25, opts.limit)}&pageNumber=1`;
      const res = await fetch(url, { method: 'POST', body: form, headers: { accept: 'application/json' }, signal: AbortSignal.timeout(30_000) });
      if (!res.ok) throw new Error(`EU Funding & Tenders API returned HTTP ${res.status}`);
      const data = (await res.json()) as { results?: Record<string, any>[] };
      for (const r of data.results ?? []) {
        const meta = (r.metadata ?? {}) as Record<string, string[]>;
        const id = meta.identifier?.[0] ?? r.reference;
        if (id && !seen.has(id)) seen.set(id, r);
      }
      if (seen.size >= opts.limit) break;
    }

    const out: RawOpportunity[] = [];
    for (const [id, r] of [...seen.entries()].slice(0, opts.limit)) {
      const meta = (r.metadata ?? {}) as Record<string, string[]>;
      const title = decodeEntities(meta.title?.[0] ?? r.summary ?? id).slice(0, 500);
      const desc = htmlToText(meta.descriptionByte?.[0] ?? r.content ?? r.summary ?? title);
      const open = parseDate(meta.startDate?.[0]);
      const close = parseDate(meta.deadlineDate?.[0]);
      const statusCode = meta.status?.[0];
      const status: RawOpportunity['status'] =
        statusCode === '31094501' ? 'forecasted' : statusCode === '31094502' ? 'open' : statusFromDates(open, close);
      const portalUrl = `https://ec.europa.eu/info/funding-tenders/opportunities/portal/screen/opportunities/topic-details/${encodeURIComponent(id.toLowerCase())}`;
      const text = `${title} ${desc}`;
      const levels = classifyDegreeLevels(text);
      out.push({
        externalId: id,
        title,
        organisationName: 'European Commission (EU Funding & Tenders)',
        country: 'European Union',
        hostCountries: ['European Union'],
        degreeLevels: levels.length ? levels : ['phd', 'postdoc', 'researcher'],
        fundingTypes: classifyFundingTypes(text),
        description: desc.slice(0, 20000),
        eligibilityText: desc.slice(0, 10000),
        deadline: close,
        openingDate: open,
        applicationUrl: portalUrl,
        sourceUrl: portalUrl,
        status,
        rules: extractRulesHeuristically(desc),
        confidence: 0.85,
      });
    }
    return out;
  }
}

/** CORDIS EU-funded research projects & organisations API (free public search JSON; optional CORDIS_API_KEY). */
export class CordisConnector implements FundingConnector {
  key = 'cordis';
  name = 'CORDIS (EU Research Projects)';
  kind = 'api' as const;
  baseUrl = 'https://cordis.europa.eu/search/en';
  requiresCredentials = false;
  isConfigured() {
    return true;
  }
  missingConfiguration() {
    return [];
  }

  async fetch(opts: ConnectorRunOptions): Promise<RawOpportunity[]> {
    const keywords = opts.keywords ?? ['fellowship', 'doctoral', 'cybersecurity', 'artificial intelligence', 'climate'];
    const seen = new Map<string, Record<string, any>>();
    const headers: Record<string, string> = { accept: 'application/json' };
    if (env().CORDIS_API_KEY) headers['x-api-key'] = env().CORDIS_API_KEY!;

    for (const kw of keywords) {
      const q = `contenttype='project' AND status='SIGNED' AND '${kw.replace(/'/g, '')}'`;
      const url = `${this.baseUrl}?q=${encodeURIComponent(q)}&p=1&num=${Math.min(20, opts.limit)}&srt=Relevance:decreasing&format=json`;
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
      if (!res.ok) throw new Error(`CORDIS API returned HTTP ${res.status}`);
      const data = (await res.json()) as { content?: { hits?: { source?: Record<string, any> }[] } };
      for (const hit of data.content?.hits ?? []) {
        const s = hit.source;
        if (s?.id && !seen.has(String(s.id))) seen.set(String(s.id), s);
      }
      if (seen.size >= opts.limit) break;
    }

    const out: RawOpportunity[] = [];
    for (const [id, s] of [...seen.entries()].slice(0, opts.limit)) {
      const title = decodeEntities([s.acronym, s.title].filter(Boolean).join(' — ')).slice(0, 500);
      const desc = htmlToText(String(s.objective ?? s.teaser ?? title));
      const start = parseDate(s.startDate);
      const end = parseDate(s.endDate);
      const ecContribution = Number(s.ecMaxContribution);
      const projectUrl = `https://cordis.europa.eu/project/id/${encodeURIComponent(id)}`;
      const text = `${title} ${desc}`;
      const levels = classifyDegreeLevels(text);
      out.push({
        externalId: `cordis:${id}`,
        title,
        organisationName: 'European Commission (CORDIS)',
        country: 'European Union',
        hostCountries: ['European Union'],
        degreeLevels: levels.length ? levels : ['phd', 'postdoc', 'researcher'],
        fundingTypes: ['research_grant', ...classifyFundingTypes(text).filter((t) => t !== 'other' && t !== 'research_grant')],
        amount: Number.isFinite(ecContribution) && ecContribution > 0 ? { max: ecContribution, currency: 'EUR', period: 'total', text: `EU contribution €${Math.round(ecContribution).toLocaleString('en-US')}` } : undefined,
        description: desc.slice(0, 20000),
        eligibilityText: `EU-funded research project (${s.status ?? 'SIGNED'}). Contact host consortium for doctoral, postdoctoral or researcher openings.`,
        openingDate: start,
        deadline: end,
        applicationUrl: projectUrl,
        sourceUrl: projectUrl,
        status: statusFromDates(start, end),
        rules: extractRulesHeuristically(desc),
        confidence: 0.8,
      });
    }
    return out;
  }
}

export const CONNECTORS: FundingConnector[] = [
  new GrantsGovConnector(),
  new UkriConnector(),
  new EuraxessConnector(),
  new EuFundingTendersConnector(),
  new CordisConnector(),
  new OfficialPagesConnector(),
  new StudyQaConnector(),
];
