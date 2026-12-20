export interface ProfileQuestion {
  key: string;
  question: string;
  reason: string;
}

/**
 * Essential clarifying questions, in priority order. Only information that materially affects
 * funding eligibility is asked; the UI presents one question at a time.
 */
const ESSENTIAL: Record<string, ProfileQuestion> = {
  'personal.nationality': {
    key: 'personal.nationality',
    question: 'What is your nationality (citizenship)? If you hold more than one, list them all.',
    reason: 'Many scholarships restrict eligibility by nationality. We never infer this from your name or CV.',
  },
  'personal.countryOfResidence': {
    key: 'personal.countryOfResidence',
    question: 'Which country do you currently live in?',
    reason: 'Some funders require applicants to be resident in, or outside, particular countries.',
  },
  'goals.targetDegreeLevels': {
    key: 'goals.targetDegreeLevels',
    question: "What level of study or research funding are you looking for (for example Master's, PhD or postdoctoral)?",
    reason: 'This determines which funding categories we search for you.',
  },
  researchInterests: {
    key: 'researchInterests',
    question: 'What subjects or research topics do you want funding for? A few keywords are enough.',
    reason: 'Used to match you with relevant scholarships, supervisors and research groups.',
  },
};

export function buildQuestions(missing: string[]): ProfileQuestion[] {
  const out: ProfileQuestion[] = [];
  for (const key of ['personal.nationality', 'personal.countryOfResidence', 'goals.targetDegreeLevels', 'researchInterests']) {
    if (key === 'goals.targetDegreeLevels' || missing.includes(key)) out.push(ESSENTIAL[key]);
  }
  for (const m of missing) {
    const edu = m.match(/^education\[(\d+)\]\.(endDate|result)$/);
    if (!edu) continue;
    out.push({
      key: m,
      question:
        edu[2] === 'endDate'
          ? `When did you complete (or when do you expect to complete) qualification #${Number(edu[1]) + 1} listed on your CV?`
          : `What final grade, classification or GPA did you receive for qualification #${Number(edu[1]) + 1}? You can skip this if it is not yet awarded.`,
      reason: 'Academic requirements often depend on completion dates and results.',
    });
  }
  return out;
}

export { ESSENTIAL as ESSENTIAL_QUESTIONS };
