import { describe, expect, it } from 'vitest';
import { classificationRank, eligibilityPercent, evaluateEligibility, Rule, scoreRelevance } from '../../src/modules/eligibility/engine';
import type { ScopedProfile } from '../../src/modules/privacy/permission-gateway.service';

const ALL_SCOPES = [
  'personal_information', 'academic_qualifications', 'research_publications', 'research_interests',
  'employment_history', 'skills_achievements', 'financial_information', 'applications', 'communications',
] as ScopedProfile['grantedScopes'];

function profile(overrides: Partial<ScopedProfile> = {}): ScopedProfile {
  return {
    userId: 'u1',
    grantedScopes: ALL_SCOPES,
    personal: { fullName: 'Amara Okafor', nationality: 'Nigerian', countryOfResidence: 'Nigeria' },
    goals: { targetDegreeLevels: ['phd'], targetCountries: ['United Kingdom'], targetDisciplines: ['hydrology'] },
    education: [
      { degreeLevel: 'masters', degreeName: 'MSc Hydrology', subject: 'Hydrology', institution: 'University of Ibadan', classification: 'Distinction', endDate: '2023' },
      { degreeLevel: 'undergraduate', degreeName: 'BSc Civil Engineering', subject: 'Civil Engineering', classification: 'First Class Honours', endDate: '2020' },
    ],
    researchInterests: [{ topic: 'flood forecasting' }],
    researchExperience: [{ title: 'Flood Forecasting Lab' }],
    publications: [{ title: 'ML for floods', publicationStatus: 'published' }],
    ...overrides,
  };
}

const opp = { title: 'Hydrology PhD studentship', status: 'open', deadline: new Date(Date.now() + 60 * 86_400_000), degreeLevels: ['phd'], country: 'United Kingdom', verificationStatus: 'verified' };
const rule = (type: string, params: Record<string, unknown>, mandatory = true): Rule => ({ type, params, mandatory, confidence: 0.9 });

describe('classificationRank', () => {
  it('ranks UK classifications and flags non-UK systems', () => {
    expect(classificationRank('First Class Honours')).toEqual({ rank: 4, system: 'uk' });
    expect(classificationRank('2:1')).toEqual({ rank: 3, system: 'uk' });
    expect(classificationRank('Distinction')).toEqual({ rank: 4, system: 'other' });
    expect(classificationRank('Very good')).toBeNull();
  });
});

describe('evaluateEligibility', () => {
  it('is eligible when every stated criterion is met', () => {
    const a = evaluateEligibility(profile(), opp, [rule('nationality_include', { countries: ['Nigeria', 'Ghana'] }), rule('prior_degree_required', { degreeLevel: 'masters' })]);
    expect(a.outcome).toBe('eligible');
    expect(a.met).toHaveLength(2);
  });

  it('is ineligible when a mandatory high-confidence rule fails', () => {
    const a = evaluateEligibility(profile(), opp, [rule('nationality_include', { countries: ['Canada'] })]);
    expect(a.outcome).toBe('ineligible');
    expect(a.notMet[0].detail).toMatch(/not among the eligible countries/);
  });

  it('treats low-confidence failures as uncertain rather than ineligible', () => {
    const a = evaluateEligibility(profile(), opp, [{ ...rule('nationality_include', { countries: ['Canada'] }), confidence: 0.4 }]);
    expect(a.outcome).toBe('potentially_eligible');
    expect(a.uncertain).toHaveLength(1);
  });

  it('never marks missing data as ineligible', () => {
    const a = evaluateEligibility(profile({ personal: { fullName: 'A' } }), opp, [rule('nationality_include', { countries: ['Canada'] })]);
    expect(a.outcome).toBe('requires_clarification');
    expect(a.notMet).toHaveLength(0);
  });

  it('reports a permission gap instead of reading ungranted data', () => {
    const a = evaluateEligibility(profile({ grantedScopes: ['academic_qualifications'] as ScopedProfile['grantedScopes'] }), opp, [rule('nationality_include', { countries: ['Nigeria'] })]);
    expect(a.missing[0].detail).toMatch(/AI access to "personal information" is not granted/);
  });

  it('marks closed or past-deadline opportunities as ineligible', () => {
    const a = evaluateEligibility(profile(), { ...opp, deadline: new Date(Date.now() - 86_400_000) }, []);
    expect(a.outcome).toBe('ineligible');
    expect(a.notMet[0].rule).toBe('deadline');
  });

  it('flags non-UK grades as needing equivalence confirmation', () => {
    const a = evaluateEligibility(profile(), opp, [rule('min_classification', { level: 'upper_second' })]);
    expect(a.uncertain[0].detail).toMatch(/non-UK grading system/);
  });

  it('does not compare GPAs on different scales', () => {
    const p = profile({ education: [{ degreeLevel: 'masters', gpa: { value: 3.8, scale: 4, raw: '3.8/4' }, endDate: '2023' }] });
    const a = evaluateEligibility(p, opp, [rule('min_gpa', { value: 4.5, scale: 5 })]);
    expect(a.outcome).toBe('potentially_eligible');
    expect(a.uncertain[0].detail).toMatch(/different scale/);
  });

  it('has no structured criteria => potentially eligible with guidance', () => {
    const a = evaluateEligibility(profile(), opp, []);
    expect(a.outcome).toBe('potentially_eligible');
    expect(a.nextAction).toMatch(/official eligibility guidance/);
  });
});

