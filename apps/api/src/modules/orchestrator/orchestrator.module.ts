import { Controller, Get, Global, HttpCode, MessageEvent, Module, Param, Post, Query, Sse } from '@nestjs/common';
import { Observable } from 'rxjs';
import { z } from 'zod';
import { Db } from '../../database/database.service';
import { AuthUser, Ctx, CurrentUser, ObjectIdPipe, oid, paginate, paginationSchema, RequestContext, ZodPipe } from '../../common/http';
import { AuditService } from '../audit/audit.service';
import { ActivityBus } from './activity-bus';
import { AGENT_LABELS, AgentName, AgentRegistry } from './agent-registry';
import { OrchestratorService } from './orchestrator.service';

const ActivityQuery = paginationSchema.extend({
  agent: z.string().optional(),
  status: z.enum(['running', 'succeeded', 'failed', 'retrying', 'awaiting_approval', 'skipped']).optional(),
});

@Controller()
export class AgentsController {
  constructor(
    private readonly db: Db,
    private readonly registry: AgentRegistry,
    private readonly orchestrator: OrchestratorService,
    private readonly bus: ActivityBus,
    private readonly audit: AuditService,
  ) {}

  @Get('agents')
  agents() {
    return this.registry.list();
  }

  @Get('agents/activity')
  async activity(@CurrentUser() user: AuthUser, @Query(new ZodPipe(ActivityQuery)) q: z.infer<typeof ActivityQuery>) {
    const filter: Record<string, unknown> = { userId: oid(user.id) };
    if (q.agent) filter.agent = q.agent;
    if (q.status) filter.status = q.status;
    const { skip, limit } = paginate(q.page, q.pageSize);
    const [items, total] = await Promise.all([
      this.db.agentRuns.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).populate('opportunityId', 'title').lean(),
      this.db.agentRuns.countDocuments(filter),
    ]);
    return {
      items: items.map((r) => ({ ...r, label: AGENT_LABELS[r.agent as AgentName] ?? r.agent })),
      total,
      page: q.page,
      pageSize: q.pageSize,
    };
  }

  @Sse('agents/activity/stream')
  stream(@CurrentUser() user: AuthUser): Observable<MessageEvent> {
    return new Observable<MessageEvent>((subscriber) => {
      const unsubscribe = this.bus.subscribe((e) => {
        if (e.userId === user.id) subscriber.next({ type: e.type, data: e.payload });
      });
      subscriber.next({ type: 'ready', data: { t: Date.now() } });
      const heartbeat = setInterval(() => subscriber.next({ type: 'heartbeat', data: { t: Date.now() } }), 25_000);
      return () => {
        clearInterval(heartbeat);
        unsubscribe();
      };
    });
  }

  @Get('agents/tasks')
  async tasks(@CurrentUser() user: AuthUser, @Query(new ZodPipe(paginationSchema)) q: z.infer<typeof paginationSchema>) {
    const { skip, limit } = paginate(q.page, q.pageSize);
    const filter = { userId: oid(user.id) };
    const [items, total] = await Promise.all([
      this.db.agentTasks.find(filter, { result: 0 }).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      this.db.agentTasks.countDocuments(filter),
    ]);
    return { items, total, page: q.page, pageSize: q.pageSize };
  }

  @Post('agents/tasks/:id/retry')
  @HttpCode(200)
  async retry(@CurrentUser() user: AuthUser, @Param('id', ObjectIdPipe) id: string, @Ctx() ctx: RequestContext) {
    const task = await this.db.agentTasks.findOne({ _id: oid(id), userId: oid(user.id), status: 'failed' });
    if (!task) return { retried: false, reason: 'Task not found or not in a failed state' };
    const payload = task.payload as { task: string; input: unknown };
    await this.audit.log({ userId: user.id, actor: 'user', action: 'agent.retry', resourceId: id, ctx });
    return this.orchestrator.dispatch({ agent: task.agent as AgentName, task: payload.task, userId: user.id, input: payload.input, idempotencyKey: task.idempotencyKey });
  }

  @Get('automation/status')
  async status(@CurrentUser() user: AuthUser) {
    const [u, perms, running, queued, awaiting, failed24h, jobs] = await Promise.all([
      this.db.users.findById(user.id, { automationPaused: 1 }).lean(),
      this.db.aiPermissions.findOne({ userId: oid(user.id) }, { automation: 1 }).lean(),
      this.db.agentTasks.countDocuments({ userId: oid(user.id), status: 'running' }),
      this.db.agentTasks.countDocuments({ userId: oid(user.id), status: 'queued' }),
      this.db.agentTasks.countDocuments({ userId: oid(user.id), status: 'awaiting_approval' }),
      this.db.agentRuns.countDocuments({ userId: oid(user.id), status: 'failed', createdAt: { $gte: new Date(Date.now() - 86_400_000) } }),
      this.db.scheduledJobs.find({}, { name: 1, cadence: 1, lastRunAt: 1, lastStatus: 1, enabled: 1 }).lean(),
    ]);
    return {
      paused: Boolean(u?.automationPaused),
      automation: perms?.automation,
      tasks: { running, queued, awaitingApproval: awaiting, failedLast24h: failed24h },
      schedules: jobs,
    };
  }

  @Post('automation/pause')
  @HttpCode(200)
  async pause(@CurrentUser() user: AuthUser, @Ctx() ctx: RequestContext) {
    await this.db.users.updateOne({ _id: oid(user.id) }, { $set: { automationPaused: true } });
    await this.audit.log({ userId: user.id, actor: 'user', action: 'automation.paused', ctx });
    return { paused: true };
  }

  @Post('automation/resume')
  @HttpCode(200)
  async resume(@CurrentUser() user: AuthUser, @Ctx() ctx: RequestContext) {
    await this.db.users.updateOne({ _id: oid(user.id) }, { $set: { automationPaused: false } });
    await this.audit.log({ userId: user.id, actor: 'user', action: 'automation.resumed', ctx });
    return { paused: false };
  }

  @Post('automation/run-all')
  @HttpCode(200)
  async runAll(@CurrentUser() user: AuthUser, @Ctx() ctx: RequestContext) {
    await this.db.users.updateOne({ _id: oid(user.id) }, { $set: { automationPaused: false } });
    const res = await this.orchestrator.dispatch({
      agent: 'autopilot_prep',
      task: 'full_cycle',
      userId: user.id,
      input: { mode: 'manual' },
      trigger: 'system',
      idempotencyKey: `run-all:${user.id}:${Math.floor(Date.now() / 60_000)}`,
    });
    const skipped = res.status === 'skipped' ? [{ agent: 'autopilot_prep', reason: res.error ?? 'Missing permission' }] : [];
    const queued = skipped.length ? [] : ['eligibility_intelligence', 'cv_gap_analysis', 'research_matching', 'competitiveness_coach', 'autopilot_prep', 'funding_strategy'];
    await this.audit.log({ userId: user.id, actor: 'user', action: 'automation.run_all', metadata: { taskId: res.taskId, queued, skipped }, ctx });
    return {
      summary: skipped.length
        ? `Automation could not start: ${skipped[0].reason}.`
        : res.deduplicated
          ? 'A full automation cycle is already running.'
          : 'Full automation cycle started: eligibility, gap analysis, research matching, win probability, application preparation and strategy run in order in the background.',
      taskId: res.taskId,
      queued,
      skipped,
    };
  }
}

@Global()
@Module({
  controllers: [AgentsController],
  providers: [AgentRegistry, OrchestratorService, ActivityBus],
  exports: [AgentRegistry, OrchestratorService, ActivityBus],
})
export class OrchestratorModule {}
