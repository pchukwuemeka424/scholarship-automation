import type { CvExtraction } from './extraction.schema';

const MONTHS: Record<string, string> = {
  jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
  jul: '07', aug: '08', sep: '09', sept: '09', oct: '10', nov: '11', dec: '12',
};

const ONGOING = /\b(present|current|ongoing|now|to date|expected|in progress|anticipated)\b/i;

/** Normalise free-form dates to YYYY, YYYY-MM or YYYY-MM-DD. Returns null if no valid date. */
export function normaliseDate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const s = raw.trim().toLowerCase();
  if (ONGOING.test(s) && !/\d{4}/.test(s)) return null;
  let m = s.match(/^(\d{4})-(\d{2})(?:-(\d{2}))?$/);
  if (m) return m[3] ? `${m[1]}-${m[2]}-${m[3]}` : `${m[1]}-${m[2]}`;
  m = s.match(/\b(\d{1,2})[/.](\d{4})\b/);
  if (m && Number(m[1]) >= 1 && Number(m[1]) <= 12) return `${m[2]}-${m[1].padStart(2, '0')}`;
  m = s.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\.?\s*,?\s*(\d{4})\b/);
  if (m) return `${m[2]}-${MONTHS[m[1]]}`;
  m = s.match(/\b(19[5-9]\d|20\d{2})\b/);
  if (m) return m[1];
  return null;
}

export function isValidPartialDate(d: string | null | undefined): boolean {
  if (!d) return true;
  const m = d.match(/^(\d{4})(?:-(\d{2}))?(?:-(\d{2}))?$/);
  if (!m) return false;
  const year = Number(m[1]);
  if (year < 1950 || year > new Date().getFullYear() + 8) return false;
  if (m[2] && (Number(m[2]) < 1 || Number(m[2]) > 12)) return false;
  return true;
}

export function compareDates(a: string, b: string): number {
  const pad = (d: string) => (d + '-01-01').slice(0, 10);
  return pad(a).localeCompare(pad(b));
}

export interface ParsedGpa {
  value: number;
  scale: number | null;
  raw: string;
}

export function parseGpa(raw: string | null | undefined): ParsedGpa | null {
  if (!raw) return null;
  const m = raw.match(/(\d+(?:\.\d+)?)\s*(?:\/|out of|of)\s*(\d+(?:\.\d+)?)/i);
  if (m) {
    const value = Number(m[1]);
    const scale = Number(m[2]);
    if (scale > 0 && value <= scale) return { value, scale, raw };
    return null;
  }
  const single = raw.match(/\b(\d(?:\.\d{1,2})?)\b/);
  if (single) {
    const value = Number(single[1]);
    const scale = value <= 4 ? 4 : value <= 5 ? 5 : value <= 10 ? 10 : null;
    return { value, scale, raw };
  }
  return null;
}

