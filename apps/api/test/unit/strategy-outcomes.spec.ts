import { describe, expect, it } from 'vitest';
import { detectDecision, extractDeadline } from '../../src/modules/communication/inbound';
import { classifyDegreeLevels, normaliseCountry, parseMoney } from '../../src/modules/funding/classify';
import { analyseFeedback } from '../../src/modules/outcomes/rejection-analysis';
import { annualValue, buildStrategy, StrategyOpportunity } from '../../src/modules/strategy/strategy';

describe('funding strategy', () => {
  const a: StrategyOpportunity = { id: 'a', title: 'Fees award', tuitionCoverage: 'full', amount: { max: 20000, currency: 'GBP', period: 'annual' }, stacking: { policy: 'allowed' } };
  const b: StrategyOpportunity = { id: 'b', title: 'Stipend', livingStipend: { max: 1500, currency: 'GBP', period: 'monthly' }, stacking: { policy: 'allowed' } };
  const exclusive: StrategyOpportunity = { id: 'c', title: 'Exclusive', amount: { max: 10000, currency: 'GBP', period: 'annual' }, stacking: { policy: 'not_allowed', text: 'Cannot be combined' } };

  it('annualises stated amounts and refuses to guess missing ones', () => {
    expect(annualValue(b, 3)).toMatchObject({ value: 18000, currency: 'GBP' });
    expect(annualValue({ id: 'x', title: 'x', amount: { max: 30000, currency: 'GBP', period: 'total' } }, 3)?.value).toBe(10000);
    expect(annualValue({ id: 'x', title: 'No amount' }, 3)).toBeNull();
  });

  it('never assumes awards can be combined', () => {
    const r = buildStrategy([a, exclusive], { amount: 40000, currency: 'GBP', years: 3 });
    expect(r.conflicts.some((c) => c.reason.includes('cannot be held with other awards'))).toBe(true);
    expect(r.packages.filter((p) => p.opportunityIds.length > 1).every((p) => p.compatibility !== 'compatible')).toBe(true);
  });

  it('computes remaining gap only in a matching currency', () => {
    const r = buildStrategy([a, b], { amount: 45000, currency: 'GBP', years: 3 });
    const combo = r.packages.find((p) => p.opportunityIds.length === 2);
    expect(combo?.compatibility).toBe('compatible');
    expect(combo?.remainingGap).toBe(7000);
    const usd = buildStrategy([a], { amount: 45000, currency: 'USD', years: 3 });
    expect(usd.packages[0].remainingGap).toBeNull();
  });
});

describe('inbound message analysis', () => {
  it.each([
    ['We regret to inform you that your application has not been successful.', 'rejected'],
    ['Congratulations! We are pleased to offer you the scholarship.', 'offered'],
    ['We would like to invite you to an interview on 3 March.', 'interview_invited'],
    ['You have been placed on the reserve list.', 'waitlisted'],
    ['Please provide the following documents: transcript.', 'additional_information_requested'],
  ])('%s -> %s', (text, decision) => expect(detectDecision(text)?.decision).toBe(decision));

  it('returns null rather than guessing', () => {
    expect(detectDecision('Thank you for your email.')).toBeNull();
  });

  it('extracts response deadlines', () => {
    expect(extractDeadline('Please reply by 15 March 2027.')).toBe('2027-03-15');
    expect(extractDeadline('No dates here')).toBeNull();
  });
});

describe('rejection feedback analysis', () => {
  it('only reports categories evidenced by the feedback', () => {
    const r = analyseFeedback('The panel felt the research proposal lacked a clear methodology. The competition was highly competitive this year.');
    expect(r.reasons.map((x) => x.category).sort()).toEqual(['competition', 'research_proposal']);
    expect(r.reasons[0].detail.length).toBeGreaterThan(0);
  });

  it('does not invent reasons when no feedback is given', () => {
    expect(analyseFeedback('')).toEqual({ reasons: [], suggestions: [expect.stringMatching(/requesting feedback/)] });
  });
});

describe('opportunity classification', () => {
  it('classifies degree levels and countries', () => {
    expect(classifyDegreeLevels('Fully funded PhD studentship and postdoctoral fellowship')).toEqual(expect.arrayContaining(['phd', 'postdoc']));
    expect(normaliseCountry('UK')).toBe('United Kingdom');
    expect(normaliseCountry('U.S.A.')).toBe('United States');
  });

  it('parses money ranges', () => {
    expect(parseMoney('£18,622 to £20,000 per year')).toMatchObject({ min: 18622, max: 20000, currency: 'GBP' });
    expect(parseMoney('not stated')).toBeUndefined();
  });
});
