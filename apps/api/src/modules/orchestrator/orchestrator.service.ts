import { BadRequestException, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Queue } from 'bullmq';
import { createHash } from 'node:crypto';
import { env } from '../../config/env';
import { Db } from '../../database/database.service';
import { oid } from '../../common/http';
import { AuditService } from '../audit/audit.service';
import { PermissionDeniedError, PermissionGateway } from '../privacy/permission-gateway.service';
import { ActivityBus } from './activity-bus';
import { AgentApprovalRequired, AgentContext, AgentFatalError, AgentName, AgentRegistry, AGENT_LABELS } from './agent-registry';

export const AGENT_QUEUE = 'scholarpilot-agents';
const STALE_RUNNING_MS = 30 * 60_000;
const ORPHAN_QUEUED_MS = 10 * 60_000;

export interface DispatchRequest {
  agent: AgentName;
  task: string;
  userId: string | null;
  input: unknown;
  idempotencyKey?: string;
  trigger?: 'user' | 'schedule' | 'workflow' | 'system';
  workflowExecutionId?: string;
}

export interface TaskOutcome<T = unknown> {
  taskId: string;
  status: string;
  result?: T;
  error?: string;
  deduplicated: boolean;
}

function stableHash(value: unknown): string {
  const sorted = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).sort().map(([k, x]) => [k, sorted(x)])) : v;
  return createHash('sha256').update(JSON.stringify(sorted(value))).digest('hex').slice(0, 32);
}

@Injectable()
export class OrchestratorService implements OnModuleDestroy {
  private readonly logger = new Logger('Orchestrator');
  private queue?: Queue;
  private readonly inflight = new Set<Promise<void>>();

  /** Waits for in-process tasks (QUEUE_ENABLED=false) to finish, including tasks they spawn. */
  async drain() {
    while (this.inflight.size) await Promise.allSettled([...this.inflight]);
  }

  constructor(
    private readonly db: Db,
    private readonly registry: AgentRegistry,
    private readonly gateway: PermissionGateway,
    private readonly bus: ActivityBus,
    private readonly audit: AuditService,
  ) {}

  private agentQueue(): Queue | undefined {
    if (!env().QUEUE_ENABLED) return undefined;
    this.queue ??= new Queue(AGENT_QUEUE, { connection: { url: env().REDIS_URL } });
    return this.queue;
  }

  private idempotencyKey(req: DispatchRequest) {
    return req.idempotencyKey ?? `${req.agent}:${req.task}:${req.userId ?? 'system'}:${stableHash(req.input)}`;
  }

  /** Create (or reuse) a task record. Active or succeeded tasks with the same key are not duplicated. */
  private async createTask(req: DispatchRequest) {
    const def = this.registry.get(req.agent, req.task);
    const parsed = def.input.safeParse(req.input);
    if (!parsed.success) {
      throw new BadRequestException({ message: `Invalid input for ${req.agent}:${req.task}`, issues: parsed.error.issues });
    }
    if (!def.system && !req.userId) throw new AgentFatalError(`${req.agent} requires a user context`);
    const key = this.idempotencyKey(req);
    const existing = await this.db.agentTasks.findOne({ idempotencyKey: key });
    if (existing && ['queued', 'running', 'succeeded', 'awaiting_approval'].includes(existing.status)) {
      return { task: existing, deduplicated: true };
    }
    if (existing) {
      existing.set({ status: 'queued', attempts: 0, error: undefined, payload: { task: req.task, input: parsed.data }, trigger: req.trigger ?? 'user' });
      await existing.save();
      return { task: existing, deduplicated: false };
    }
    try {
      const task = await this.db.agentTasks.create({
        userId: req.userId ? oid(req.userId) : undefined,
        agent: req.agent,
        idempotencyKey: key,
        payload: { task: req.task, input: parsed.data },
        maxAttempts: def.maxAttempts ?? 3,
        trigger: req.trigger ?? 'user',
        workflowExecutionId: req.workflowExecutionId ? oid(req.workflowExecutionId) : undefined,
      });
      return { task, deduplicated: false };
    } catch (e) {
      if ((e as { code?: number }).code === 11000) {
        const task = await this.db.agentTasks.findOne({ idempotencyKey: key });
        return { task: task!, deduplicated: true };
      }
      throw e;
    }
  }

