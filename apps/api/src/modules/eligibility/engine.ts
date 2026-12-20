import type { EligibilityOutcome } from '../../database/matching.schemas';
import type { ScopedProfile } from '../privacy/permission-gateway.service';
import { compareDates, squash } from '../cv/normaliser';
import { normaliseCountry } from '../funding/classify';

export interface Rule {
  type: string;
  params: Record<string, any>;
  mandatory: boolean;
  sourceText?: string;
  confidence?: number;
}

export interface OpportunityLike {
  _id?: unknown;
  title: string;
  organisationName?: string;
  status?: string;
  deadline?: Date | string | null;
  degreeLevels?: string[];
  disciplines?: string[];
  description?: string;
  country?: string;
  verificationStatus?: string;
  sourceUrl?: string;
}

export type Domain =
  | 'medicine_clinical'
  | 'computing_tech'
  | 'law'
  | 'arts_humanities'
  | 'business_finance'
  | 'engineering'
  | 'life_sciences'
  | 'physical_sciences'
  | 'social_sciences'
  | 'education';

const DOMAIN_LABELS: Record<Domain, string> = {
  medicine_clinical: 'Medicine & Clinical Sciences',
  computing_tech: 'Computing & Technology',
  law: 'Law & Legal Studies',
  arts_humanities: 'Arts & Humanities',
  business_finance: 'Business & Finance',
  engineering: 'Engineering',
  life_sciences: 'Life & Biological Sciences',
  physical_sciences: 'Physical Sciences & Mathematics',
  social_sciences: 'Social Sciences',
  education: 'Education',
};

const DOMAIN_PATTERNS: [Domain, RegExp][] = [
  ['medicine_clinical', /\b(medicine|medical|clinical|clinician|mbbs|nursing|pharmacy|dentistry|veterinary|surgery|surgeon|oncology|cardiology|neurology|psychiatry|epidemiology|public health|biomedical|mrc|nhs|health sciences|pathology|pharmacology)\b/i],
  ['computing_tech', /\b(computer science|computing|cyber\s?security|cyber\s?sercurity|software engineering|software developer|information technology|data science|artificial intelligence|machine learning|network security|cloud computing|devops|programming|informatics)\b/i],
  ['law', /\b(law|legal studies|jurisprudence|llb|llm|barrister|solicitor|attorney|human rights law|international law|criminal law)\b/i],
  ['arts_humanities', /\b(fine arts|art history|literature|philosophy|history|classics|linguistics|musicology|theatre|performing arts|theology|archaeology|humanities)\b/i],
  ['business_finance', /\b(business administration|mba|accounting|finance|economics|marketing|management|entrepreneurship|banking|actuarial)\b/i],
  ['engineering', /\b(mechanical engineering|civil engineering|electrical engineering|chemical engineering|aerospace engineering|robotics|mechatronics|structural engineering|materials engineering)\b/i],
  ['life_sciences', /\b(biology|biological sciences|biochemistry|genetics|microbiology|ecology|botany|zoology|molecular biology|biotechnology|neuroscience)\b/i],
  ['physical_sciences', /\b(physics|chemistry|mathematics|algebra|astrophysics|geology|earth sciences|astronomy|quantum)\b/i],
  ['social_sciences', /\b(sociology|psychology|political science|anthropology|international relations|criminology|geography|public policy|social work)\b/i],
  ['education', /\b(education|pedagogy|teaching|curriculum|educational leadership|tesol)\b/i],
];

export function detectDomains(text: string): Set<Domain> {
  const found = new Set<Domain>();
  if (!text) return found;
  for (const [domain, re] of DOMAIN_PATTERNS) {
    if (re.test(text)) found.add(domain);
  }
  return found;
}

export interface Criterion {
  rule: string;
  requirement: string;
  detail: string;
  evidence?: string;
  sourceText?: string;
}

export interface Assessment {
  outcome: EligibilityOutcome;
  met: Criterion[];
  notMet: Criterion[];
  missing: Criterion[];
  uncertain: Criterion[];
  nextAction: string;
}

const LEVEL_RANK: Record<string, number> = { secondary: 0, diploma: 1, undergraduate: 2, masters: 3, phd: 4, postdoc: 5 };
const CLASS_RANK: Record<string, number> = { first: 4, upper_second: 3, lower_second: 2, third: 1, pass: 0 };

