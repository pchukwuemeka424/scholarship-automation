import type { DegreeLevel } from '../../database/funding.schemas';

export interface ExtractedRule {
  type: string;
  params: Record<string, unknown>;
  mandatory: boolean;
  sourceText: string;
  confidence: number;
}

export function classifyDegreeLevels(text: string): DegreeLevel[] {
  const t = text.toLowerCase();
  const levels = new Set<DegreeLevel>();
  if (/\b(undergraduate|bachelor'?s?|first[- ]degree)\b/.test(t)) levels.add('undergraduate');
  if (/\b(master'?s?|msc|m\.sc|mba|ma programme|postgraduate taught|r1\b|first stage researcher)\b/.test(t)) levels.add('masters');
  if (/\b(ph\.?d|doctoral|doctorate|studentship|dphil|r1\b|first stage researcher)\b/.test(t)) levels.add('phd');
  if (/\b(post-?doc|postdoctoral|early[- ]career (researcher|fellow)|r2\b|recognised researcher)\b/.test(t)) levels.add('postdoc');
  if (/\b(established researcher|leading researcher|r3\b|r4\b|principal investigator|faculty)\b/.test(t)) levels.add('researcher');
  return [...levels];
}

export function classifyFundingTypes(text: string): string[] {
  const t = text.toLowerCase();
  const types = new Set<string>();
  if (/scholarship/.test(t)) types.add('scholarship');
  if (/studentship/.test(t)) types.add('studentship');
  if (/fellowship/.test(t)) types.add('fellowship');
  if (/bursar/.test(t)) types.add('bursary');
  if (/(tuition|fee) waiver/.test(t)) types.add('tuition_waiver');
  if (/research assistant/.test(t)) types.add('research_assistantship');
  if (/teaching assistant/.test(t)) types.add('teaching_assistantship');
  if (/travel (grant|award|bursary)/.test(t)) types.add('travel_grant');
  if (/conference (grant|award|bursary|travel)/.test(t)) types.add('conference_grant');
  if (/visiting (researcher|scholar|fellow)/.test(t)) types.add('visiting_researcher');
  if (/\bgrant\b|funding opportunity|research funding/.test(t) && !types.size) types.add('research_grant');
  if (/\b(position|vacancy|job|researcher \(r\d\))\b/.test(t) && !types.size) types.add('research_position');
  return types.size ? [...types] : ['other'];
}

const COUNTRY_ALIASES: Record<string, string> = {
  'u.s.': 'United States', 'us': 'United States', 'usa': 'United States', 'united states': 'United States', american: 'United States',
  uk: 'United Kingdom', 'united kingdom': 'United Kingdom', british: 'United Kingdom', britain: 'United Kingdom',
  nigeria: 'Nigeria', nigerian: 'Nigeria', kenya: 'Kenya', kenyan: 'Kenya', ghana: 'Ghana', ghanaian: 'Ghana', 'south africa': 'South Africa',
  canada: 'Canada', canadian: 'Canada', australia: 'Australia', australian: 'Australia', germany: 'Germany', german: 'Germany',
  france: 'France', french: 'France', india: 'India', indian: 'India', china: 'China', chinese: 'China', japan: 'Japan', japanese: 'Japan',
  'new zealand': 'New Zealand', netherlands: 'Netherlands', dutch: 'Netherlands', sweden: 'Sweden', finland: 'Finland', switzerland: 'Switzerland', swiss: 'Switzerland',
  'south korea': 'South Korea', korea: 'South Korea', singapore: 'Singapore', ireland: 'Ireland', irish: 'Ireland', portugal: 'Portugal', spain: 'Spain', italy: 'Italy',
  egypt: 'Egypt', ethiopia: 'Ethiopia', uganda: 'Uganda', tanzania: 'Tanzania', rwanda: 'Rwanda', zimbabwe: 'Zimbabwe', zambia: 'Zambia', cameroon: 'Cameroon',
  pakistan: 'Pakistan', bangladesh: 'Bangladesh', brazil: 'Brazil', mexico: 'Mexico', belgium: 'Belgium', austria: 'Austria', norway: 'Norway', denmark: 'Denmark', poland: 'Poland',
};

export function normaliseCountry(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const key = raw.trim().toLowerCase().replace(/^the /, '');
  return COUNTRY_ALIASES[key] ?? COUNTRY_ALIASES[key.replace(/\./g, '')] ?? raw.trim().replace(/\b\w/g, (c) => c.toUpperCase());
}

export const EU_EEA = ['Austria', 'Belgium', 'Bulgaria', 'Croatia', 'Cyprus', 'Czechia', 'Denmark', 'Estonia', 'Finland', 'France', 'Germany', 'Greece', 'Hungary', 'Ireland', 'Italy', 'Latvia', 'Lithuania', 'Luxembourg', 'Malta', 'Netherlands', 'Poland', 'Portugal', 'Romania', 'Slovakia', 'Slovenia', 'Spain', 'Sweden', 'Iceland', 'Liechtenstein', 'Norway'];

function sentenceAround(text: string, idx: number): string {
  const start = Math.max(0, text.lastIndexOf('.', idx) + 1);
  const endDot = text.indexOf('.', idx);
  return text.slice(start, endDot === -1 ? Math.min(text.length, idx + 300) : endDot + 1).trim().slice(0, 500);
}

/** Conservative rule extraction from eligibility text. Anything ambiguous becomes an "other" rule for review. */
export function extractRulesHeuristically(text: string): ExtractedRule[] {
  const rules: ExtractedRule[] = [];
  const t = text.replace(/\s+/g, ' ');
  let m: RegExpExecArray | null;

  if ((m = /\b(u\.?s\.? citizens?|citizens? of the united states|united states citizens?)( or (permanent residents|nationals))?/i.exec(t))) {
    rules.push({ type: 'nationality_include', params: { countries: ['United States'], allowPermanentResidents: Boolean(m[2]) }, mandatory: true, sourceText: sentenceAround(t, m.index), confidence: 0.8 });
  }
  if ((m = /\b(eu|eea|european union)( or eea)? (citizens|nationals)\b/i.exec(t))) {
    rules.push({ type: 'nationality_include', params: { countries: EU_EEA }, mandatory: true, sourceText: sentenceAround(t, m.index), confidence: 0.6 });
  }
  if ((m = /\b(open to|available to|for) (applicants|students|citizens|nationals) (from|of) ([A-Z][a-zA-Z ,]+?)(\.| who| with)/.exec(t))) {
    const countries = m[4].split(/,| and | or /).map((c) => normaliseCountry(c)).filter((c): c is string => Boolean(c && c.length > 2 && c.length < 40));
    if (countries.length) rules.push({ type: 'nationality_include', params: { countries }, mandatory: true, sourceText: sentenceAround(t, m.index), confidence: 0.5 });
  }
  if ((m = /\b(not (open|available) to|excludes?|ineligible:?) ([A-Z][a-zA-Z ]+?) (citizens|nationals|applicants)/i.exec(t))) {
    const c = normaliseCountry(m[3]);
    if (c) rules.push({ type: 'nationality_exclude', params: { countries: [c] }, mandatory: true, sourceText: sentenceAround(t, m.index), confidence: 0.5 });
  }
  if ((m = /\b(based at|employed by|hosted by) an? (eligible )?(uk|united kingdom) (research organisation|higher education institution|university)/i.exec(t))) {
    rules.push({ type: 'other', params: { requirement: 'Must be based at, or hosted by, an eligible UK research organisation' }, mandatory: true, sourceText: sentenceAround(t, m.index), confidence: 0.7 });
  }
  if ((m = /\b(first[- ]class|upper second|2:1|2\.1)\b/i.exec(t))) {
    const level = /first/i.test(m[1]) ? 'first' : 'upper_second';
    rules.push({ type: 'min_classification', params: { level }, mandatory: !/preferred|desirable/i.test(sentenceAround(t, m.index)), sourceText: sentenceAround(t, m.index), confidence: 0.6 });
  }
  if ((m = /\b(minimum|at least|min\.?)?\s*(c?gpa) of (at least )?(\d(?:\.\d{1,2})?)\s*(?:\/|out of|on a)\s*(\d(?:\.\d)?)/i.exec(t))) {
    rules.push({ type: 'min_gpa', params: { value: Number(m[4]), scale: Number(m[5]) }, mandatory: true, sourceText: sentenceAround(t, m.index), confidence: 0.7 });
  }
  if ((m = /\b(under the age of|aged|not older than|no older than|maximum age(?: of)?)\s*(\d{2})( or (under|younger))?/i.exec(t))) {
    const age = Number(m[2]);
    rules.push({ type: 'max_age', params: { age: /under the age of/i.test(m[1]) ? age - 1 : age }, mandatory: true, sourceText: sentenceAround(t, m.index), confidence: 0.6 });
  }
  if ((m = /within (\d{1,2}) years (of|after) (completing|the award of|obtaining|receiving|being awarded) (a |their |your )?(ph\.?d|doctorate)/i.exec(t))) {
    rules.push({ type: 'max_years_since_degree', params: { degreeLevel: 'phd', years: Number(m[1]) }, mandatory: true, sourceText: sentenceAround(t, m.index), confidence: 0.75 });
  }
  if ((m = /\b(must (hold|have)|holding|completed) an? (ph\.?d|doctorate|master'?s|bachelor'?s|undergraduate degree)/i.exec(t))) {
    const lv = /ph\.?d|doctor/i.test(m[3]) ? 'phd' : /master/i.test(m[3]) ? 'masters' : 'undergraduate';
    rules.push({ type: 'prior_degree_required', params: { degreeLevel: lv }, mandatory: true, sourceText: sentenceAround(t, m.index), confidence: 0.7 });
  }
  if ((m = /\b(ielts|toefl|english language (proficiency|requirement))/i.exec(t))) {
    rules.push({ type: 'language', params: { language: 'English', tests: m[1].toUpperCase() }, mandatory: true, sourceText: sentenceAround(t, m.index), confidence: 0.6 });
  }
  if ((m = /(\d+)\+? years? of (relevant |professional |work )?experience/i.exec(t))) {
    rules.push({ type: 'min_work_experience_years', params: { years: Number(m[1]) }, mandatory: !/preferred|desirable/i.test(sentenceAround(t, m.index)), sourceText: sentenceAround(t, m.index), confidence: 0.6 });
  }
  if ((m = /\b(financial need|demonstrate need|low[- ]income)\b/i.exec(t))) {
    rules.push({ type: 'financial_need', params: {}, mandatory: true, sourceText: sentenceAround(t, m.index), confidence: 0.6 });
  }
  if ((m = /\b(must not (have )?(previously )?(received|held)|not (already )?be in receipt of)\b/i.exec(t))) {
    rules.push({ type: 'no_prior_award', params: {}, mandatory: true, sourceText: sentenceAround(t, m.index), confidence: 0.5 });
  }
  return rules;
}

export function parseMoney(text: string | null | undefined): { min?: number; max?: number; currency?: string; text?: string } | undefined {
  if (!text) return undefined;
  const sym: Record<string, string> = { $: 'USD', '£': 'GBP', '€': 'EUR', '¥': 'JPY', '₦': 'NGN' };
  const nums = [...text.matchAll(/([$£€¥₦]|\b(?:USD|GBP|EUR|CHF|CAD|AUD|JPY|SEK|NZD)\b)\s?([\d,]+(?:\.\d+)?)\s*(k|m|million|thousand)?/gi)];
  if (!nums.length) return undefined;
  const values = nums.map((n) => {
    let v = Number(n[2].replace(/,/g, ''));
    const mult = (n[3] ?? '').toLowerCase();
    if (mult === 'k' || mult === 'thousand') v *= 1000;
    if (mult === 'm' || mult === 'million') v *= 1_000_000;
    return { v, c: sym[n[1]] ?? n[1].toUpperCase() };
  });
  return { min: Math.min(...values.map((x) => x.v)), max: Math.max(...values.map((x) => x.v)), currency: values[0].c, text: text.slice(0, 300) };
}