  /** Queue a task for background execution (falls back to in-process when queues are disabled). */
  async dispatch(req: DispatchRequest): Promise<TaskOutcome> {
    if (req.trigger === 'system' && req.userId) {
      const def = this.registry.get(req.agent, req.task);
      if (def.scopes.length) {
        const granted = await this.gateway.grantedScopes(req.userId);
        const missing = def.scopes.filter((s) => !granted.includes(s));
        if (missing.length) return { taskId: '', status: 'skipped', error: `Missing permission: ${missing.join(', ')}`, deduplicated: false };
      }
    }
    const { task, deduplicated } = await this.createTask(req);
    const taskId = String(task._id);
    if (!deduplicated) {
      const queue = this.agentQueue();
      if (queue) {
        await queue.add(
          `${req.agent}:${req.task}`,
          { taskId },
          {
            jobId: `${taskId}-${Date.now()}`,
            attempts: task.maxAttempts ?? 3,
            backoff: { type: 'exponential', delay: 15_000 },
            removeOnComplete: 1000,
            removeOnFail: 5000,
          },
        );
      } else {
        const p: Promise<void> = new Promise<void>((resolve) => setImmediate(resolve))
          .then(() => this.execute(taskId))
          .then(() => undefined, (e) => this.logger.error(`Inline task ${taskId} failed: ${e.message}`))
          .finally(() => this.inflight.delete(p));
        this.inflight.add(p);
      }
    }
    return { taskId, status: task.status, deduplicated };
  }

  /** Re-enqueue tasks whose queue job was lost (enqueue failure, Redis flush) or whose worker died mid-run. */
  async requeueStale() {
    const queue = this.agentQueue();
    if (!queue) return 0;
    const stale = await this.db.agentTasks.find({
      $or: [
        { status: 'queued', updatedAt: { $lt: new Date(Date.now() - ORPHAN_QUEUED_MS) } },
        { status: 'running', startedAt: { $lt: new Date(Date.now() - STALE_RUNNING_MS) } },
      ],
    }, { _id: 1, agent: 1, payload: 1, attempts: 1, maxAttempts: 1 }).limit(200).lean();
    for (const t of stale) {
      await queue.add(`${t.agent}:${(t.payload as { task: string }).task}`, { taskId: String(t._id) }, { jobId: `${t._id}-recover-${t.attempts ?? 0}`, attempts: Math.max(1, (t.maxAttempts ?? 3) - (t.attempts ?? 0)), backoff: { type: 'exponential', delay: 15_000 }, removeOnComplete: 1000, removeOnFail: 5000 });
      await this.db.agentTasks.updateOne({ _id: t._id }, { $currentDate: { updatedAt: true } });
    }
    if (stale.length) this.logger.warn(`Re-enqueued ${stale.length} orphaned/stalled task(s)`);
    return stale.length;
  }

  /** Execute immediately in the request lifecycle while still recording the task and run. */
  async run<T = unknown>(req: DispatchRequest): Promise<T> {
    const { task, deduplicated } = await this.createTask({ ...req, idempotencyKey: req.idempotencyKey ?? `${this.idempotencyKey(req)}:${Date.now()}` });
    if (deduplicated && task.status === 'succeeded') return task.result as T;
    const outcome = await this.execute(String(task._id), { throwOnError: true });
    return outcome.result as T;
  }

