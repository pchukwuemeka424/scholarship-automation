/** Keyword categorisation of funder feedback. Only categories evidenced by the feedback text are returned. */
const CATEGORIES: { category: string; test: RegExp; suggestion: string }[] = [
  { category: 'competition', test: /high (number|volume) of (applications|applicants)|highly competitive|exceptionally strong field|limited (number of )?(awards|places|funding)/i, suggestion: 'Feedback cites competition volume rather than a specific weakness; consider applying to more opportunities in parallel.' },
  { category: 'eligibility', test: /not eligible|ineligib|does not meet (the )?(eligibility|minimum)|outside (the )?(scope|remit)/i, suggestion: 'Re-check the eligibility rules for similar calls before applying; update any missing profile information.' },
  { category: 'academic_record', test: /academic (record|merit|performance)|grades?|gpa|classification|transcript/i, suggestion: 'Highlight academic distinctions and context for grades; target calls weighting research potential.' },
  { category: 'research_proposal', test: /proposal|research (plan|question|design)|methodolog|feasib/i, suggestion: 'Strengthen the research proposal: clearer questions, methodology and feasibility. Run the quality check against selection criteria.' },
  { category: 'research_experience', test: /research (experience|output|track record)|publication/i, suggestion: 'Build research evidence (outputs, presentations, preprints) and describe methods and contributions precisely.' },
  { category: 'fit', test: /\bfit\b|alignment|priorit(y|ies)|strategic|not aligned/i, suggestion: 'Tailor documents to the funder’s stated priorities and explain alignment explicitly.' },
  { category: 'leadership_impact', test: /leadership|impact|community|potential to (contribute|lead)/i, suggestion: 'Evidence leadership and impact with concrete, verifiable examples from your recorded experience.' },
  { category: 'references', test: /reference|referee|recommendation/i, suggestion: 'Brief referees earlier with your goals and the selection criteria.' },
  { category: 'interview', test: /interview/i, suggestion: 'Prepare structured interview answers linked to the selection criteria.' },
  { category: 'documentation', test: /incomplete|missing (document|information)|late|deadline|format/i, suggestion: 'Use the readiness checklist and submit earlier to avoid documentation issues.' },
  { category: 'language', test: /language|english|ielts|toefl/i, suggestion: 'Check language requirements and test-score validity dates.' },
];

export function analyseFeedback(feedback: string | undefined | null) {
  if (!feedback?.trim()) return { reasons: [], suggestions: ['No feedback was provided. Consider politely requesting feedback from the funder.'] };
  const sentences = feedback.split(/(?<=[.!?])\s+/);
  const reasons: { category: string; detail: string }[] = [];
  const suggestions: string[] = [];
  for (const c of CATEGORIES) {
    const s = sentences.find((x) => c.test.test(x));
    if (s) {
      reasons.push({ category: c.category, detail: s.trim().slice(0, 500) });
      suggestions.push(c.suggestion);
    }
  }
  if (!reasons.length) suggestions.push('The feedback does not state specific reasons; consider requesting detailed feedback.');
  return { reasons, suggestions };
}
