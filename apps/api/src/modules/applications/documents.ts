import type { ScopedProfile } from '../privacy/permission-gateway.service';

export interface EvidenceItem {
  id: string;
  collection: string;
  text: string;
}

const span = (r: any) => [r.startDate, r.isOngoing ? 'present' : r.endDate].filter(Boolean).join('–');
const list = (xs?: string[]) => (xs ?? []).join('; ');

const describe: Record<string, (r: any) => string> = {
  education: (r) => [r.degreeName, r.subject, r.institution, r.country, span(r), r.classification, r.gpa?.value != null ? `GPA ${r.gpa.value}${r.gpa.scale ? `/${r.gpa.scale}` : ''}` : '', r.thesisTitle ? `Thesis: ${r.thesisTitle}` : ''].filter(Boolean).join(', '),
  employment: (r) => [r.title, r.employer, r.location, span(r), list(r.responsibilities), list(r.achievements)].filter(Boolean).join(', '),
  researchExperience: (r) => [r.title, r.role, r.institution, r.supervisor ? `supervised by ${r.supervisor}` : '', span(r), list(r.topics), list(r.methodologies), list(r.responsibilities), list(r.achievements)].filter(Boolean).join(', '),
  publications: (r) => [list(r.authors), r.title, r.venue, r.publicationDate, r.doi ? `doi:${r.doi}` : '', r.publicationStatus, r.citationCount != null ? `${r.citationCount} citations (${r.citationSource ?? 'source unknown'})` : ''].filter(Boolean).join(', '),
  awards: (r) => [r.title, r.issuer, r.date, r.amount?.value != null ? `${r.amount.currency ?? ''} ${r.amount.value}` : '', r.description].filter(Boolean).join(', '),
  certifications: (r) => [r.name, r.issuer, r.issuedDate].filter(Boolean).join(', '),
  skills: (r) => [r.name, r.category, r.proficiency].filter(Boolean).join(', '),
  leadership: (r) => [r.kind, r.role, r.organisation, span(r), r.description].filter(Boolean).join(', '),
  volunteering: (r) => [r.role, r.organisation, span(r), r.description].filter(Boolean).join(', '),
  researchInterests: (r) => [r.topic, list(r.keywords)].filter(Boolean).join(': '),
};

/** Flattens the permission-scoped, confirmed profile into citable evidence items. */
export function buildEvidence(p: ScopedProfile): EvidenceItem[] {
  const items: EvidenceItem[] = [];
  for (const [key, value] of Object.entries(p.personal ?? {})) {
    if (value && typeof value === 'string') items.push({ id: `personal.${key}`, collection: 'academic_profiles', text: `${key}: ${value}` });
  }
  for (const collection of Object.keys(describe)) {
    for (const r of ((p as any)[collection] ?? []) as any[]) {
      const text = describe[collection](r);
      if (text) items.push({ id: String(r._id), collection, text });
    }
  }
  return items;
}