export function classificationRank(text: string | null | undefined): { rank: number; system: 'uk' | 'other' } | null {
  if (!text) return null;
  const t = text.toLowerCase();
  if (/first[- ]class|\bfirst\b|1st/.test(t)) return { rank: 4, system: 'uk' };
  if (/upper second|2[:.]1|second class upper|2i\b/.test(t)) return { rank: 3, system: 'uk' };
  if (/lower second|2[:.]2|second class lower|2ii\b/.test(t)) return { rank: 2, system: 'uk' };
  if (/third/.test(t)) return { rank: 1, system: 'uk' };
  if (/distinction|summa cum laude/.test(t)) return { rank: 4, system: 'other' };
  if (/merit|magna cum laude/.test(t)) return { rank: 3, system: 'other' };
  if (/cum laude|credit/.test(t)) return { rank: 2, system: 'other' };
  return null;
}

function splitCountries(v: string | undefined): string[] {
  return (v ?? '')
    .split(/,|;| and |\//)
    .map((c) => normaliseCountry(c))
    .filter((c): c is string => Boolean(c));
}

function completedDegrees(p: ScopedProfile) {
  return (p.education ?? []).filter((e: any) => !e.isOngoing && e.degreeLevel);
}

function highestCompleted(p: ScopedProfile): any | undefined {
  return completedDegrees(p).sort((a: any, b: any) => (LEVEL_RANK[b.degreeLevel] ?? -1) - (LEVEL_RANK[a.degreeLevel] ?? -1))[0];
}

function yearsBetween(start?: string | null, end?: string | null): number {
  if (!start) return 0;
  const s = new Date((start + '-01-01').slice(0, 10));
  const e = end ? new Date((end + '-12-31').slice(0, 10)) : new Date();
  return Math.max(0, (e.getTime() - s.getTime()) / (365.25 * 86_400_000));
}

const describe = (r: Rule): string => {
  const p = r.params ?? {};
  switch (r.type) {
    case 'nationality_include': return `Nationality must be one of: ${(p.countries ?? []).slice(0, 12).join(', ')}${(p.countries?.length ?? 0) > 12 ? '…' : ''}`;
    case 'nationality_exclude': return `Not open to nationals of: ${(p.countries ?? []).join(', ')}`;
    case 'residence_include': return `Must reside in: ${(p.countries ?? []).join(', ')}`;
    case 'residence_exclude': return `Must not reside in: ${(p.countries ?? []).join(', ')}`;
    case 'prior_degree_required': return `Must hold a completed ${p.degreeLevel} degree`;
    case 'min_classification': return `Minimum degree classification: ${String(p.level).replace('_', ' ')}`;
    case 'min_gpa': return `Minimum GPA ${p.value}${p.scale ? `/${p.scale}` : ''}`;
    case 'subject_area': return `Subject area: ${(p.subjects ?? []).join(', ')}`;
    case 'min_work_experience_years': return `At least ${p.years} years of work experience`;
    case 'min_research_experience': return 'Research experience required';
    case 'min_publications': return `At least ${p.value ?? 1} publication(s)`;
    case 'max_years_since_degree': return `Within ${p.years} years of completing a ${p.degreeLevel ?? 'PhD'}`;
    case 'max_age': return `Maximum age ${p.age}`;
    case 'language': return `${p.language ?? 'Language'} proficiency${p.tests ? ` (${p.tests})` : ''}`;
    case 'financial_need': return 'Demonstrated financial need';
    case 'no_prior_award': return 'Must not have previously received this or similar funding';
    case 'degree_level': return `Study level: ${(p.levels ?? []).join(', ')}`;
    default: return p.requirement ?? r.sourceText ?? 'Additional requirement';
  }
};

/**
 * Deterministic evaluation of structured eligibility rules against approved, permission-scoped profile data.
 * Missing data yields "missing"/"requires clarification", never "ineligible".
 */
export function evaluateEligibility(profile: ScopedProfile, opp: OpportunityLike, rules: Rule[], now = new Date()): Assessment {
  const met: Criterion[] = [];
  const notMet: Criterion[] = [];
  const missing: Criterion[] = [];
  const uncertain: Criterion[] = [];
  const has = (scope: string) => profile.grantedScopes.includes(scope as never);
  const permissionGap = (rule: Rule, scope: string) =>
    missing.push({ rule: rule.type, requirement: describe(rule), detail: `Cannot check: AI access to "${scope.replace(/_/g, ' ')}" is not granted`, sourceText: rule.sourceText });

  const deadline = opp.deadline ? new Date(opp.deadline) : null;
  if (['closed', 'expired', 'withdrawn'].includes(opp.status ?? '') || (deadline && deadline < now)) {
    notMet.push({ rule: 'deadline', requirement: 'Applications must be open', detail: opp.status === 'withdrawn' ? 'The opportunity has been withdrawn' : 'The application deadline has passed' });
  }

  // Profession / domain gate: if the scholarship targets a specific field and the CV has zero overlap, mark ineligible.
  const oppHeaderDomains = detectDomains(`${opp.title} ${(opp.disciplines ?? []).join(' ')} ${opp.organisationName ?? ''}`);
  const oppDomains = oppHeaderDomains.size ? oppHeaderDomains : detectDomains((opp.description ?? '').slice(0, 1200));
  const cvText = [
    ...(profile.education ?? []).map((e: any) => `${e.degreeName ?? ''} ${e.subject ?? ''}`),
    ...(profile.employment ?? []).map((e: any) => `${e.role ?? e.title ?? ''} ${e.organisation ?? ''}`),
    ...(profile.researchInterests ?? []).map((r: any) => `${r.topic ?? ''} ${(r.keywords ?? []).join(' ')}`),
    ...(profile.skills ?? []).map((s: any) => s.name ?? ''),
    ...(((profile.goals as any)?.targetDisciplines as string[]) ?? []),
  ].join(' ');
  const cvDomains = detectDomains(cvText);
  if (oppDomains.size && cvDomains.size && ![...oppDomains].some((d) => cvDomains.has(d))) {
    const oppLabels = [...oppDomains].map((d) => DOMAIN_LABELS[d]).join(', ');
    const cvLabels = [...cvDomains].map((d) => DOMAIN_LABELS[d]).join(', ');
    notMet.push({
      rule: 'domain_mismatch',
      requirement: 'Field / profession match',
      detail: `This opportunity is for ${oppLabels}, which does not match your CV background (${cvLabels}).`,
    });
  }

  for (const rule of rules) {
    const p = rule.params ?? {};
    const req = describe(rule);
    const add = (bucket: Criterion[], detail: string, evidence?: string) => bucket.push({ rule: rule.type, requirement: req, detail, evidence, sourceText: rule.sourceText });
    const lowConfidence = (rule.confidence ?? 0.7) < 0.6;
    const failBucket = rule.mandatory && !lowConfidence ? notMet : uncertain;

    switch (rule.type) {
      case 'nationality_include':
      case 'nationality_exclude':
      case 'residence_include':
      case 'residence_exclude': {
        if (!has('personal_information')) { permissionGap(rule, 'personal_information'); break; }
        const isNat = rule.type.startsWith('nationality');
        const value = isNat ? profile.personal?.nationality : profile.personal?.countryOfResidence;
        if (!value) { add(missing, `Your ${isNat ? 'nationality' : 'country of residence'} is not in your approved profile`); break; }
        const user = splitCountries(value);
        const listed = (p.countries ?? []).map((c: string) => normaliseCountry(c));
        const overlap = user.some((c) => listed.includes(c));
        const include = rule.type.endsWith('include');
        if (include ? overlap : !overlap) add(met, `${isNat ? 'Nationality' : 'Residence'}: ${value}`, value);
        else if (include && isNat && p.allowPermanentResidents) add(uncertain, `Your nationality (${value}) is not listed, but permanent residents may qualify`, value);
        else add(failBucket, `${isNat ? 'Nationality' : 'Residence'} ${value} ${include ? 'is not among the eligible countries' : 'is excluded'}`, value);
        break;
      }
      case 'prior_degree_required': {
        if (!has('academic_qualifications')) { permissionGap(rule, 'academic_qualifications'); break; }
        const need = LEVEL_RANK[p.degreeLevel] ?? 2;
        const done = completedDegrees(profile).find((e: any) => (LEVEL_RANK[e.degreeLevel] ?? -1) >= need);
        const ongoing = (profile.education ?? []).find((e: any) => e.isOngoing && (LEVEL_RANK[e.degreeLevel] ?? -1) >= need);
        if (done) add(met, `Completed ${done.degreeName ?? done.degreeLevel}`, `${done.degreeName ?? ''} ${done.institution ?? ''}`.trim());
        else if (ongoing) add(uncertain, `${ongoing.degreeName ?? ongoing.degreeLevel} is in progress; check whether completion by the start date is accepted`, ongoing.degreeName);
        else if (!(profile.education ?? []).length) add(missing, 'No education records in your approved profile');
        else add(failBucket, `No completed ${p.degreeLevel} degree in your profile`);
        break;
      }
      case 'min_classification': {
        if (!has('academic_qualifications')) { permissionGap(rule, 'academic_qualifications'); break; }
        const deg = highestCompleted(profile);
        if (!deg) { add(missing, 'No completed degree to compare'); break; }
        const cls = classificationRank(deg.classification);
        const need = CLASS_RANK[p.level] ?? 3;
        if (!cls) {
          add(deg.gpa?.value != null ? uncertain : missing, deg.gpa?.value != null ? `Your result is a GPA (${deg.gpa.raw ?? deg.gpa.value}); equivalence to a UK classification must be confirmed with the funder` : 'Your degree classification is not recorded');
        } else if (cls.system !== 'uk') {
          add(uncertain, `"${deg.classification}" is from a non-UK grading system; equivalence must be confirmed`, deg.classification);
        } else if (cls.rank >= need) add(met, `Classification: ${deg.classification}`, deg.classification);
        else add(failBucket, `Classification ${deg.classification} is below the required level`, deg.classification);
        break;
      }
      case 'min_gpa': {
        if (!has('academic_qualifications')) { permissionGap(rule, 'academic_qualifications'); break; }
        const deg = highestCompleted(profile) ?? (profile.education ?? [])[0];
        const gpa = deg?.gpa;
        if (!gpa?.value) { add(deg?.classification ? uncertain : missing, deg?.classification ? `You have a classification (${deg.classification}) rather than a GPA; conversion must be confirmed` : 'No GPA recorded'); break; }
        if (!gpa.scale || !p.scale) { add(uncertain, `GPA ${gpa.value} recorded without a comparable grading scale`); break; }
        if (gpa.scale === p.scale) {
          if (gpa.value >= p.value) add(met, `GPA ${gpa.value}/${gpa.scale}`, gpa.raw);
          else add(failBucket, `GPA ${gpa.value}/${gpa.scale} is below the minimum ${p.value}/${p.scale}`, gpa.raw);
        } else {
          add(uncertain, `GPA ${gpa.value}/${gpa.scale} uses a different scale from the requirement (${p.value}/${p.scale}); official conversion required`, gpa.raw);
        }
        break;
      }
      case 'subject_area': {
        const subjects: string[] = p.subjects ?? [];
        const mine = [
          ...(profile.education ?? []).map((e: any) => `${e.subject ?? ''} ${e.degreeName ?? ''}`),
          ...(profile.researchInterests ?? []).map((r: any) => r.topic),
        ].map(squash).join(' ');
        if (!mine.trim()) { add(missing, 'No subject or research interests available to compare'); break; }
        const hit = subjects.find((s) => squash(s).split(' ').filter((w) => w.length > 3).some((w) => mine.includes(w)));
        if (hit) add(met, `Your background relates to ${hit}`);
        else add(uncertain, 'Subject alignment could not be confirmed automatically');
        break;
      }
      case 'min_work_experience_years': {
        if (!has('employment_history')) { permissionGap(rule, 'employment_history'); break; }
        const years = (profile.employment ?? []).reduce((s: number, e: any) => s + yearsBetween(e.startDate, e.isOngoing ? null : e.endDate), 0);
        if (!(profile.employment ?? []).length) add(missing, 'No employment history in your profile');
        else if (years >= p.years) add(met, `About ${years.toFixed(1)} years of experience`);
        else add(rule.mandatory ? failBucket : uncertain, `About ${years.toFixed(1)} years recorded; ${p.years} required (overlapping roles may be counted differently)`);
        break;
      }
      case 'min_research_experience': {
        if (!has('research_interests')) { permissionGap(rule, 'research_interests'); break; }
        if ((profile.researchExperience ?? []).length) add(met, `${profile.researchExperience!.length} research experience record(s)`);
        else add(uncertain, 'No research experience recorded in your profile');
        break;
      }
      case 'min_publications': {
        if (!has('research_publications')) { permissionGap(rule, 'research_publications'); break; }
        const n = (profile.publications ?? []).filter((x: any) => !x.publicationStatus || ['published', 'accepted'].includes(x.publicationStatus)).length;
        if (n >= (p.value ?? 1)) add(met, `${n} published or accepted publication(s)`);
        else add(rule.mandatory ? failBucket : uncertain, `${n} publication(s) recorded`);
        break;
      }
      case 'max_years_since_degree': {
        if (!has('academic_qualifications')) { permissionGap(rule, 'academic_qualifications'); break; }
        const lvl = p.degreeLevel ?? 'phd';
        const deg = completedDegrees(profile).find((e: any) => e.degreeLevel === lvl);
        if (!deg) { add((profile.education ?? []).some((e: any) => e.degreeLevel === lvl && e.isOngoing) ? uncertain : missing, `No completed ${lvl} with a completion date in your profile`); break; }
        if (!deg.endDate) { add(missing, `Completion date of your ${lvl} is missing`); break; }
        const years = yearsBetween(deg.endDate, null);
        if (years <= p.years) add(met, `${lvl.toUpperCase()} completed ${deg.endDate} (${years.toFixed(1)} years ago)`, deg.endDate);
        else add(uncertain, `${lvl.toUpperCase()} completed ${deg.endDate}, about ${years.toFixed(1)} years ago; career breaks may extend the window`, deg.endDate);
        break;
      }
      case 'max_age': {
        if (!has('personal_information') || !profile.personal?.dateOfBirth) { add(missing, 'Date of birth not provided (only needed for age-restricted funding)'); break; }
        const age = yearsBetween(profile.personal.dateOfBirth, null);
        if (age <= p.age) add(met, `Age requirement satisfied`);
        else add(failBucket, `Age exceeds the stated maximum of ${p.age}`);
        break;
      }
      case 'financial_need': {
        if (!has('financial_information')) { permissionGap(rule, 'financial_information'); break; }
        if (profile.financial?.needsFinancialSupport === true) add(uncertain, 'You indicated financial need; the funder will assess evidence');
        else add(missing, 'Financial circumstances not provided');
        break;
      }
      case 'language':
        add(uncertain, `Check whether you need a ${p.tests ?? 'language'} test score or qualify for an exemption`);
        break;
      case 'no_prior_award':
        add(uncertain, 'Confirm you have not previously held this award or a restricted equivalent');
        break;
      case 'degree_level': {
        const goals = (profile.goals as any)?.targetDegreeLevels ?? [];
        if (!goals.length) add(missing, 'Your target study level is not set');
        else if ((p.levels ?? []).some((l: string) => goals.includes(l))) add(met, `Matches your target level (${goals.join(', ')})`);
        else add(uncertain, `This funds ${(p.levels ?? []).join(', ')}, which differs from your target level`);
        break;
      }
      default:
        add(uncertain, p.requirement ?? 'Requirement needs manual review against the official criteria');
    }
  }

  let outcome: EligibilityOutcome;
  let nextAction: string;
  const blockingMissing = missing.filter((m) => ['nationality_include', 'nationality_exclude', 'residence_include', 'residence_exclude', 'prior_degree_required', 'min_classification', 'min_gpa'].includes(m.rule));
  if (notMet.length) {
    outcome = 'ineligible';
    nextAction = notMet[0].rule === 'deadline' ? 'Watch for the next funding round; we will alert you if it reopens.' : `Review the unmet requirement: ${notMet[0].requirement}. If your profile is incomplete or wrong, correct it and we will reassess.`;
  } else if (blockingMissing.length) {
    outcome = 'requires_clarification';
    nextAction = `Add or authorise: ${blockingMissing.map((m) => m.requirement).slice(0, 2).join('; ')}.`;
  } else if (uncertain.length || missing.length || !rules.length) {
    outcome = 'potentially_eligible';
    nextAction = rules.length ? 'Check the uncertain criteria against the official guidance before applying.' : 'No structured criteria were found; read the official eligibility guidance before applying.';
  } else {
    outcome = 'eligible';
    nextAction = 'You meet all stated criteria. Shortlist it and start preparing your application.';
  }
  return { outcome, met, notMet, missing, uncertain, nextAction };
}

export interface RelevanceFactor {
  factor: string;
  weight: number;
  score: number;
  note: string;
}

function tokens(text: string): Set<string> {
  const stop = new Set(['with', 'from', 'that', 'this', 'their', 'research', 'study', 'studies', 'science', 'sciences', 'program', 'programme', 'university', 'applied', 'general', 'other', 'and', 'the', 'for']);
  return new Set(squash(text).split(' ').filter((w) => w.length > 3 && !stop.has(w)));
}

/**
 * Eligibility (0–100): how much of the funder's criteria the applicant's CV satisfies.
 * Unmet criteria lower the score instead of blocking; missing or unclear criteria count as half.
 * When no structured criteria exist yet, study-level and field fit from the CV stand in.
 */
export function eligibilityPercent(a: Pick<Assessment, 'met' | 'notMet' | 'missing' | 'uncertain'>, factors: RelevanceFactor[]): number {
  if (a.notMet.some((c) => c.rule === 'domain_mismatch')) return 0;
  const factor = (name: string) => factors.find((f) => f.factor === name)?.score;
  const topic = factor('topic') ?? 0;
  if (topic <= 0.15) return 0;
  const cvFit = (factor('study_level') ?? 0.5) * 0.45 + topic * 0.55;
  const met = a.met.length;
  const partial = a.missing.length + a.uncertain.length;
  const total = met + partial + a.notMet.length;
  if (!total) return Math.round(cvFit * 100);
  const criteria = (met + 0.5 * partial) / total;
  return Math.round((criteria * 0.7 + cvFit * 0.3) * 100);
}

/** Relevance (0–100): how well an opportunity fits the applicant's goals. Not a probability of success. */
export function scoreRelevance(profile: ScopedProfile, opp: OpportunityLike, semanticSimilarity?: number, now = new Date()): { relevance: number; factors: RelevanceFactor[] } {
  const goals = (profile.goals as any) ?? {};
  const factors: RelevanceFactor[] = [];
  const levels: string[] = goals.targetDegreeLevels ?? [];
  const oppLevels = opp.degreeLevels ?? [];
  const levelScore = !oppLevels.length ? 0.5 : !levels.length ? 0.5 : oppLevels.some((l) => levels.includes(l)) ? 1 : 0;
  factors.push({ factor: 'study_level', weight: 30, score: levelScore, note: !oppLevels.length ? 'Level not specified by funder' : levelScore ? 'Matches your target level' : 'Different study level' });

  let topicScore: number;
  let topicNote: string;
  if (semanticSimilarity !== undefined) {
    topicScore = Math.max(0, Math.min(1, (semanticSimilarity - 0.15) / 0.35));
    topicNote = 'Semantic similarity between your research profile and the opportunity';
  } else {
    const mine = tokens(
      [
        ...(profile.researchInterests ?? []).map((r: any) => `${r.topic} ${(r.keywords ?? []).join(' ')}`),
        ...(profile.education ?? []).map((e: any) => e.subject ?? ''),
        ...(goals.targetDisciplines ?? []),
      ].join(' '),
    );
    const theirs = tokens(`${opp.title} ${(opp.disciplines ?? []).join(' ')} ${(opp.description ?? '').slice(0, 3000)}`);
    const overlap = [...mine].filter((w) => theirs.has(w));
    topicScore = mine.size ? Math.min(1, overlap.length / Math.min(4, mine.size)) : 0.3;
    topicNote = overlap.length ? `Shared topics: ${overlap.slice(0, 5).join(', ')}` : mine.size ? 'No shared topic keywords' : 'Add research interests for better matching';
  }
  factors.push({ factor: 'topic', weight: 35, score: topicScore, note: topicNote });

  const countries: string[] = (goals.targetCountries ?? []).map((c: string) => normaliseCountry(c));
  const countryScore = !countries.length ? 0.5 : opp.country && countries.includes(normaliseCountry(opp.country)!) ? 1 : 0.2;
  factors.push({ factor: 'destination', weight: 10, score: countryScore, note: !countries.length ? 'No destination preference set' : countryScore === 1 ? 'Preferred destination' : 'Outside your preferred destinations' });

  const deadline = opp.deadline ? new Date(opp.deadline) : null;
  const days = deadline ? (deadline.getTime() - now.getTime()) / 86_400_000 : null;
  const deadlineScore = ['closed', 'expired', 'withdrawn'].includes(opp.status ?? '') || (days !== null && days < 0) ? 0 : opp.status === 'forecasted' ? 0.7 : days === null ? 0.5 : days < 14 ? 0.5 : 1;
  factors.push({ factor: 'timing', weight: 15, score: deadlineScore, note: days === null ? 'Deadline not stated' : days < 0 ? 'Closed' : `${Math.round(days)} days to deadline` });

  const ver = opp.verificationStatus === 'verified' ? 1 : opp.verificationStatus === 'unverified' ? 0.4 : 0.2;
  factors.push({ factor: 'source_verification', weight: 10, score: ver, note: `Source ${opp.verificationStatus ?? 'unverified'}` });

  const relevance = Math.round(factors.reduce((s, f) => s + f.weight * f.score, 0));
  return { relevance, factors };
}
