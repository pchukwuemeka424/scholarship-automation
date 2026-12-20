import { classificationRank } from '../eligibility/engine';
import type { ScopedProfile } from '../privacy/permission-gateway.service';

export interface DimensionScore {
  key: string;
  label: string;
  score: number;
  maxScore: number;
  summary: string;
}

export interface WeaknessItem {
  area: string;
  severity: 'critical' | 'high' | 'medium' | 'low';
  detail: string;
  impact: string;
}

export interface RoadmapStep {
  horizon: '30_days' | '60_days' | '90_days';
  action: string;
  expectedGain: string;
}

export interface CompetitivenessInput {
  profile: ScopedProfile;
  supervisorsSaved: number;
  supervisorsContacted: number;
  activeApplications: number;
  approvedDocuments: number;
  opportunity?: {
    title: string;
    eligibilityOutcome?: string;
    relevanceScore?: number;
    requiredDocuments?: string[];
  };
}

export interface CompetitivenessScore {
  winProbability: number;
  tier: 'strong' | 'competitive' | 'stretch' | 'unlikely';
  dimensions: DimensionScore[];
  weaknesses: WeaknessItem[];
  roadmap: RoadmapStep[];
}

export function scoreCompetitiveness(input: CompetitivenessInput): CompetitivenessScore {
  const { profile } = input;
  const education = (profile.education ?? []) as any[];
  const publications = (profile.publications ?? []) as any[];
  const researchExp = (profile.researchExperience ?? []) as any[];
  const interests = (profile.researchInterests ?? []) as any[];
  const awards = (profile.awards ?? []) as any[];
  const leadership = (profile.leadership ?? []) as any[];

  const weaknesses: WeaknessItem[] = [];
  const roadmap: RoadmapStep[] = [];

  // 1. Academic Track Record (0-25)
  let academicScore = 0;
  const hasMasters = education.some((e) => e.degreeLevel === 'masters' || e.degreeLevel === 'phd');
  const hasUndergrad = education.some((e) => e.degreeLevel === 'undergraduate');
  if (hasMasters) academicScore += 12;
  else if (hasUndergrad) academicScore += 8;

  const bestRank = education.reduce((max, e) => {
    const r = classificationRank(e.classification);
    return Math.max(max, r?.rank ?? 0);
  }, 0);
  const bestGpaRatio = education.reduce((max, e) => {
    if (e.gpa?.value && e.gpa?.scale && e.gpa.scale > 0) return Math.max(max, e.gpa.value / e.gpa.scale);
    return max;
  }, 0);

  if (bestRank >= 4 || bestGpaRatio >= 0.88) academicScore += 10;
  else if (bestRank >= 3 || bestGpaRatio >= 0.78) academicScore += 7;
  else if (bestRank > 0 || bestGpaRatio > 0) academicScore += 4;
  else {
    weaknesses.push({
      area: 'Academic grades & classification',
      severity: 'high',
      detail: 'No degree classification or GPA with grading scale is recorded on your education history.',
      impact: 'Many competitive scholarships screen automatically on First Class / Distinction / >=3.5 GPA.',
    });
    roadmap.push({
      horizon: '30_days',
      action: 'Add your official degree classification and GPA with grading scale (e.g. 3.8/4.0 or 4.5/5.0) to your Profile.',
      expectedGain: '+6 to +10% competitiveness & unlocks grade-gated scholarships',
    });
  }

  if (awards.length > 0 || leadership.length > 0) academicScore += 3;
  else {
    weaknesses.push({
      area: 'Awards & leadership evidence',
      severity: 'medium',
      detail: 'No academic awards, scholarships, or leadership roles are recorded.',
      impact: 'Merit fellowships (Chevening, Commonwealth, Fulbright, DAAD) weight leadership and distinction heavily.',
    });
    roadmap.push({
      horizon: '60_days',
      action: 'Document any academic prizes, Dean’s list honours, teaching/mentoring, or community leadership roles.',
      expectedGain: '+3 to +5% on merit-based scholarship rubrics',
    });
  }

  // 2. Publication & Citation Impact (0-25)
  let pubScore = 0;
  const totalCitations = publications.reduce((sum, p) => sum + (typeof p.citationCount === 'number' ? p.citationCount : 0), 0);
  const doiVerifiedCount = publications.filter((p) => p.doiVerified).length;
  if (publications.length >= 5) pubScore += 12;
  else if (publications.length >= 2) pubScore += 8;
  else if (publications.length === 1) pubScore += 5;

  if (totalCitations >= 50) pubScore += 8;
  else if (totalCitations >= 10) pubScore += 5;
  else if (totalCitations >= 1) pubScore += 3;

  if (doiVerifiedCount > 0 || publications.some((p) => p.venue && p.publicationDate)) pubScore += 5;

  if (publications.length === 0) {
    weaknesses.push({
      area: 'Research outputs & publications',
      severity: 'high',
      detail: 'No publications or preprints are recorded on your profile.',
      impact: 'PhD and research grant panels look for evidence of independent scholarly output.',
    });
    roadmap.push({
      horizon: '90_days',
      action: 'Import existing works from Google Scholar / ORCID or publish a working paper / preprint (arXiv, SSRN, OSF) from your thesis.',
      expectedGain: '+8 to +15% for PhD & research grants',
    });
  } else if (doiVerifiedCount === 0) {
    roadmap.push({
      horizon: '30_days',
      action: 'Run DOI verification on the Research page so funders see externally verified citation counts.',
      expectedGain: '+3 to +5% credibility on research-track applications',
    });
  }

  // 3. Research & Supervisor Alignment (0-20)
  let researchScore = 0;
  if (interests.length >= 2) researchScore += 6;
  else if (interests.length === 1) researchScore += 3;
  else {
    weaknesses.push({
      area: 'Research interests',
      severity: 'high',
      detail: 'No specific research interests are confirmed on your profile.',
      impact: 'Supervisor matching and topic relevance scoring cannot align you with targeted grants.',
    });
    roadmap.push({
      horizon: '30_days',
      action: 'Add 2-4 specific research topics/methods to your Profile and refresh supervisor matches.',
      expectedGain: '+6% alignment and sharper supervisor discovery',
    });
  }

  if (researchExp.length >= 1) researchScore += 6;
  else {
    weaknesses.push({
      area: 'Research experience description',
      severity: 'medium',
      detail: 'No research projects, thesis work, or lab experience are listed under Research Experience.',
      impact: 'Grant reviewers look for concrete methodology and research execution evidence.',
    });
    roadmap.push({
      horizon: '30_days',
      action: 'Add your thesis, capstone, or lab projects under Research Experience with methods and outcomes.',
      expectedGain: '+6% on research-readiness criteria',
    });
  }

  if (input.supervisorsContacted >= 1) researchScore += 8;
  else if (input.supervisorsSaved >= 1) researchScore += 4;
  else {
    weaknesses.push({
      area: 'Supervisor endorsement',
      severity: 'high',
      detail: 'No prospective supervisors have been shortlisted or contacted yet.',
      impact: 'For UKRI, PhD studentships, and research fellowships, having a supportive host supervisor dramatically raises win probability.',
    });
    roadmap.push({
      horizon: '60_days',
      action: 'Shortlist 3-5 matching supervisors on the Research page and send tailored enquiry drafts via Communications.',
      expectedGain: '+8 to +12% win probability on doctoral & fellowship calls',
    });
  }

  // 4. Eligibility & Funding Fit (0-15)
  let fitScore = 10;
  if (input.opportunity) {
    if (input.opportunity.eligibilityOutcome === 'ineligible') fitScore = 0;
    else if (input.opportunity.eligibilityOutcome === 'eligible') fitScore = 15;
    else if (input.opportunity.eligibilityOutcome === 'potentially_eligible') fitScore = 11;
    else if (input.opportunity.eligibilityOutcome === 'requires_clarification') {
      fitScore = 6;
      weaknesses.push({
        area: 'Unresolved eligibility criteria',
        severity: 'critical',
        detail: `Some eligibility requirements for "${input.opportunity.title}" could not be verified from your profile.`,
        impact: 'Unconfirmed eligibility risks automatic desk rejection.',
      });
    }
  } else {
    const hasNat = Boolean((profile.personal as any)?.nationality);
    const hasRes = Boolean((profile.personal as any)?.countryOfResidence);
    const hasGoals = Boolean(((profile.goals as any)?.targetCountries ?? []).length && ((profile.goals as any)?.targetDegreeLevels ?? []).length);
    fitScore = (hasNat ? 5 : 0) + (hasRes ? 5 : 0) + (hasGoals ? 5 : 0);
    if (!hasNat || !hasRes) {
      weaknesses.push({
        area: 'Nationality & residence',
        severity: 'critical',
        detail: 'Missing nationality or country of residence.',
        impact: 'Blocks eligibility checks on country-restricted scholarships.',
      });
    }
  }

  // 5. Application Readiness (0-15)
  let readyScore = 0;
  if (input.approvedDocuments >= 2) readyScore += 10;
  else if (input.approvedDocuments >= 1) readyScore += 6;
  else if (input.activeApplications >= 1) readyScore += 3;
  else {
    roadmap.push({
      horizon: '30_days',
      action: 'Run the Auto-Shortlist & Application Prep agent to generate traceable CV, Statement of Purpose, and Research Proposal drafts for your top matches.',
      expectedGain: '+10% readiness and faster submission turnaround',
    });
  }
  if (input.activeApplications >= 3) readyScore += 5;
  else if (input.activeApplications >= 1) readyScore += 3;

  const dimensions: DimensionScore[] = [
    { key: 'academic', label: 'Academic Track Record', score: academicScore, maxScore: 25, summary: `${education.length} qualification(s), ${awards.length} award(s)` },
    { key: 'publications', label: 'Publications & Citations', score: pubScore, maxScore: 25, summary: `${publications.length} paper(s), ${totalCitations.toLocaleString()} citation(s)` },
    { key: 'research', label: 'Research & Supervisor Alignment', score: researchScore, maxScore: 20, summary: `${interests.length} topic(s), ${input.supervisorsContacted} supervisor(s) contacted` },
    { key: 'fit', label: 'Eligibility & Funding Fit', score: fitScore, maxScore: 15, summary: input.opportunity?.eligibilityOutcome ? input.opportunity.eligibilityOutcome.replace('_', ' ') : 'Profile eligibility signals' },
    { key: 'readiness', label: 'Application Readiness', score: readyScore, maxScore: 15, summary: `${input.activeApplications} active app(s), ${input.approvedDocuments} approved doc(s)` },
  ];

  let winProbability = dimensions.reduce((s, d) => s + d.score, 0);
  if (input.opportunity?.eligibilityOutcome === 'ineligible') winProbability = Math.min(winProbability, 10);
  winProbability = Math.max(0, Math.min(100, Math.round(winProbability)));

  const tier: CompetitivenessScore['tier'] =
    winProbability >= 75 ? 'strong' : winProbability >= 55 ? 'competitive' : winProbability >= 35 ? 'stretch' : 'unlikely';

  return { winProbability, tier, dimensions, weaknesses, roadmap };
}
