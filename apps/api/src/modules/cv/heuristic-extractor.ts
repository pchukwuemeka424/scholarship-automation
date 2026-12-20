import { CvExtraction, emptyExtraction } from './extraction.schema';
import { DOI_REGEX, inferDegreeLevel, normaliseDate } from './normaliser';

export interface ParsedSection {
  key: string;
  heading: string;
  start: number;
  end: number;
}

const YEAR_RANGE =
  /((?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+)?((?:19|20)\d{2})\s*(?:-|–|—|to)\s*((?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+)?((?:19|20)\d{2}|present|current|ongoing|now|expected)/i;
const INSTITUTION = /\b(university|college|institute|school|polytechnic|academy|universit[ée]|universidad|hochschule)\b/i;
const CLASSIFICATION =
  /\b(first[- ]class(?: honou?rs)?|upper second(?:[- ]class)?|2[:.]1|lower second(?:[- ]class)?|2[:.]2|third class|distinction|merit|pass|summa cum laude|magna cum laude|cum laude|with honou?rs)\b/i;
const GPA = /\b(?:gpa|cgpa|grade point average)[:\s]*([\d.]+\s*(?:\/|out of)\s*[\d.]+|[\d.]+)/i;

const ROLE = /\b(assistant|associate|fellow|intern|researcher|scientist|student|officer|lead|manager|engineer|analyst|lecturer|tutor|investigator|postdoc|coordinator)\b/i;

const LOW = 0.45;

/**
 * Best-effort citation parsing. Handles APA-like "Authors (Year). Title. Venue, ..." and quoted
 * titles; otherwise keeps the whole line as the title rather than guessing.
 */
export function parseCitation(line: string): { title: string; authors: string[]; venue: string | null } {
  const apa = line.match(/^(.+?)\s*\(((?:19|20)\d{2})[a-z]?\)\.?\s*(.+?\.)\s+(.+)$/);
  if (apa) {
    const authors = apa[1]
      .replace(/,?\s*(?:&|and)\s+/g, ', ')
      .split(/(?<=\.),\s*|;\s*/)
      .map((a) => a.trim().replace(/,$/, ''))
      .filter((a) => a.length > 1);
    const venue = apa[4].split(/,\s*\d|\.\s/)[0].replace(/\.$/, '').trim() || null;
    return { title: apa[3].replace(/\.$/, '').trim(), authors, venue };
  }
  const quoted = line.match(/["“]([^"”]{10,300})["”]/)?.[1];
  if (quoted) return { title: quoted, authors: [], venue: null };
  return { title: line, authors: [], venue: null };
}

function sectionText(text: string, sections: ParsedSection[], key: string): string {
  return sections
    .filter((s) => s.key === key)
    .map((s) => text.slice(s.start, s.end).split('\n').slice(1).join('\n'))
    .join('\n');
}

function blocks(section: string): string[] {
  // group lines into entries separated by blank lines or lines starting with a year/bullet heading
  const out: string[] = [];
  let cur: string[] = [];
  for (const line of section.split('\n')) {
    const t = line.trim();
    if (!t) {
      if (cur.length) out.push(cur.join('\n'));
      cur = [];
      continue;
    }
    if (cur.length && (YEAR_RANGE.test(t) || INSTITUTION.test(t)) && cur.some((l) => YEAR_RANGE.test(l) || INSTITUTION.test(l))) {
      out.push(cur.join('\n'));
      cur = [];
    }
    cur.push(t);
  }
  if (cur.length) out.push(cur.join('\n'));
  return out;
}

function dates(block: string) {
  const m = block.match(YEAR_RANGE);
  if (!m) {
    const single = block.match(/\b((?:19|20)\d{2})\b/);
    return { startDate: null, endDate: single ? single[1] : null, isOngoing: /\b(present|current|ongoing|expected)\b/i.test(block) };
  }
  const end = m[4].toLowerCase();
  const ongoing = /present|current|ongoing|now|expected/.test(end);
  return {
    startDate: normaliseDate(`${m[1] ?? ''}${m[2]}`),
    endDate: ongoing ? null : normaliseDate(`${m[3] ?? ''}${m[4]}`),
    isOngoing: ongoing,
  };
}

/**
 * Rule-based CV extraction used when no AI provider is configured or the AI call fails.
 * Results are low-confidence and always require user review.
 */
export function heuristicExtract(text: string, sections: ParsedSection[]): CvExtraction {
  const ex = emptyExtraction();
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);

  const email = text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
  if (email) ex.personal.email = { value: email[0], sourceText: email[0], confidence: 0.95 };
  const nameLine = lines.slice(0, 4).find((l) => /^[\p{L}'.-]+(\s+[\p{L}'.-]+){1,4}$/u.test(l) && !INSTITUTION.test(l) && l.length < 60);
  if (nameLine) ex.personal.fullName = { value: nameLine, sourceText: nameLine, confidence: 0.6 };
  const nat = text.match(/(?:nationality|citizenship)\s*[:\-]\s*([A-Za-z ]{3,40})/i);
  if (nat) ex.personal.nationality = { value: nat[1].trim(), sourceText: nat[0], confidence: 0.8 };
  const res = text.match(/(?:country of residence|residence|based in)\s*[:\-]\s*([A-Za-z ,]{3,60})/i);
  if (res) ex.personal.countryOfResidence = { value: res[1].trim(), sourceText: res[0], confidence: 0.7 };
  const summary = sectionText(text, sections, 'summary').trim();
  if (summary) ex.personal.summary = { value: summary.slice(0, 1500), sourceText: summary.slice(0, 200), confidence: 0.7 };

  for (const block of blocks(sectionText(text, sections, 'education'))) {
    const level = inferDegreeLevel(block);
    if (!level && !INSTITUTION.test(block)) continue;
    const firstLine = block.split('\n')[0];
    const instLine = block.split('\n').find((l) => INSTITUTION.test(l));
    const inst = instLine?.split(/,|\|/).find((p) => INSTITUTION.test(p))?.trim() ?? null;
    const subject = firstLine.match(/\b(?:in|of)\s+([A-Z][\w &-]{2,60})/)?.[1]?.split(',')[0].trim() ?? null;
    const gpa = block.match(GPA);
    ex.education.push({
      degreeLevel: level as never,
      degreeName: firstLine.split(/,|\|/)[0].trim().slice(0, 200),
      subject,
      institution: inst,
      country: null,
      ...dates(block),
      classification: block.match(CLASSIFICATION)?.[0] ?? null,
      gpaRaw: gpa ? gpa[1] : null,
      gradingSystem: null,
      thesisTitle: block.match(/thesis[:\s]+["“]?([^"\n”]{5,200})/i)?.[1] ?? null,
      sourceText: block.slice(0, 300),
      confidence: LOW,
    });
  }

  for (const block of blocks(sectionText(text, sections, 'employment'))) {
    const [head, ...rest] = block.split('\n');
    const parts = head.split(/,|\||—|–| at /).map((p) => p.trim()).filter(Boolean);
    ex.employment.push({
      title: parts[0] ?? null,
      employer: parts[1] ?? null,
      location: null,
      ...dates(block),
      responsibilities: rest.filter((l) => !YEAR_RANGE.test(l)).map((l) => l.replace(/^[•\-*]\s*/, '')).slice(0, 10),
      achievements: [],
      isAcademic: INSTITUTION.test(block),
      sourceText: block.slice(0, 300),
      confidence: LOW,
    });
  }

  for (const block of blocks(sectionText(text, sections, 'research'))) {
    let [head, ...rest] = block.split('\n');
    if (/interests?/i.test(head) && !YEAR_RANGE.test(block)) continue;
    // Single-line entries: "Role, Lab, Institution, 2021 - Present. What I did."
    const firstStop = head.search(/\.\s+[A-Z]/);
    if (!rest.length && firstStop > 0) {
      rest = [head.slice(firstStop + 1).trim()];
      head = head.slice(0, firstStop);
    }
    const headParts = head.split(',').map((p) => p.trim()).filter((p) => p && !YEAR_RANGE.test(p));
    const role = headParts.length > 1 && ROLE.test(headParts[0]) ? headParts[0] : null;
    ex.researchExperience.push({
      title: (role ? headParts.slice(1).filter((p) => !INSTITUTION.test(p)).join(', ') || head : head).slice(0, 300),
      institution: headParts.find((p) => INSTITUTION.test(p)) ?? block.split('\n').slice(1).find((l) => INSTITUTION.test(l) && l.length < 120) ?? null,
      role,
      ...dates(block),
      topics: [],
      methodologies: [],
      responsibilities: rest.map((l) => l.replace(/^[•\-*]\s*/, '')).slice(0, 10),
      achievements: [],
      supervisor: block.match(/supervis(?:or|ed by)[:\s]+([^\n,]{3,80})/i)?.[1] ?? null,
      sourceText: block.slice(0, 300),
      confidence: LOW,
    });
  }

  const interests = text.match(/research interests?\s*[:\n]\s*([^\n]{5,400})/i);
  if (interests) {
    for (const topic of interests[1].split(/[,;•]/).map((t) => t.trim()).filter((t) => t.length > 2).slice(0, 12)) {
      ex.researchInterests.push({ topic, keywords: [], sourceText: topic, confidence: 0.6 });
    }
  }

  for (const line of sectionText(text, sections, 'publications').split('\n').map((l) => l.trim()).filter((l) => l.length > 25)) {
    const doi = line.match(DOI_REGEX)?.[1] ?? null;
    const year = line.match(/\b((?:19|20)\d{2})\b/)?.[1] ?? null;
    const cite = parseCitation(line.replace(/^(?:\[\d+\]|\d+\.|[•\-*])\s*/, ''));
    ex.publications.push({
      title: cite.title.slice(0, 500),
      authors: cite.authors,
      authorPosition: null,
      venue: cite.venue,
      venueType: /conference|proceedings|symposium/i.test(line) ? 'conference' : /journal/i.test(line) ? 'journal' : null,
      publicationDate: year,
      doi,
      url: null,
      publicationStatus: /under review|submitted/i.test(line) ? 'under_review' : /in preparation/i.test(line) ? 'in_preparation' : /accepted|in press/i.test(line) ? 'accepted' : null,
      sourceText: line.slice(0, 300),
      confidence: LOW,
    });
  }

  for (const line of sectionText(text, sections, 'awards').split('\n').map((l) => l.trim()).filter((l) => l.length > 4)) {
    const kind = /scholarship/i.test(line) ? 'scholarship' : /grant/i.test(line) ? 'grant' : /fellowship/i.test(line) ? 'fellowship' : /competition|hackathon/i.test(line) ? 'competition' : 'award';
    ex.awards.push({
      kind,
      title: line.replace(/^[•\-*]\s*/, '').slice(0, 300),
      issuer: null,
      date: line.match(/\b((?:19|20)\d{2})\b/)?.[1] ?? null,
      amountRaw: line.match(/[$£€₦]\s?[\d,]+/)?.[0] ?? null,
      description: null,
      sourceText: line.slice(0, 300),
      confidence: LOW,
    });
  }

  for (const line of sectionText(text, sections, 'certifications').split('\n').map((l) => l.trim()).filter((l) => l.length > 3)) {
    ex.certifications.push({
      kind: /member/i.test(line) ? 'membership' : 'certification',
      name: line.replace(/^[•\-*]\s*/, '').slice(0, 300),
      issuer: null,
      issuedDate: line.match(/\b((?:19|20)\d{2})\b/)?.[1] ?? null,
      expiryDate: null,
      sourceText: line.slice(0, 300),
      confidence: LOW,
    });
  }

  const skillText = sectionText(text, sections, 'skills');
  for (const token of skillText.split(/[,;•|\n]/).map((t) => t.replace(/^[^:]*:\s*/, '').trim()).filter((t) => t.length > 1 && t.length < 50).slice(0, 60)) {
    ex.skills.push({ name: token, category: 'technical', proficiency: null, sourceText: token, confidence: 0.6 });
  }
  const langText = sectionText(text, sections, 'languages');
  for (const token of langText.split(/[,;•|\n]/).map((t) => t.trim()).filter((t) => t.length > 1 && t.length < 60)) {
    const [name, prof] = token.split(/[(:–-]/).map((t) => t.replace(')', '').trim());
    ex.skills.push({ name, category: 'language', proficiency: prof || null, sourceText: token, confidence: 0.6 });
  }

  for (const key of ['leadership', 'teaching'] as const) {
    for (const block of blocks(sectionText(text, sections, key))) {
      ex.leadership.push({
        kind: key === 'teaching' ? (/mentor/i.test(block) ? 'mentoring' : 'teaching') : 'leadership',
        role: block.split('\n')[0].slice(0, 200),
        organisation: null,
        ...dates(block),
        description: block.split('\n').slice(1).join(' ').slice(0, 1500) || null,
        sourceText: block.slice(0, 300),
        confidence: LOW,
      });
    }
  }
  for (const block of blocks(sectionText(text, sections, 'volunteering'))) {
    ex.volunteering.push({
      role: block.split('\n')[0].slice(0, 200),
      organisation: null,
      ...dates(block),
      description: block.split('\n').slice(1).join(' ').slice(0, 1500) || null,
      sourceText: block.slice(0, 300),
      confidence: LOW,
    });
  }

  if (!sections.length) {
    ex.ambiguities.push({ field: 'document', issue: 'No standard CV section headings were detected; extraction may be incomplete' });
  }
  return ex;
}
