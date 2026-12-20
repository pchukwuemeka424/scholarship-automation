import type { ScopedProfile } from '../privacy/permission-gateway.service';
import { classificationRank } from '../eligibility/engine';
import { compareDates } from '../cv/normaliser';
import { computeCompleteness } from '../profile/completeness';

export type Severity = 'critical' | 'high' | 'medium' | 'low';

export interface Gap {
  requirement: string;
  existingEvidence: string;
  gap: string;
  severity: Severity;
  explanation: string;
  recommendedAction: string;
  needsClarification: boolean;
  category: string;
}

export interface Level {
  level: 'strong' | 'developing' | 'limited' | 'not_assessed';
  rationale: string;
}

const LEVEL_RANK: Record<string, number> = { secondary: 0, diploma: 1, undergraduate: 2, masters: 3, phd: 4, postdoc: 5 };

const label = (e: any) => [e.degreeName ?? e.degreeLevel, e.institution].filter(Boolean).join(', ') || 'qualification';

/** General CV assessment: evidence clarity and completeness. Never a prediction of success. */
export function generalGaps(p: ScopedProfile): { gaps: Gap[]; strengths: string[]; completeness: number; academicStrength: Level; researchReadiness: Level } {
  const gaps: Gap[] = [];
  const strengths: string[] = [];
  const goals: string[] = (p.goals as any)?.targetDegreeLevels ?? [];
  const researchFocused = goals.some((g) => ['phd', 'postdoc', 'researcher', 'faculty'].includes(g));
  const edu = p.education ?? [];

  if (!edu.length) {
    gaps.push({ requirement: 'Education history', existingEvidence: 'None recorded', gap: 'No qualifications in your approved profile', severity: 'critical', explanation: 'Almost every funder checks prior qualifications.', recommendedAction: 'Confirm your education records from the CV review or add them manually.', needsClarification: true, category: 'academic' });
  }
  for (const e of edu) {
    if (!e.endDate && !e.isOngoing) gaps.push({ requirement: 'Qualification dates', existingEvidence: label(e), gap: 'Completion date missing', severity: 'high', explanation: 'Funders check whether degrees are complete and when; "years since graduation" limits are common.', recommendedAction: `Add the completion (or expected completion) date for ${label(e)}.`, needsClarification: true, category: 'academic' });
    if (!e.startDate) gaps.push({ requirement: 'Qualification dates', existingEvidence: label(e), gap: 'Start date missing', severity: 'low', explanation: 'Start dates show academic progression and full-time study.', recommendedAction: `Add the start date for ${label(e)}.`, needsClarification: true, category: 'academic' });
    if (e.degreeLevel !== 'secondary' && !e.isOngoing && !e.classification && e.gpa?.value == null) gaps.push({ requirement: 'Academic classification', existingEvidence: label(e), gap: 'No classification or GPA stated', severity: 'high', explanation: 'Minimum grade requirements (e.g. 2:1 or GPA 3.0/4.0) cannot be checked without a result.', recommendedAction: `State the final classification or GPA (with scale) for ${label(e)}.`, needsClarification: true, category: 'academic' });
    if (e.gpa?.value != null && !e.gpa?.scale) gaps.push({ requirement: 'Grading scale', existingEvidence: `GPA ${e.gpa.value}`, gap: 'GPA has no grading scale', severity: 'medium', explanation: 'A GPA is ambiguous without its scale (4.0, 5.0, 10, 100).', recommendedAction: 'Add the grading scale, e.g. "3.7/4.0".', needsClarification: true, category: 'academic' });
    if (e.startDate && e.endDate && compareDates(e.endDate, e.startDate) < 0) gaps.push({ requirement: 'Chronology', existingEvidence: label(e), gap: 'End date before start date', severity: 'high', explanation: 'Inconsistent dates undermine credibility.', recommendedAction: 'Correct the dates for this qualification.', needsClarification: true, category: 'consistency' });
  }

  const interests = p.researchInterests ?? [];
  if (!interests.length) gaps.push({ requirement: 'Research interests', existingEvidence: 'None recorded', gap: 'Research interests are not stated', severity: researchFocused ? 'high' : 'medium', explanation: 'Research interests drive supervisor matching and are expected on academic CVs.', recommendedAction: 'Add 3–6 specific research interests (e.g. "graph neural networks for flood forecasting").', needsClarification: false, category: 'research' });
  else strengths.push(`${interests.length} research interest(s) stated`);

  const research = p.researchExperience ?? [];
  for (const r of research) {
    const described = (r.responsibilities?.length ?? 0) + (r.achievements?.length ?? 0) + (r.methodologies?.length ?? 0) > 0;
    if (!described) gaps.push({ requirement: 'Research experience description', existingEvidence: r.title ?? 'Research project', gap: 'Project listed without your role, methods or outcomes', severity: 'medium', explanation: 'Reviewers look for your specific contribution and methods, not just the project title.', recommendedAction: `Describe your role, methods used and outcomes for "${(r.title ?? '').slice(0, 60)}".`, needsClarification: false, category: 'research' });
  }
  if (!research.length && researchFocused) gaps.push({ requirement: 'Research experience', existingEvidence: 'None recorded', gap: 'No research experience in your profile', severity: 'high', explanation: 'Doctoral and postdoctoral funders weigh prior research heavily (projects, dissertations, RA roles).', recommendedAction: 'Add any dissertation, thesis, lab work or research assistant roles from your CV.', needsClarification: true, category: 'research' });
  if (research.length) strengths.push(`${research.length} research experience record(s)`);

  const pubs = p.publications ?? [];
  for (const x of pubs) {
    const missing = [!x.venue && 'venue', !x.publicationDate && 'date', !x.authors?.length && 'author list', !x.doi && x.publicationStatus === 'published' && 'DOI'].filter(Boolean);
    if (missing.length) gaps.push({ requirement: 'Publication metadata', existingEvidence: (x.title ?? '').slice(0, 80), gap: `Missing ${missing.join(', ')}`, severity: missing.includes('venue') || missing.includes('date') ? 'medium' : 'low', explanation: 'Complete citations let reviewers verify and weigh your outputs.', recommendedAction: `Add the ${missing.join(', ')} for this publication (only if it exists — never estimate a DOI).`, needsClarification: true, category: 'publications' });
    if (x.authors?.length > 1 && !x.authorPosition) gaps.push({ requirement: 'Research contribution', existingEvidence: (x.title ?? '').slice(0, 80), gap: 'Your authorship position is unclear', severity: 'low', explanation: 'Funders consider first/corresponding authorship.', recommendedAction: 'Indicate your position in the author list and your contribution.', needsClarification: true, category: 'publications' });
  }
  if (pubs.length) strengths.push(`${pubs.length} publication(s)`);
  else if (goals.includes('postdoc')) gaps.push({ requirement: 'Publications', existingEvidence: 'None recorded', gap: 'No publications listed', severity: 'high', explanation: 'Postdoctoral fellowships typically expect a publication record.', recommendedAction: 'Add published, accepted or under-review outputs, including preprints, if you have them.', needsClarification: false, category: 'publications' });

  const lead = p.leadership ?? [];
  if (!lead.length) gaps.push({ requirement: 'Leadership evidence', existingEvidence: 'None recorded', gap: 'No leadership, teaching or mentoring experience recorded', severity: 'low', explanation: 'Many scholarships (e.g. Chevening, Rhodes, Mastercard) assess leadership explicitly.', recommendedAction: 'Add roles where you led people, projects, societies, teaching or mentoring — if you have them.', needsClarification: false, category: 'leadership' });
  else strengths.push(`${lead.length} leadership/teaching role(s)`);

  if (!(p.awards ?? []).length) gaps.push({ requirement: 'Achievements', existingEvidence: 'None recorded', gap: 'No awards, prizes or prior funding listed', severity: 'low', explanation: 'Prior recognition signals merit; omit this section if you have none.', recommendedAction: 'List any prizes, scholarships, grants or competitive selections.', needsClarification: false, category: 'achievements' });
  else strengths.push(`${p.awards!.length} award(s) or prior funding`);

  const emp = [...(p.employment ?? [])].filter((e) => e.startDate).sort((a, b) => compareDates(a.startDate, b.startDate));
  for (let i = 1; i < emp.length; i++) {
    const prevEnd = emp[i - 1].isOngoing ? null : emp[i - 1].endDate;
    if (prevEnd && compareDates(emp[i].startDate, prevEnd) > 0) {
      const gapMonths = monthsBetween(prevEnd, emp[i].startDate);
      if (gapMonths > 12) gaps.push({ requirement: 'Employment chronology', existingEvidence: `${emp[i - 1].employer ?? ''} → ${emp[i].employer ?? ''}`, gap: `About ${gapMonths} months unaccounted for`, severity: 'low', explanation: 'Unexplained gaps can raise questions; study, caring or other activities are fine to state.', recommendedAction: 'If relevant, briefly note what you did during this period.', needsClarification: true, category: 'consistency' });
    }
  }
  for (const e of p.employment ?? []) {
    if (e.startDate && e.endDate && compareDates(e.endDate, e.startDate) < 0) gaps.push({ requirement: 'Employment chronology', existingEvidence: `${e.title ?? ''} ${e.employer ?? ''}`, gap: 'End date before start date', severity: 'high', explanation: 'Inconsistent dates undermine credibility.', recommendedAction: 'Correct the dates for this role.', needsClarification: true, category: 'consistency' });
    if (!(e.responsibilities?.length || e.achievements?.length)) gaps.push({ requirement: 'Professional experience description', existingEvidence: `${e.title ?? ''} at ${e.employer ?? ''}`, gap: 'Role has no description', severity: 'low', explanation: 'Show relevant responsibilities and measurable achievements.', recommendedAction: 'Add 2–4 bullet points on responsibilities and results.', needsClarification: false, category: 'professional' });
  }
  if ((p.employment ?? []).length) strengths.push(`${p.employment!.length} employment record(s)`);

  const highest = [...edu].filter((e) => !e.isOngoing).sort((a, b) => (LEVEL_RANK[b.degreeLevel] ?? -1) - (LEVEL_RANK[a.degreeLevel] ?? -1))[0];
  const cls = classificationRank(highest?.classification);
  const academicStrength: Level = !edu.length
    ? { level: 'not_assessed', rationale: 'No approved education records.' }
    : cls && cls.rank >= 3
      ? { level: 'strong', rationale: `Highest completed qualification (${label(highest)}) with ${highest.classification}.` }
      : highest?.gpa?.value && highest.gpa.scale && highest.gpa.value / highest.gpa.scale >= 0.8
        ? { level: 'strong', rationale: `GPA ${highest.gpa.value}/${highest.gpa.scale} in ${label(highest)}.` }
        : highest?.classification || highest?.gpa?.value
          ? { level: 'developing', rationale: `Result recorded for ${label(highest)}; compare with each funder's minimum.` }
          : { level: 'limited', rationale: 'Results are not stated, so academic strength cannot be evidenced.' };

  const rScore = Math.min(research.length, 2) + Math.min(pubs.length, 3) + (interests.length ? 1 : 0) + (edu.some((e) => e.thesisTitle) ? 1 : 0);
  const researchReadiness: Level = !researchFocused && !research.length && !pubs.length
    ? { level: 'not_assessed', rationale: 'Not assessed: your goals are not research degrees and no research is recorded.' }
    : rScore >= 5
      ? { level: 'strong', rationale: `${research.length} research role(s), ${pubs.length} publication(s), stated interests.` }
      : rScore >= 2
        ? { level: 'developing', rationale: 'Some research evidence; strengthen descriptions of methods and outputs.' }
        : { level: 'limited', rationale: 'Little research evidence recorded.' };

  const completeness = computeCompleteness({ ...p, personal: p.personal, goals: p.goals } as never).score;
  return { gaps: sortGaps(gaps), strengths, completeness, academicStrength, researchReadiness };
}

