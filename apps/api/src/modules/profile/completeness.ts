export interface ProfileSnapshot {
  personal?: { fullName?: string; email?: string; nationality?: string; countryOfResidence?: string; summary?: string };
  goals?: { targetDegreeLevels?: string[]; targetCountries?: string[]; targetDisciplines?: string[] } | null;
  education?: Record<string, any>[];
  publications?: Record<string, any>[];
  researchExperience?: Record<string, any>[];
  researchInterests?: Record<string, any>[];
  employment?: Record<string, any>[];
  skills?: Record<string, any>[];
  certifications?: Record<string, any>[];
  awards?: Record<string, any>[];
  leadership?: Record<string, any>[];
  volunteering?: Record<string, any>[];
}

export interface CompletenessItem {
  key: string;
  label: string;
  weight: number;
  achieved: number; // 0..1
  hint?: string;
}

/**
 * Profile completeness measures whether information is *present and clear*.
 * It says nothing about how competitive the applicant is.
 */
export function computeCompleteness(p: ProfileSnapshot): { score: number; items: CompletenessItem[] } {
  const edu = p.education ?? [];
  const eduWithDates = edu.filter((e) => e.endDate || e.isOngoing).length;
  const eduWithResult = edu.filter((e) => e.classification || e.gpa?.value != null || e.isOngoing || e.degreeLevel === 'secondary').length;
  const pubs = p.publications ?? [];
  const pubsWithMeta = pubs.filter((x) => x.venue && x.publicationDate).length;
  const research = p.researchExperience ?? [];
  const researchDescribed = research.filter((r) => (r.responsibilities?.length ?? 0) + (r.achievements?.length ?? 0) > 0 || r.topics?.length).length;
  const ratio = (n: number, d: number) => (d ? n / d : 0);

  const items: CompletenessItem[] = [
    { key: 'identity', label: 'Name and contact email', weight: 5, achieved: ratio(Number(Boolean(p.personal?.fullName)) + Number(Boolean(p.personal?.email)), 2) },
    { key: 'nationality', label: 'Nationality', weight: 10, achieved: p.personal?.nationality ? 1 : 0, hint: 'Required to check nationality-restricted funding' },
    { key: 'residence', label: 'Country of residence', weight: 6, achieved: p.personal?.countryOfResidence ? 1 : 0 },
    { key: 'goals', label: 'Target study level', weight: 8, achieved: p.goals?.targetDegreeLevels?.length ? 1 : 0 },
    { key: 'education', label: 'Education history', weight: 14, achieved: edu.length ? 1 : 0 },
    { key: 'education_dates', label: 'Qualification dates', weight: 8, achieved: ratio(eduWithDates, edu.length), hint: 'Add start and completion dates for each qualification' },
    { key: 'education_results', label: 'Grades or classifications', weight: 10, achieved: ratio(eduWithResult, edu.length), hint: 'Add classification or GPA with grading scale' },
    { key: 'research_interests', label: 'Research interests', weight: 9, achieved: (p.researchInterests?.length ?? 0) > 0 ? 1 : 0 },
    { key: 'research_experience', label: 'Research experience described', weight: 8, achieved: research.length ? ratio(researchDescribed, research.length) : 0 },
    { key: 'publications_metadata', label: 'Publication details', weight: 5, achieved: pubs.length ? ratio(pubsWithMeta, pubs.length) : 0.5, hint: 'Include venue and date for each publication' },
    { key: 'employment', label: 'Employment history', weight: 6, achieved: (p.employment?.length ?? 0) > 0 ? 1 : 0.3 },
    { key: 'skills', label: 'Skills and languages', weight: 5, achieved: (p.skills?.length ?? 0) > 0 ? 1 : 0 },
    { key: 'achievements', label: 'Awards, leadership or service', weight: 6, achieved: (p.awards?.length ?? 0) + (p.leadership?.length ?? 0) + (p.volunteering?.length ?? 0) > 0 ? 1 : 0 },
  ];
  const total = items.reduce((s, i) => s + i.weight, 0);
  const score = Math.round((items.reduce((s, i) => s + i.weight * i.achieved, 0) / total) * 100);
  return { score, items };
}
