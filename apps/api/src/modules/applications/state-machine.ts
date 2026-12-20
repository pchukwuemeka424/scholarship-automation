import type { ApplicationStatus } from '../../database/applications.schemas';

const TERMINAL: ApplicationStatus[] = ['rejected', 'withdrawn', 'closed'];

/** Allowed lifecycle transitions. Withdraw/close are allowed from any non-terminal state. */
export const TRANSITIONS: Record<ApplicationStatus, ApplicationStatus[]> = {
  discovered: ['eligibility_assessed', 'shortlisted', 'preparation_in_progress'],
  eligibility_assessed: ['shortlisted', 'preparation_in_progress'],
  shortlisted: ['preparation_in_progress'],
  preparation_in_progress: ['awaiting_approval'],
  awaiting_approval: ['preparation_in_progress', 'ready_for_submission'],
  ready_for_submission: ['preparation_in_progress', 'submitted'],
  submitted: ['under_review', 'additional_information_requested', 'interview_invited', 'offered', 'rejected', 'waitlisted'],
  under_review: ['additional_information_requested', 'interview_invited', 'offered', 'rejected', 'waitlisted'],
  additional_information_requested: ['under_review', 'interview_invited', 'offered', 'rejected', 'waitlisted'],
  interview_invited: ['under_review', 'offered', 'rejected', 'waitlisted'],
  waitlisted: ['offered', 'rejected'],
  offered: ['closed'],
  rejected: [],
  withdrawn: [],
  closed: [],
};

/** Transitions that represent an external decision and therefore require evidence. */
export const DECISION_STATES: ApplicationStatus[] = ['interview_invited', 'offered', 'rejected', 'waitlisted', 'additional_information_requested'];

/** Transitions only the system may perform (after checks/approval), never via a plain status update. */
export const GUARDED_STATES: ApplicationStatus[] = ['ready_for_submission', 'submitted'];

export function canTransition(from: ApplicationStatus, to: ApplicationStatus): boolean {
  if (from === to) return false;
  if ((to === 'withdrawn' || to === 'closed') && !TERMINAL.includes(from)) return true;
  return TRANSITIONS[from]?.includes(to) ?? false;
}

export class InvalidTransitionError extends Error {
  constructor(
    readonly from: ApplicationStatus,
    readonly to: ApplicationStatus,
  ) {
    super(`Cannot move an application from "${from.replace(/_/g, ' ')}" to "${to.replace(/_/g, ' ')}"`);
  }
}

export function assertTransition(from: ApplicationStatus, to: ApplicationStatus) {
  if (!canTransition(from, to)) throw new InvalidTransitionError(from, to);
}

export function isActive(status: ApplicationStatus) {
  return !TERMINAL.includes(status) && status !== 'offered';
}
