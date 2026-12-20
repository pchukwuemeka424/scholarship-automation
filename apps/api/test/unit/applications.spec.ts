import { describe, expect, it } from 'vitest';
import { checkDocument, documentTypesFor, unsupportedNumbers, wordCount } from '../../src/modules/applications/documents';
import { guidedSteps, mapPortalFields } from '../../src/modules/applications/portal-mapping';
import { assertTransition, canTransition, InvalidTransitionError, isActive } from '../../src/modules/applications/state-machine';
import type { ScopedProfile } from '../../src/modules/privacy/permission-gateway.service';

describe('application state machine', () => {
  it('follows the prepared -> approved -> submitted path', () => {
    expect(canTransition('preparation_in_progress', 'awaiting_approval')).toBe(true);
    expect(canTransition('awaiting_approval', 'ready_for_submission')).toBe(true);
    expect(canTransition('ready_for_submission', 'submitted')).toBe(true);
  });

  it('cannot skip approval or leave terminal states', () => {
    expect(canTransition('preparation_in_progress', 'submitted')).toBe(false);
    expect(canTransition('shortlisted', 'ready_for_submission')).toBe(false);
    expect(canTransition('rejected', 'under_review')).toBe(false);
    expect(canTransition('withdrawn', 'preparation_in_progress')).toBe(false);
    expect(() => assertTransition('discovered', 'offered')).toThrow(InvalidTransitionError);
  });

  it('allows withdrawal from any non-terminal state', () => {
    expect(canTransition('submitted', 'withdrawn')).toBe(true);
    expect(canTransition('rejected', 'withdrawn')).toBe(false);
  });

  it('knows which states are active', () => {
    expect(isActive('under_review')).toBe(true);
    expect(isActive('offered')).toBe(false);
    expect(isActive('closed')).toBe(false);
  });
});

describe('document quality checks', () => {
  const evidence = [{ id: 'e1', collection: 'education', text: 'MSc Hydrology, University of Ibadan, 2021-2023, Distinction' }];

  it('counts words', () => {
    expect(wordCount("I've modelled the Niger basin's floods.")).toBe(6);
  });

  it('flags figures that are not in the evidence or the official call', () => {
    expect(unsupportedNumbers('I graduated in 2023 with 12 publications and a 95% score.', ['MSc 2023', 'Award of 3 years'])).toEqual(['12', '95%']);
  });

  it('flags claims without approved evidence and builds traceability', () => {
    const r = checkDocument({
      type: 'statement_of_purpose',
      content: 'I hold an MSc in Hydrology. I have won the Nobel Prize.',
      evidence,
      officialText: '',
      claims: [
        { claim: 'MSc in Hydrology', evidenceIds: ['e1'] },
        { claim: 'Won the Nobel Prize', evidenceIds: ['made-up'] },
      ],
    });
    expect(r.traceability).toHaveLength(1);
    expect(r.checks.unsupportedClaims[0]).toMatch(/Nobel Prize/);
  });

  it('detects placeholders, word-limit overruns and missing proposal sections', () => {
    const r = checkDocument({ type: 'research_proposal', content: 'Background: floods floods. [Insert supervisor name] TODO', wordLimit: 3, evidence, officialText: '' });
    expect(r.checks.withinWordLimit).toBe(false);
    expect(r.checks.formattingIssues[0]).toMatch(/placeholder/);
    expect(r.checks.grammarIssues[0]).toMatch(/Repeated words/);
    expect(r.checks.missingSections.length).toBeGreaterThan(0);
  });

  it('maps funder requirements to document types', () => {
    expect(documentTypesFor(['CV', 'Research proposal (2 pages)', 'Budget justification'])).toEqual(expect.arrayContaining(['academic_cv', 'research_proposal', 'funding_justification']));
    expect(documentTypesFor([])).toEqual(['academic_cv', 'statement_of_purpose']);
  });
});

describe('portal field mapping', () => {
  const profile: ScopedProfile = {
    userId: 'u1',
    grantedScopes: [],
    personal: { fullName: 'Amara N. Okafor', email: 'amara@example.org', nationality: 'Nigerian' },
    education: [{ institution: 'University of Ibadan', degreeName: 'MSc Hydrology', subject: 'Hydrology', startDate: '2021' }],
  };
  const fields = [
    { selector: '#fn', label: 'First name', type: 'text', required: true },
    { selector: '#ln', label: 'Last name', type: 'text', required: true },
    { selector: '#em', label: 'Email address', type: 'email', required: true },
    { selector: '#nat', label: 'Nationality', type: 'select', required: true, options: ['Ghanaian', 'Nigerian'] },
    { selector: '#pp', label: 'Passport number', type: 'text', required: true },
    { selector: '#decl', label: 'I certify that the information is true', type: 'checkbox', required: true },
    { selector: '#pw', label: 'Portal password', type: 'password', required: true },
    { selector: '#sop', label: 'Statement of purpose', type: 'textarea', required: true },
    { selector: '#dob', label: 'Date of birth', type: 'date', required: true },
  ];
  const mapped = mapPortalFields(fields, { profile, answers: [], documents: [{ type: 'statement_of_purpose', content: 'Approved SOP text' }] });
  const by = (sel: string) => mapped.find((m) => m.selector === sel)!;

  it('fills only from approved data', () => {
    expect(by('#fn').value).toBe('Amara N.');
    expect(by('#ln').value).toBe('Okafor');
    expect(by('#em').value).toBe('amara@example.org');
    expect(by('#nat').value).toBe('Nigerian');
    expect(by('#sop').value).toBe('Approved SOP text');
  });

  it('never fills sensitive, legal or credential fields', () => {
    for (const sel of ['#pp', '#decl', '#pw']) {
      expect(by(sel).sensitive).toBe(true);
      expect(by(sel).value).toBeUndefined();
    }
  });

  it('leaves fields empty rather than inventing values', () => {
    expect(by('#dob').value).toBeUndefined();
  });

  it('produces guided steps that hand sensitive fields to the user', () => {
    const steps = guidedSteps('https://portal.example.org/apply', mapped, ['Login required: ...']);
    expect(steps[0]).toMatch(/official portal/);
    expect(steps.join('\n')).toMatch(/"Passport number": complete this yourself/);
    expect(steps.join('\n')).toMatch(/Sign in with your own portal account/);
  });
});