  /**
   * Core execution: permission enforcement, automation pause, run recording, output validation,
   * retry classification and activity publishing.
   */
  async execute(taskId: string, opts: { throwOnError?: boolean; attemptsMade?: number } = {}): Promise<TaskOutcome> {
    const task = await this.db.agentTasks.findById(taskId);
    if (!task) throw new AgentFatalError(`Task ${taskId} not found`);
    if (['succeeded', 'cancelled', 'skipped'].includes(task.status)) {
      return { taskId, status: task.status, result: task.result, deduplicated: true };
    }
    const payload = task.payload as { task: string; input: unknown };
    const def = this.registry.get(task.agent as AgentName, payload.task);
    const userId = task.userId ? String(task.userId) : null;

    if (userId && def.background && task.trigger !== 'user') {
      const user = await this.db.users.findById(userId, { automationPaused: 1 }).lean();
      if (!user || user.automationPaused) {
        task.set({ status: 'skipped', error: 'Automation paused by user', finishedAt: new Date() });
        await task.save();
        await this.recordRun(task, def.task, 'skipped', { result: 'Skipped: automation paused' });
        return { taskId, status: 'skipped', deduplicated: false };
      }
    }

    const claimed = await this.db.agentTasks.findOneAndUpdate(
      { _id: task._id, $or: [{ status: 'queued' }, { status: 'running', startedAt: { $lt: new Date(Date.now() - STALE_RUNNING_MS) } }] },
      { $set: { status: 'running', startedAt: new Date() }, $inc: { attempts: 1 } },
      { returnDocument: 'after' },
    );
    if (!claimed) return { taskId, status: task.status, deduplicated: true };
    task.set({ status: 'running', attempts: claimed.attempts, startedAt: claimed.startedAt });
    const started = Date.now();
    const run = await this.db.agentRuns.create({
      userId: task.userId,
      taskId: task._id,
      agent: def.name,
      task: def.task,
      status: 'running',
      attempt: task.attempts,
      scopesUsed: def.scopes,
    });
    await this.publish(userId, run);

    const ctx: AgentContext = {
      userId,
      taskId,
      agent: def.name,
      attempt: task.attempts,
      finalAttempt: Boolean(opts.throwOnError) || task.attempts >= (task.maxAttempts ?? 3),
      profile: async () => {
        if (!userId) throw new AgentFatalError('No user context for profile access');
        return this.gateway.getProfile(userId, def.name, def.scopes, def.optionalScopes ?? []);
      },
      progress: async (message, extra) => {
        run.set({ result: message.slice(0, 500), ...(extra?.opportunityId ? { opportunityId: oid(extra.opportunityId) } : {}), ...(extra?.applicationId ? { applicationId: oid(extra.applicationId) } : {}) });
        await run.save();
        await this.publish(userId, run);
      },
    };

    try {
      if (userId && def.scopes.length) await this.gateway.assert(userId, def.name, def.scopes);
      const raw = await def.handler(ctx, def.input.parse(payload.input));
      const result = def.output.parse(raw);
      task.set({ status: 'succeeded', result, finishedAt: new Date(), error: undefined });
      await task.save();
      run.set({ status: 'succeeded', durationMs: Date.now() - started, result: summarise(result) ?? run.result ?? 'Completed' });
      await run.save();
      await this.publish(userId, run);
      return { taskId, status: 'succeeded', result, deduplicated: false };
    } catch (err) {
      const e = err as Error;
      if (e instanceof AgentApprovalRequired) {
        task.set({ status: 'awaiting_approval', result: e.result, finishedAt: new Date() });
        await task.save();
        run.set({ status: 'awaiting_approval', approvalRequired: true, result: e.message, durationMs: Date.now() - started });
        await run.save();
        await this.publish(userId, run);
        return { taskId, status: 'awaiting_approval', result: e.result, deduplicated: false };
      }
      const fatal = e instanceof AgentFatalError || e instanceof PermissionDeniedError || e instanceof BadRequestException || (e as { status?: number }).status === 503;
      const willRetry = !fatal && !opts.throwOnError && task.attempts < (task.maxAttempts ?? 3);
      task.set({ status: willRetry ? 'queued' : 'failed', error: e.message?.slice(0, 2000), finishedAt: new Date() });
      await task.save();
      run.set({ status: willRetry ? 'retrying' : 'failed', error: e.message?.slice(0, 2000), durationMs: Date.now() - started });
      await run.save();
      await this.publish(userId, run);
      await this.audit.log({ userId, actor: `agent:${def.name}`, action: `agent.${def.task}.failed`, outcome: 'failure', resourceId: taskId, metadata: { error: e.message, willRetry } });
      if (opts.throwOnError) throw e;
      if (willRetry) throw e; // let BullMQ apply backoff
      return { taskId, status: 'failed', error: e.message, deduplicated: false };
    }
  }

  private async recordRun(task: { _id: unknown; userId?: unknown; agent: string; attempts?: number }, taskName: string, status: string, extra: Record<string, unknown>) {
    const run = await this.db.agentRuns.create({ userId: task.userId, taskId: task._id, agent: task.agent, task: taskName, status, attempt: task.attempts ?? 0, ...extra });
    await this.publish(task.userId ? String(task.userId) : null, run);
  }

  private async publish(userId: string | null, run: { toJSON(): Record<string, unknown> }) {
    const json = run.toJSON();
    await this.bus.publish({ userId, type: 'agent_run', payload: { ...json, label: AGENT_LABELS[json.agent as AgentName] } });
  }

  async onModuleDestroy() {
    await this.drain();
    await this.queue?.close();
  }
}

function summarise(result: unknown): string | undefined {
  if (result && typeof result === 'object' && 'summary' in result && typeof (result as { summary: unknown }).summary === 'string') {
    return (result as { summary: string }).summary.slice(0, 500);
  }
  return undefined;
}
