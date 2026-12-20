export type DetectedDecision = 'offered' | 'rejected' | 'waitlisted' | 'interview_invited' | 'additional_information_requested' | 'under_review';

const PATTERNS: [DetectedDecision, RegExp][] = [
  ['rejected', /\b(regret to inform|unfortunately,? (you|your application) (have|has) not been|not been (selected|successful|shortlisted)|unable to offer|unsuccessful)\b/i],
  ['waitlisted', /\b(wait ?list(ed)?|reserve list|reserve candidate)\b/i],
  ['offered', /\b(pleased to (offer|inform you that you have been (selected|awarded))|congratulations[^.]{0,80}(award|selected|scholarship|offer)|offer of (a |the )?(scholarship|award|funding|studentship))\b/i],
  ['interview_invited', /\b(invite you (to|for) (an |a )?interview|interview invitation|shortlisted for (an |the )?interview)\b/i],
  ['additional_information_requested', /\b(please (provide|submit|send) (the following|additional|further)|additional (information|documents?) (is|are) required|missing (document|information))\b/i],
  ['under_review', /\b(application (has been|was) received|currently under review|being reviewed)\b/i],
];

/** Suggests a decision from an inbound message. The user must confirm before it is recorded. */
export function detectDecision(text: string): { decision: DetectedDecision; evidence: string } | null {
  const sentences = text.replace(/\s+/g, ' ').split(/(?<=[.!?])\s+/);
  for (const [decision, re] of PATTERNS) {
    const s = sentences.find((x) => re.test(x));
    if (s) return { decision, evidence: s.trim().slice(0, 600) };
  }
  return null;
}

export function extractDeadline(text: string): string | null {
  const m = text.match(/\b(?:by|before|no later than|deadline(?: is)?:?)\s+(\d{1,2}(?:st|nd|rd|th)? \w+ \d{4}|\w+ \d{1,2}(?:st|nd|rd|th)?,? \d{4}|\d{4}-\d{2}-\d{2})/i);
  if (!m) return null;
  const d = new Date(m[1].replace(/(\d)(st|nd|rd|th)/, '$1'));
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}
