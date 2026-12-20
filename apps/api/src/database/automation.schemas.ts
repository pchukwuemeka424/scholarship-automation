import { Schema } from 'mongoose';
import { baseOptions } from './schema-helpers';

export const AgentTaskSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', index: true },
    agent: { type: String, required: true },
    idempotencyKey: { type: String, required: true },
    status: {
      type: String,
      enum: ['queued', 'running', 'succeeded', 'failed', 'awaiting_approval', 'cancelled', 'skipped'],
      default: 'queued',
    },
    payload: { type: Schema.Types.Mixed },
    result: { type: Schema.Types.Mixed },
    attempts: { type: Number, default: 0 },
    maxAttempts: { type: Number, default: 3 },
    error: String,
    workflowExecutionId: { type: Schema.Types.ObjectId, ref: 'WorkflowExecution' },
    trigger: { type: String, enum: ['user', 'schedule', 'workflow', 'system'], default: 'user' },
    startedAt: Date,
    finishedAt: Date,
  },
  baseOptions('agent_tasks'),
);
AgentTaskSchema.index({ idempotencyKey: 1 }, { unique: true });
AgentTaskSchema.index({ userId: 1, createdAt: -1 });
AgentTaskSchema.index({ status: 1, createdAt: 1 });

export const AgentRunSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', index: true },
    taskId: { type: Schema.Types.ObjectId, ref: 'AgentTask' },
    agent: { type: String, required: true },
    task: { type: String, required: true },
    opportunityId: { type: Schema.Types.ObjectId, ref: 'FundingOpportunity' },
    applicationId: { type: Schema.Types.ObjectId, ref: 'Application' },
    status: { type: String, enum: ['running', 'succeeded', 'failed', 'retrying', 'awaiting_approval', 'skipped'], required: true },
    result: String,
    scopesUsed: [String],
    approvalRequired: { type: Boolean, default: false },
    attempt: { type: Number, default: 1 },
    error: String,
    durationMs: Number,
  },
  baseOptions('agent_runs'),
);
AgentRunSchema.index({ userId: 1, createdAt: -1 });

export const WorkflowExecutionSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', index: true },
    workflow: { type: String, required: true },
    status: { type: String, enum: ['running', 'waiting_approval', 'completed', 'failed', 'cancelled'], default: 'running' },
    currentStep: String,
    steps: [{ _id: false, name: String, status: String, startedAt: Date, finishedAt: Date, error: String, taskId: String }],
    context: { type: Schema.Types.Mixed },
    idempotencyKey: String,
  },
  baseOptions('workflow_executions'),
);
WorkflowExecutionSchema.index({ idempotencyKey: 1 }, { unique: true, sparse: true });

export const ScheduledJobSchema = new Schema(
  {
    name: { type: String, required: true },
    cadence: { type: String, enum: ['autopilot', 'daily', 'weekly', 'monthly'], required: true },
    cron: String,
    enabled: { type: Boolean, default: true },
    lastRunAt: Date,
    lastStatus: String,
    lastError: String,
    lastDurationMs: Number,
    lastResult: String,
    runCount: { type: Number, default: 0 },
  },
  baseOptions('scheduled_jobs'),
);
ScheduledJobSchema.index({ name: 1 }, { unique: true });

export const NotificationSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    type: {
      type: String,
      enum: ['new_match', 'deadline', 'approval_required', 'application_update', 'opportunity_change', 'cv_processed', 'renewal', 'followup', 'system'],
      required: true,
    },
    title: { type: String, required: true, maxlength: 300 },
    body: { type: String, maxlength: 4000 },
    link: String,
    dedupeKey: { type: String, required: true },
    readAt: Date,
    emailedAt: Date,
    emailError: String,
  },
  baseOptions('notifications'),
);
NotificationSchema.index({ userId: 1, dedupeKey: 1 }, { unique: true });
NotificationSchema.index({ userId: 1, readAt: 1, createdAt: -1 });
