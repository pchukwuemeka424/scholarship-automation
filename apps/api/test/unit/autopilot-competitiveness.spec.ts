import { describe, expect, it } from 'vitest';
import { AutopilotService, selectTopMatchesForAutopilot } from '../../src/modules/applications/autopilot.service';
import { scoreCompetitiveness } from '../../src/modules/competitiveness/scorer';
import type { ScopedProfile } from '../../src/modules/privacy/permission-gateway.service';

describe('scoreCompetitiveness', () => {
  it('scores a strong research profile as strong and flags few weaknesses', () => {
    const profile: ScopedProfile = {
      userId: 'u1',
      grantedScopes: [],
      personal: { fullName: 'Amara Okafor', nationality: 'Nigerian', countryOfResidence: 'Nigeria' },
      goals: { targetDegreeLevels: ['phd'], targetCountries: ['United Kingdom'] },
      education: [{ degreeLevel: 'masters', classification: 'First Class Honours', gpa: { value: 3.9, scale: 4 } }],
      publications: Array.from({ length: 6 }, (_, i) => ({ title: `Paper ${i}`, citationCount: 15, doiVerified: true, venue: 'Journal', publicationDate: '2024' })),
      researchInterests: [{ topic: 'AI' }, { topic: 'Hydrology' }],
      researchExperience: [{ title: 'Flood Lab' }],
      awards: [{ title: 'Dean List' }],
    };
    const res = scoreCompetitiveness({
      profile,
      supervisorsSaved: 3,
      supervisorsContacted: 2,
      activeApplications: 3,
      approvedDocuments: 2,
      opportunity: { title: 'UKRI PhD', eligibilityOutcome: 'eligible', relevanceScore: 90 },
    });
    expect(res.winProbability).toBeGreaterThanOrEqual(85);
    expect(res.tier).toBe('strong');
    expect(res.dimensions).toHaveLength(5);
  });

  it('caps win probability for ineligible opportunities and flags missing profile evidence', () => {
    const profile: ScopedProfile = { userId: 'u1', grantedScopes: [], education: [], publications: [], researchInterests: [] };
    const res = scoreCompetitiveness({
      profile,
      supervisorsSaved: 0,
      supervisorsContacted: 0,
      activeApplications: 0,
      approvedDocuments: 0,
      opportunity: { title: 'Closed Award', eligibilityOutcome: 'ineligible' },
    });
    expect(res.winProbability).toBeLessThanOrEqual(10);
    expect(res.tier).toBe('unlikely');
    expect(res.weaknesses.length).toBeGreaterThan(0);
    expect(res.roadmap.length).toBeGreaterThan(0);
  });
});

describe('selectTopMatchesForAutopilot', () => {
  it('prefers eligible over potentially_eligible, skips existing applications and dismissed matches, and respects maxPerRun', () => {
    const selected = selectTopMatchesForAutopilot(
      [
        { opportunityId: 'o1', eligibilityOutcome: 'potentially_eligible', relevanceScore: 95 },
        { opportunityId: 'o2', eligibilityOutcome: 'eligible', relevanceScore: 80 },
        { opportunityId: 'o3', eligibilityOutcome: 'eligible', relevanceScore: 90 },
        { opportunityId: 'o4', eligibilityOutcome: 'eligible', relevanceScore: 99, status: 'dismissed' },
        { opportunityId: 'o5', eligibilityOutcome: 'ineligible', relevanceScore: 99 },
        { opportunityId: 'o6', eligibilityOutcome: 'eligible', relevanceScore: 60 },
      ],
      new Set(['o3']),
      { minRelevance: 70, maxPerRun: 2 },
    );
    expect(selected.map((m) => m.opportunityId)).toEqual(['o2', 'o1']);
  });
});

describe('AutopilotService.fullCycle', () => {
  const make = (opts: { shortlisted: boolean; failOn?: string }) => {
    const calls: string[] = [];
    const orchestrator = {
      run: async ({ agent, task }: { agent: string; task: string }) => {
        calls.push(`${agent}:${task}`);
        if (opts.failOn === `${agent}:${task}`) throw new Error('boom');
        if (agent === 'eligibility_intelligence') throw new Error('Missing permission: academic_qualifications');
        return { summary: `${agent} ok` };
      },
    };
    const db = { matches: { exists: async () => (opts.shortlisted ? { _id: 'm' } : null) } };
    const svc = new AutopilotService(db as never, {} as never, {} as never, {} as never, {} as never, orchestrator as never);
    return { svc, calls };
  };

  it('runs steps in order, records permission skips, and skips strategy without a shortlist', async () => {
    const { svc, calls } = make({ shortlisted: false });
    const res = await svc.fullCycle('507f1f77bcf86cd799439011', 'scheduled');
    expect(calls).toEqual(['eligibility_intelligence:assess_all', 'competitiveness_coach:assess', 'autopilot_prep:prepare_top_matches']);
    expect(res.steps[0].status).toBe('skipped');
    expect(res.steps.at(-1)).toMatchObject({ step: 'funding_strategy:build', status: 'skipped' });
  });

  it('continues after a failed step and includes research steps in manual mode', async () => {
    const { svc, calls } = make({ shortlisted: true, failOn: 'cv_gap_analysis:analyse' });
    const res = await svc.fullCycle('507f1f77bcf86cd799439011', 'manual');
    expect(calls).toContain('research_matching:refresh');
    expect(calls.at(-1)).toBe('funding_strategy:build');
    expect(res.steps.find((s) => s.step === 'cv_gap_analysis:analyse')?.status).toBe('failed');
  });
});

describe('selectTopMatchesForAutopilot topic gate', () => {
  it('rejects matches that only score on level and timing', () => {
    const picked = selectTopMatchesForAutopilot(
      [
        { opportunityId: 'off-topic', eligibilityOutcome: 'eligible', relevanceScore: 69, topicFit: 0.25 },
        { opportunityId: 'on-topic', eligibilityOutcome: 'potentially_eligible', relevanceScore: 65, topicFit: 0.7 },
      ],
      new Set(),
      { minRelevance: 60, maxPerRun: 3, minTopicFit: 0.5 },
    );
    expect(picked.map((m) => m.opportunityId)).toEqual(['on-topic']);
  });
});