const DEGREE_PATTERNS: [RegExp, string][] = [
  [/\b(ph\.?\s?d|d\.?phil|doctor(ate)? of|doctoral|ed\.?d|d\.?sc)\b/i, 'phd'],
  [/\b(post-?doc(toral)?)\b/i, 'postdoc'],
  [/\b(m\.?sc|m\.?s\.?|m\.?a\.?|mba|m\.?eng|m\.?phil|m\.?res|ll\.?m|m\.?ed|master'?s?|mpa|mph)\b/i, 'masters'],
  [/\b(b\.?sc|b\.?s\.?|b\.?a\.?|b\.?eng|b\.?tech|ll\.?b|bachelor'?s?|b\.?ed|mbbs|b\.?com|hnd|undergraduate)\b/i, 'undergraduate'],
  [/\b(diploma|associate|certificate of higher)\b/i, 'diploma'],
  [/\b(waec|wassce|a-?levels?|high school|secondary|ib diploma|kcse|matric)\b/i, 'secondary'],
];

export function inferDegreeLevel(text: string | null | undefined): string | null {
  if (!text) return null;
  for (const [re, level] of DEGREE_PATTERNS) if (re.test(text)) return level;
  return null;
}

export const DOI_REGEX = /\b(10\.\d{4,9}\/[-._;()/:a-z0-9<>]+[a-z0-9])/i;

export function normaliseDoi(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const m = raw.trim().replace(/^https?:\/\/(dx\.)?doi\.org\//i, '').replace(/^doi:\s*/i, '').match(DOI_REGEX);
  return m ? m[1].toLowerCase() : null;
}

export function squash(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/** Whether `excerpt` is genuinely present in the CV text (whitespace/punctuation insensitive). */
export function supportedByText(cvSquashed: string, excerpt: string | null | undefined): boolean {
  if (!excerpt) return false;
  const e = squash(excerpt);
  if (e.length < 3) return false;
  if (cvSquashed.includes(e)) return true;
  // tolerate minor differences in long excerpts: require 80% of tokens present in order-agnostic form
  const tokens = e.split(' ').filter((t) => t.length > 2);
  if (tokens.length < 4) return false;
  const hits = tokens.filter((t) => cvSquashed.includes(t)).length;
  return hits / tokens.length >= 0.8;
}

export interface ValidationIssue {
  path: string;
  issue: string;
  severity: 'error' | 'warning' | 'info';
}

export interface NormalisedResult {
  extraction: CvExtraction;
  issues: ValidationIssue[];
  missingFields: string[];
  confidence: number;
}

type Dated = { startDate: string | null; endDate: string | null; isOngoing: boolean; sourceText: string; confidence: number };

/**
 * Normalise an extraction and enforce the anti-fabrication rules against the original CV text.
 * Unsupported facts are dropped or down-weighted; never silently "fixed".
 */
export function normaliseExtraction(input: CvExtraction, cvText: string): NormalisedResult {
  const ex: CvExtraction = JSON.parse(JSON.stringify(input));
  const issues: ValidationIssue[] = [];
  const cv = squash(cvText);
  const cvLower = cvText.toLowerCase();

  const checkSource = (path: string, rec: { sourceText: string; confidence: number }) => {
    if (!supportedByText(cv, rec.sourceText)) {
      rec.confidence = Math.min(rec.confidence, 0.3);
      issues.push({ path, issue: 'Supporting text could not be located in the CV; please verify', severity: 'warning' });
    }
  };

  const normDates = (path: string, rec: Dated) => {
    const ongoingInSource = ONGOING.test(rec.sourceText ?? '');
    rec.startDate = normaliseDate(rec.startDate);
    rec.endDate = normaliseDate(rec.endDate);
    if (ongoingInSource && !rec.isOngoing && (!rec.endDate || compareDates(rec.endDate, today()) > 0)) {
      rec.isOngoing = true;
      issues.push({ path, issue: 'Marked as ongoing because the CV indicates it is current or expected', severity: 'info' });
    }
    if (rec.isOngoing && rec.endDate && compareDates(rec.endDate, today()) < 0) {
      issues.push({ path, issue: 'Marked ongoing but end date is in the past', severity: 'warning' });
    }
    for (const k of ['startDate', 'endDate'] as const) {
      if (rec[k] && !isValidPartialDate(rec[k])) {
        issues.push({ path: `${path}.${k}`, issue: `Implausible date "${rec[k]}" removed`, severity: 'warning' });
        rec[k] = null;
      }
    }
    if (rec.startDate && rec.endDate && compareDates(rec.endDate, rec.startDate) < 0) {
      issues.push({ path, issue: 'End date is before start date', severity: 'error' });
      rec.confidence = Math.min(rec.confidence, 0.4);
    }
    if (!rec.isOngoing && rec.endDate && compareDates(rec.endDate, today()) > 0) {
      rec.isOngoing = true;
      issues.push({ path, issue: 'End date is in the future, so this is treated as ongoing (not completed)', severity: 'info' });
    }
  };

  // personal facts
  for (const key of ['fullName', 'email', 'summary', 'nationality', 'countryOfResidence'] as const) {
    const fact = ex.personal[key];
    if (!fact.value) continue;
    if (!supportedByText(cv, fact.sourceText) && !cv.includes(squash(fact.value))) {
      issues.push({ path: `personal.${key}`, issue: 'Value not found in CV and was removed', severity: 'warning' });
      ex.personal[key] = { value: null, sourceText: '', confidence: 0 };
    }
  }
  for (const key of ['nationality', 'countryOfResidence'] as const) {
    const fact = ex.personal[key];
    const marker = key === 'nationality' ? /(nationality|citizenship|citizen of|passport)/i : /(resid|based in|current(ly)? (living|located)|location)/i;
    if (fact.value && !marker.test(fact.sourceText)) {
      issues.push({ path: `personal.${key}`, issue: `${key} was not explicitly stated and has been removed (never inferred)`, severity: 'info' });
      ex.personal[key] = { value: null, sourceText: '', confidence: 0 };
    }
  }
  if (ex.personal.email.value && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(ex.personal.email.value)) {
    ex.personal.email = { value: null, sourceText: '', confidence: 0 };
  }

  ex.education.forEach((e, i) => {
    const path = `education[${i}]`;
    checkSource(path, e);
    normDates(path, e);
    e.degreeLevel = (e.degreeLevel ?? inferDegreeLevel(`${e.degreeName ?? ''} ${e.sourceText}`)) as typeof e.degreeLevel;
    if (e.classification && !cvLower.includes(e.classification.toLowerCase().slice(0, 12))) {
      issues.push({ path: `${path}.classification`, issue: 'Classification not found verbatim in CV and was removed', severity: 'warning' });
      e.classification = null;
    }
    if (e.gpaRaw && !parseGpa(e.gpaRaw)) {
      issues.push({ path: `${path}.gpa`, issue: `Unrecognised GPA format "${e.gpaRaw}"`, severity: 'warning' });
    }
  });

  ex.publications.forEach((p, i) => {
    const path = `publications[${i}]`;
    checkSource(path, p);
    p.publicationDate = normaliseDate(p.publicationDate);
    if (p.doi) {
      const doi = normaliseDoi(p.doi);
      if (!doi || !cvLower.includes(doi)) {
        issues.push({ path: `${path}.doi`, issue: 'DOI not present in the CV and was removed (DOIs are never generated)', severity: 'warning' });
        p.doi = null;
      } else {
        p.doi = doi;
      }
    }
  });

  ex.researchExperience.forEach((r, i) => {
    checkSource(`researchExperience[${i}]`, r);
    normDates(`researchExperience[${i}]`, r);
  });
  ex.employment.forEach((r, i) => {
    checkSource(`employment[${i}]`, r);
    normDates(`employment[${i}]`, r);
  });
  ex.leadership.forEach((r, i) => {
    checkSource(`leadership[${i}]`, r);
    normDates(`leadership[${i}]`, r);
  });
  ex.volunteering.forEach((r, i) => {
    checkSource(`volunteering[${i}]`, r);
    normDates(`volunteering[${i}]`, r);
  });
  ex.awards.forEach((r, i) => {
    checkSource(`awards[${i}]`, r);
    r.date = normaliseDate(r.date);
  });
  ex.certifications.forEach((r, i) => {
    checkSource(`certifications[${i}]`, r);
    r.issuedDate = normaliseDate(r.issuedDate);
    r.expiryDate = normaliseDate(r.expiryDate);
  });
  ex.researchInterests.forEach((r, i) => checkSource(`researchInterests[${i}]`, r));

  // de-duplicate within the extraction
  const dedupe = <T>(arr: T[], key: (t: T) => string, section: string): T[] => {
    const seen = new Set<string>();
    return arr.filter((item, i) => {
      const k = key(item);
      if (!k) return true;
      if (seen.has(k)) {
        issues.push({ path: `${section}[${i}]`, issue: 'Duplicate entry removed', severity: 'info' });
        return false;
      }
      seen.add(k);
      return true;
    });
  };
  ex.education = dedupe(ex.education, (e) => squash(`${e.degreeName} ${e.institution} ${e.startDate}`), 'education');
  ex.publications = dedupe(ex.publications, (p) => p.doi ?? squash(p.title), 'publications');
  ex.skills = dedupe(ex.skills, (s) => squash(s.name), 'skills');
  ex.employment = dedupe(ex.employment, (e) => squash(`${e.employer} ${e.title} ${e.startDate}`), 'employment');
  ex.researchInterests = dedupe(ex.researchInterests, (r) => squash(r.topic), 'researchInterests');

  // employment chronology overlap is informational only (concurrent roles are common)
  const missingFields = computeMissing(ex);

  const all: { confidence: number }[] = [
    ...ex.education, ...ex.publications, ...ex.employment, ...ex.researchExperience, ...ex.awards, ...ex.skills,
  ];
  const confidence = all.length ? all.reduce((s, r) => s + r.confidence, 0) / all.length : 0;
  return { extraction: ex, issues, missingFields, confidence: Math.round(confidence * 100) / 100 };
}

export function computeMissing(ex: CvExtraction): string[] {
  const missing: string[] = [];
  if (!ex.personal.fullName.value) missing.push('personal.fullName');
  if (!ex.personal.email.value) missing.push('personal.email');
  if (!ex.personal.nationality.value) missing.push('personal.nationality');
  if (!ex.personal.countryOfResidence.value) missing.push('personal.countryOfResidence');
  if (!ex.education.length) missing.push('education');
  ex.education.forEach((e, i) => {
    if (!e.endDate && !e.isOngoing) missing.push(`education[${i}].endDate`);
    if (!e.classification && !e.gpaRaw && e.degreeLevel !== 'secondary') missing.push(`education[${i}].result`);
  });
  if (!ex.researchInterests.length) missing.push('researchInterests');
  return missing;
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}
