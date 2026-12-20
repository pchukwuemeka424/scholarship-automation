import { Injectable } from '@nestjs/common';
import { z, ZodType } from 'zod';
import type { PermissionScope } from '../../database/permissions.schemas';
import type { ScopedProfile } from '../privacy/permission-gateway.service';

export const AGENT_NAMES = [
  'cv_intelligence',
  'academic_profile',
  'cv_gap_analysis',
  'cv_improvement',
  'funding_discovery',
  'opportunity_verification',
  'eligibility_intelligence',
  'funding_strategy',
  'research_matching',
  'application_preparation',
  'application_quality',
  'application_submission',
  'deadline_monitoring',
  'communication',
  'application_tracking',
  'outcome_intelligence',
  'funding_award',
  'competitiveness_coach',
  'autopilot_prep',
] as const;
export type AgentName = (typeof AGENT_NAMES)[number];

export const AGENT_LABELS: Record<AgentName, string> = {
  cv_intelligence: 'CV Intelligence Agent',
  academic_profile: 'Academic Profile Agent',
  cv_gap_analysis: 'CV Gap Analysis Agent',
  cv_improvement: 'CV Improvement Agent',
  funding_discovery: 'Global Funding Discovery Agent',
  opportunity_verification: 'Opportunity Verification Agent',
  eligibility_intelligence: 'Eligibility Intelligence Agent',
  funding_strategy: 'Funding Strategy Agent',
  research_matching: 'Research & Supervisor Matching Agent',
  application_preparation: 'Application Preparation Agent',
  application_quality: 'Application Quality Agent',
  application_submission: 'Application Submission Agent',
  deadline_monitoring: 'Deadline Monitoring Agent',
  communication: 'Communication Agent',
  application_tracking: 'Application Tracking Agent',
  outcome_intelligence: 'Outcome Intelligence Agent',
  funding_award: 'Funding Award Agent',
  competitiveness_coach: 'Win-Probability & Competitiveness Coach',
  autopilot_prep: 'Auto-Shortlist & Application Prep Agent',
};

export interface AgentContext {
  userId: string | null;
  taskId: string;
  agent: AgentName;
  attempt: number;
  /** True when a failure of this attempt will not be retried. */
  finalAttempt: boolean;
  /** Profile data restricted to the agent's declared scopes (required + granted optional). */
  profile(): Promise<ScopedProfile>;
  progress(message: string, extra?: { opportunityId?: string; applicationId?: string }): Promise<void>;
}

export class AgentApprovalRequired extends Error {
  constructor(
    message: string,
    readonly result: unknown,
  ) {
    super(message);
  }
}

/** Non-retryable failure (bad input, missing configuration, permission problems). */
export class AgentFatalError extends Error {}

export interface AgentDefinition<I extends ZodType = ZodType, O extends ZodType = ZodType> {
  name: AgentName;
  task: string;
  description: string;
  input: I;
  output: O;
  /** Profile scopes the agent cannot run without. */
  scopes: PermissionScope[];
  /** Scopes used when granted; silently omitted otherwise. */
  optionalScopes?: PermissionScope[];
  /** Background agents honour the user's automation pause. */
  background?: boolean;
  /** System-level agents run without a user (e.g. global discovery). */
  system?: boolean;
  maxAttempts?: number;
  failureHandling: string;
  handler: (ctx: AgentContext, input: z.infer<I>) => Promise<z.infer<O>>;
}

export type AnyAgentDefinition = AgentDefinition<ZodType, ZodType>;

@Injectable()
export class AgentRegistry {
  private readonly defs = new Map<string, AnyAgentDefinition>();

  register<I extends ZodType, O extends ZodType>(def: AgentDefinition<I, O>) {
    const key = `${def.name}:${def.task}`;
    if (this.defs.has(key)) throw new Error(`Agent task already registered: ${key}`);
    this.defs.set(key, def as unknown as AnyAgentDefinition);
  }

  get(agent: AgentName, task: string): AnyAgentDefinition {
    const def = this.defs.get(`${agent}:${task}`);
    if (!def) throw new AgentFatalError(`Unknown agent task ${agent}:${task}`);
    return def;
  }

  list() {
    return [...this.defs.values()].map((d) => ({
      agent: d.name,
      label: AGENT_LABELS[d.name],
      task: d.task,
      description: d.description,
      scopes: d.scopes,
      optionalScopes: d.optionalScopes ?? [],
      background: Boolean(d.background),
      maxAttempts: d.maxAttempts ?? 3,
      failureHandling: d.failureHandling,
      inputSchema: z.toJSONSchema(d.input, { unrepresentable: 'any' }),
      outputSchema: z.toJSONSchema(d.output, { unrepresentable: 'any' }),
    }));
  }
}