export interface OpportunityRequirement {
  requirement: string;
  mandatory: boolean;
  check: (p: ScopedProfile) => { evidence: string | null; satisfied: boolean | null };
  action: string;
  category: string;
}

/** Conventional expectations by funding level, used in addition to the funder's stated criteria. */
export function conventionalRequirements(levels: string[], requiredDocuments: string[]): OpportunityRequirement[] {
  const reqs: OpportunityRequirement[] = [];
  const has = (re: RegExp) => requiredDocuments.some((d) => re.test(d));
  if (levels.includes('phd')) {
    reqs.push({ requirement: "Relevant Master's or strong Bachelor's degree", mandatory: true, category: 'academic', action: 'Make sure your degree subject and result are clearly stated.', check: (p) => {
      const d = (p.education ?? []).find((e) => ['masters', 'undergraduate'].includes(e.degreeLevel) && !e.isOngoing);
      return { evidence: d ? label(d) : null, satisfied: d ? true : (p.education ?? []).some((e) => e.isOngoing) ? null : false };
    } });
    reqs.push({ requirement: 'Research experience', mandatory: false, category: 'research', action: 'Describe dissertation or project work, your methods and outcomes.', check: (p) => ({ evidence: (p.researchExperience ?? [])[0]?.title ?? null, satisfied: (p.researchExperience ?? []).length > 0 }) });
    reqs.push({ requirement: 'Relevant publications (preferred)', mandatory: false, category: 'publications', action: 'List any published, accepted or preprint outputs.', check: (p) => ({ evidence: (p.publications ?? []).length ? `${p.publications!.length} publication(s)` : null, satisfied: (p.publications ?? []).length > 0 }) });
  }
  if (levels.includes('postdoc')) {
    reqs.push({ requirement: 'Completed (or near-complete) PhD', mandatory: true, category: 'academic', action: 'State your PhD award date or expected submission date.', check: (p) => {
      const d = (p.education ?? []).find((e) => e.degreeLevel === 'phd');
      return { evidence: d ? label(d) : null, satisfied: d ? (d.isOngoing ? null : true) : false };
    } });
    reqs.push({ requirement: 'Publication record', mandatory: false, category: 'publications', action: 'Ensure every publication has full metadata and your authorship position.', check: (p) => ({ evidence: `${(p.publications ?? []).length} publication(s)`, satisfied: (p.publications ?? []).length >= 2 }) });
  }
  if (levels.includes('masters') || levels.includes('undergraduate')) {
    reqs.push({ requirement: 'Prior qualification with stated result', mandatory: true, category: 'academic', action: 'State your classification or GPA with scale.', check: (p) => {
      const d = (p.education ?? []).find((e) => e.classification || e.gpa?.value != null);
      return { evidence: d ? `${label(d)} (${d.classification ?? `${d.gpa.value}/${d.gpa.scale ?? '?'}`})` : null, satisfied: d ? true : (p.education ?? []).length ? null : false };
    } });
  }
  if (has(/proposal/i)) reqs.push({ requirement: 'Research proposal', mandatory: true, category: 'documents', action: 'Prepare a research proposal; the Application Preparation Agent can draft one from your approved research interests.', check: (p) => ({ evidence: (p.researchInterests ?? []).length ? 'Research interests available to build a proposal' : null, satisfied: null }) });
  if (has(/referee|reference|recommendation/i)) reqs.push({ requirement: 'Academic references', mandatory: true, category: 'documents', action: 'Identify referees and obtain their consent before sharing their details.', check: () => ({ evidence: null, satisfied: null }) });
  if (has(/leadership/i)) reqs.push({ requirement: 'Leadership evidence', mandatory: true, category: 'leadership', action: 'Add concrete leadership examples with outcomes.', check: (p) => ({ evidence: (p.leadership ?? [])[0]?.role ?? null, satisfied: (p.leadership ?? []).length > 0 }) });
  return reqs;
}

export function sortGaps(gaps: Gap[]): Gap[] {
  const rank: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3 };
  return gaps.sort((a, b) => rank[a.severity] - rank[b.severity]);
}

function monthsBetween(a: string, b: string): number {
  const d = (s: string) => new Date((s + '-01-01').slice(0, 10));
  return Math.round((d(b).getTime() - d(a).getTime()) / (30.44 * 86_400_000));
}