export function wordCount(text: string): number {
  return (text.match(/\b[\p{L}\p{N}][\p{L}\p{N}'’-]*\b/gu) ?? []).length;
}

export const REQUIRED_SECTIONS: Partial<Record<string, string[]>> = {
  research_proposal: ['background', 'research question|aims|objectives', 'method', 'timeline|work plan', 'impact|expected outcomes|significance'],
  funding_justification: ['budget|costs', 'justification'],
  academic_cv: ['education'],
};

export const DOCUMENT_GUIDANCE: Record<string, string> = {
  academic_cv: 'Academic CV rendered deterministically from approved records.',
  personal_statement: 'A reflective personal statement about motivation, background and goals, linked to the opportunity’s selection criteria.',
  statement_of_purpose: 'A focused statement of purpose: academic background, research interests, why this programme/funder, and career goals.',
  motivation_letter: 'A formal motivation letter addressed to the selection committee.',
  scholarship_essay: 'An essay answering the scholarship’s stated prompt or selection criteria.',
  research_proposal: 'A research proposal with headed sections: Background, Research questions/Aims, Methodology, Timeline/Work plan, Expected outcomes/Impact.',
  cover_letter: 'A concise cover letter for the application.',
  research_impact_statement: 'A statement describing the expected academic, societal and policy impact of the applicant’s research.',
  leadership_statement: 'A statement evidencing leadership using only recorded leadership, employment and volunteering roles.',
  funding_justification: 'A funding justification with headed sections: Budget/Costs and Justification. Use only amounts stated by the funder or provided by the user.',
  supervisor_enquiry_email: 'A short, professional email to a potential supervisor (under 300 words) referencing their published research topics and the applicant’s relevant experience.',
};

/** Numbers (years, scores, counts, money) in generated text must exist in evidence or the official call text. */
export function unsupportedNumbers(content: string, sources: string[]): string[] {
  const haystack = sources.join(' ').replace(/,/g, '');
  const found = new Set<string>();
  for (const m of content.matchAll(/(?<![\w.])(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)(%?)/g)) {
    const raw = m[1].replace(/,/g, '');
    if (/^\d$/.test(raw)) continue; // small cardinal numbers ("two", "3 aims") are not factual claims
    if (!haystack.includes(raw)) found.add(m[0]);
  }
  return [...found];
}

export interface DocumentChecks {
  unsupportedClaims: string[];
  inconsistencies: string[];
  grammarIssues: string[];
  formattingIssues: string[];
  withinWordLimit: boolean;
  missingSections: string[];
}

export function checkDocument(input: {
  type: string;
  content: string;
  wordLimit?: number | null;
  evidence: EvidenceItem[];
  officialText: string;
  claims?: { claim: string; evidenceIds: string[] }[];
}): { checks: DocumentChecks; wordCount: number; traceability: { claim: string; evidenceCollection: string; evidenceId: string; evidenceText: string }[] } {
  const words = wordCount(input.content);
  const ids = new Map(input.evidence.map((e) => [e.id, e]));
  const unsupportedClaims: string[] = [];
  const traceability: { claim: string; evidenceCollection: string; evidenceId: string; evidenceText: string }[] = [];
  for (const c of input.claims ?? []) {
    const valid = c.evidenceIds.filter((id) => ids.has(id));
    if (!valid.length) unsupportedClaims.push(`No approved evidence for: "${c.claim.slice(0, 160)}"`);
    for (const id of valid) {
      const e = ids.get(id)!;
      traceability.push({ claim: c.claim.slice(0, 300), evidenceCollection: e.collection, evidenceId: e.id, evidenceText: e.text.slice(0, 300) });
    }
  }
  for (const n of unsupportedNumbers(input.content, [...input.evidence.map((e) => e.text), input.officialText])) {
    unsupportedClaims.push(`The figure "${n}" does not appear in your approved profile or the official call`);
  }

  const formattingIssues: string[] = [];
  const placeholders = input.content.match(/\[[^\]\n]{2,80}\]|\bTODO\b|\bXXX\b/g) ?? [];
  if (placeholders.length) formattingIssues.push(`Contains ${placeholders.length} placeholder(s) you need to complete: ${[...new Set(placeholders)].slice(0, 5).join(', ')}`);
  if (/ {3,}/.test(input.content)) formattingIssues.push('Contains runs of multiple spaces');

  const grammarIssues: string[] = [];
  const repeated = input.content.match(/\b(\w+)\s+\1\b/gi)?.filter((r) => !/^(that that|had had)$/i.test(r)) ?? [];
  if (repeated.length) grammarIssues.push(`Repeated words: ${[...new Set(repeated)].slice(0, 5).join(', ')}`);
  const longSentences = input.content.split(/(?<=[.!?])\s+/).filter((s) => wordCount(s) > 60).length;
  if (longSentences) grammarIssues.push(`${longSentences} sentence(s) longer than 60 words`);

  const lower = input.content.toLowerCase();
  const missingSections = (REQUIRED_SECTIONS[input.type] ?? []).filter((alts) => !alts.split('|').some((a) => lower.includes(a)));

  return {
    wordCount: words,
    traceability,
    checks: { unsupportedClaims, inconsistencies: [], grammarIssues, formattingIssues, withinWordLimit: input.wordLimit ? words <= input.wordLimit : true, missingSections },
  };
}

/** Maps free-text "required documents" from a call onto generatable document types. */
export function documentTypesFor(requiredDocuments: string[] = [], questions: { question: string }[] = []): string[] {
  const text = [...requiredDocuments, ...questions.map((q) => q.question)].join(' | ').toLowerCase();
  const out = new Set<string>(['academic_cv']);
  if (/research proposal|research plan|project proposal|project description/.test(text)) out.add('research_proposal');
  if (/statement of purpose|sop\b/.test(text)) out.add('statement_of_purpose');
  if (/personal statement/.test(text)) out.add('personal_statement');
  if (/motivation letter|letter of motivation/.test(text)) out.add('motivation_letter');
  if (/cover letter/.test(text)) out.add('cover_letter');
  if (/essay/.test(text)) out.add('scholarship_essay');
  if (/leadership/.test(text)) out.add('leadership_statement');
  if (/impact/.test(text)) out.add('research_impact_statement');
  if (/budget|justification of resources|cost/.test(text)) out.add('funding_justification');
  if (out.size === 1) out.add('statement_of_purpose');
  return [...out];
}