describe('scoreRelevance', () => {
  it('scores matching level, topic and destination highly', () => {
    const { relevance, factors } = scoreRelevance(profile(), { ...opp, description: 'Flood forecasting and hydrology research' });
    expect(relevance).toBeGreaterThanOrEqual(80);
    expect(factors.map((f) => f.factor)).toEqual(['study_level', 'topic', 'destination', 'timing', 'source_verification']);
  });

  it('scores closed opportunities with zero timing', () => {
    const { factors } = scoreRelevance(profile(), { ...opp, status: 'closed' });
    expect(factors.find((f) => f.factor === 'timing')!.score).toBe(0);
  });

  it('stays within 0..100', () => {
    const { relevance } = scoreRelevance(profile({ goals: {} , researchInterests: [], education: [] }), { title: 'x' });
    expect(relevance).toBeGreaterThanOrEqual(0);
    expect(relevance).toBeLessThanOrEqual(100);
  });
});

describe('eligibilityPercent', () => {
  const c = (rule: string) => ({ rule, requirement: rule, detail: '' });
  const factors = [
    { factor: 'study_level', weight: 30, score: 1, note: '' },
    { factor: 'topic', weight: 35, score: 0.6, note: '' },
  ];

  it('lowers the score for an unmet criterion instead of blocking', () => {
    const score = eligibilityPercent({ met: [c('a'), c('b'), c('d')], notMet: [c('nationality_include')], missing: [], uncertain: [] }, factors);
    expect(score).toBeGreaterThan(60);
    expect(score).toBeLessThan(100);
  });

  it('counts missing and unclear criteria as half met', () => {
    const allMet = eligibilityPercent({ met: [c('a'), c('b')], notMet: [], missing: [], uncertain: [] }, factors);
    const halfKnown = eligibilityPercent({ met: [c('a')], notMet: [], missing: [c('b')], uncertain: [] }, factors);
    expect(allMet).toBeGreaterThan(halfKnown);
  });

  it('falls back to CV fit when no criteria were extracted', () => {
    expect(eligibilityPercent({ met: [], notMet: [], missing: [], uncertain: [] }, factors)).toBe(Math.round((0.45 + 0.6 * 0.55) * 100));
  });

  it('returns 0% when the CV does not match the research topic', () => {
    const offTopic = [
      { factor: 'study_level', weight: 30, score: 1, note: '' },
      { factor: 'topic', weight: 35, score: 0, note: 'No shared topic keywords' },
    ];
    expect(eligibilityPercent({ met: [c('a'), c('b')], notMet: [], missing: [], uncertain: [] }, offTopic)).toBe(0);
  });
});

describe('domain / profession mismatch gate', () => {
  const techProfile: ScopedProfile = {
    userId: 'u-tech',
    grantedScopes: ['personal_information', 'academic_qualifications', 'research_interests', 'employment_history', 'skills_achievements'],
    education: [{ degreeName: 'BSc', subject: 'Computer Science', degreeLevel: 'undergraduate' }],
    employment: [{ role: 'Software Engineer', organisation: 'Acme Tech' }],
    researchInterests: [{ topic: 'Cybersecurity', keywords: ['network security'] }],
    skills: [{ name: 'Python' }],
    goals: { targetDegreeLevels: ['phd'], targetDisciplines: ['Cybersecurity'] },
  };

  it('marks a tech CV ineligible (0%) for a medicine / clinical scholarship', () => {
    const opp = { title: 'MRC: Early independence clinician scientist fellowship', organisationName: 'Medical Research Council', status: 'open', degreeLevels: ['phd'] };
    const a = evaluateEligibility(techProfile, opp, []);
    expect(a.outcome).toBe('ineligible');
    expect(a.notMet.some((c) => c.rule === 'domain_mismatch')).toBe(true);
    const { factors } = scoreRelevance(techProfile, opp, 0.5);
    expect(eligibilityPercent(a, factors)).toBe(0);
  });

  it('does not block a tech CV for a cybersecurity or general scholarship', () => {
    const cyberOpp = { title: 'Horizon Europe Cybersecurity Doctoral Network', status: 'open', degreeLevels: ['phd'] };
    const generalOpp = { title: 'Chevening Global Scholarship', status: 'open', degreeLevels: ['phd'] };
    expect(evaluateEligibility(techProfile, cyberOpp, []).notMet.some((c) => c.rule === 'domain_mismatch')).toBe(false);
    expect(evaluateEligibility(techProfile, generalOpp, []).notMet.some((c) => c.rule === 'domain_mismatch')).toBe(false);
  });
});
