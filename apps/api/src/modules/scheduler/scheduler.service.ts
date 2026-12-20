import { Controller, Get, HttpCode, Injectable, Logger, Module, OnModuleInit, Param, Post } from '@nestjs/common';
import { z } from 'zod';
import { env } from '../../config/env';
import { Db } from '../../database/database.service';
import { Roles } from '../../common/http';
import { AiService } from '../ai/ai.service';
import { CvService } from '../cv/cv.service';
import { CONNECTORS } from '../funding/connectors';
import { FundingModule } from '../funding/funding.module';
import { OpportunityService } from '../funding/opportunity.service';
import { NotificationsService } from '../notifications/notifications.module';
import { OrchestratorService } from '../orchestrator/orchestrator.service';
import { ProfileModule } from '../profile/profile.module';

export type Cadence = 'autopilot' | 'daily' | 'weekly' | 'monthly';

interface JobDef {
  name: string;
  cadence: Cadence;
  description: string;
  run: () => Promise<string>;
}

const dayKey = () => new Date().toISOString().slice(0, 10);
const slotKey = () => {
  const d = new Date();
  return `${dayKey()}T${String(Math.floor(d.getUTCHours() / 6) * 6).padStart(2, '0')}`;
};

@Injectable()
export class SchedulerService implements OnModuleInit {
  private readonly logger = new Logger('Scheduler');
  private jobs: JobDef[] = [];

  constructor(
    private readonly db: Db,
    private readonly orchestrator: OrchestratorService,
    private readonly opportunities: OpportunityService,
    private readonly cv: CvService,
    private readonly notifications: NotificationsService,
    private readonly ai: AiService,
  ) {}

  async onModuleInit() {
    this.jobs = this.define();
    for (const j of this.jobs) {
      await this.db.scheduledJobs.updateOne({ name: j.name }, { $set: { cadence: j.cadence }, $setOnInsert: { name: j.name, enabled: true } }, { upsert: true }).catch(() => undefined);
    }
    await this.db.scheduledJobs.deleteMany({ name: { $nin: this.jobs.map((j) => j.name) } }).catch(() => undefined);
  }

  /** Users whose consent allows background work of the given kind, with the scopes it needs. */
  private async eligibleUsers(opts: { flag?: 'backgroundDiscovery' | 'autoEligibility'; scopes?: string[]; confirmedProfile?: boolean }) {
    const active = await this.db.users.find({ status: 'active', automationPaused: { $ne: true } }, { _id: 1 }).lean();
    if (!active.length) return [];
    const filter: Record<string, unknown> = { userId: { $in: active.map((u) => u._id) }, revokedAt: null };
    if (opts.flag) filter[`automation.${opts.flag}`] = true;
    for (const s of opts.scopes ?? []) filter[`scopes.${s}`] = true;
    let ids = (await this.db.aiPermissions.find(filter, { userId: 1 }).lean()).map((p) => p.userId);
    // A newer CV awaiting review must not stall automation: agents only ever read confirmed records.
    if (opts.confirmedProfile) ids = (await this.db.academicProfiles.find({ userId: { $in: ids }, $or: [{ status: 'confirmed' }, { confirmedAt: { $ne: null } }] }, { userId: 1 }).lean()).map((p) => p.userId);
    return ids.map(String);
  }

  private async fanOut(users: string[], agent: Parameters<OrchestratorService['dispatch']>[0]['agent'], task: string, key: string, opts: { input?: Record<string, unknown>; window?: 'day' | 'slot' } = {}) {
    let queued = 0;
    const window = opts.window === 'slot' ? slotKey() : dayKey();
    for (const userId of users) {
      const r = await this.orchestrator.dispatch({ agent, task, userId, input: opts.input ?? {}, trigger: 'schedule', idempotencyKey: `${key}:${userId}:${window}` });
      if (!r.deduplicated) queued++;
    }
    return `${queued} task(s) queued for ${users.length} user(s)`;
  }

  /** Soonest deadlines first, so AI spend goes where it changes outcomes. */
  private async queueEnrichment(limit: number, window: string) {
    if (!this.ai.isConfigured()) return 'Skipped: no AI provider configured (OPENROUTER_API_KEY or OPENAI_API_KEY)';
    if (limit <= 0) return 'Skipped: batch size is 0';
    const pending = await this.db.opportunities
      .find({ duplicateOf: null, 'enrichment.status': { $in: ['none', 'failed', null] }, status: { $in: ['open', 'forecasted', 'unknown'] } }, { _id: 1 })
      .sort({ deadline: 1 })
      .limit(limit)
      .lean();
    let queued = 0;
    for (const o of pending) {
      const r = await this.orchestrator.dispatch({ agent: 'funding_discovery', task: 'enrich_opportunity', userId: null, input: { opportunityId: String(o._id) }, trigger: 'schedule', idempotencyKey: `enrich:${o._id}:${window}` });
      if (!r.deduplicated) queued++;
    }
    return `${queued} enrichment(s) queued`;
  }

  private define(): JobDef[] {
    return [
      {
        name: 'autopilot.enrichment', cadence: 'autopilot', description: 'AI-extract eligibility rules for a small batch of new opportunities so eligibility gets sharper every cycle',
        run: async () => this.queueEnrichment(env().AUTOPILOT_ENRICH_PER_RUN, slotKey()),
      },
      {
        name: 'autopilot.user_cycle', cadence: 'autopilot', description: 'Per user, in order: eligibility, win-probability scoring, application preparation (awaiting approval) and strategy',
        run: async () => this.fanOut(await this.eligibleUsers({ flag: 'backgroundDiscovery', scopes: ['academic_qualifications'], confirmedProfile: true }), 'autopilot_prep', 'full_cycle', 'autopilot:cycle', { input: { mode: 'scheduled' }, window: 'slot' }),
      },
      {
        name: 'autopilot.deadlines', cadence: 'autopilot', description: 'Check upcoming deadlines and closed-opportunity alerts',
        run: async () => (await this.orchestrator.run<{ summary: string }>({ agent: 'deadline_monitoring', task: 'scan', userId: null, input: {}, trigger: 'schedule' })).summary,
      },
      {
        name: 'discovery.connectors', cadence: 'daily', description: 'Collect new opportunities from every configured source',
        run: async () => {
          const keys = CONNECTORS.filter((c) => c.isConfigured()).map((c) => c.key);
          for (const key of keys) await this.orchestrator.dispatch({ agent: 'funding_discovery', task: 'run_connector', userId: null, input: { source: key, limit: 100 }, trigger: 'schedule', idempotencyKey: `discovery:${key}:${dayKey()}` });
          return `${keys.length} connector run(s) queued`;
        },
      },
      {
        name: 'verification.stale', cadence: 'daily', description: 'Re-verify opportunities not checked in 7 days against official sources',
        run: async () => {
          const stale = await this.db.opportunities.find({ duplicateOf: null, status: { $in: ['open', 'forecasted', 'unknown'] }, $or: [{ lastVerifiedAt: null }, { lastVerifiedAt: { $lt: new Date(Date.now() - 7 * 86_400_000) } }] }, { _id: 1 }).sort({ lastVerifiedAt: 1 }).limit(100).lean();
          for (const o of stale) await this.orchestrator.dispatch({ agent: 'opportunity_verification', task: 'verify', userId: null, input: { opportunityId: String(o._id), trigger: 'scheduled' }, trigger: 'schedule', idempotencyKey: `verify:${o._id}:${dayKey()}` });
          return `${stale.length} verification(s) queued`;
        },
      },
      {
        name: 'enrichment.pending', cadence: 'daily', description: 'AI-extract eligibility rules and requirements for new opportunities',
        run: async () => this.queueEnrichment(40, dayKey()),
      },
      {
        name: 'eligibility.reassess', cadence: 'daily', description: 'Re-assess eligibility against newly discovered and changed opportunities',
        run: async () => this.fanOut(await this.eligibleUsers({ flag: 'autoEligibility', scopes: ['academic_qualifications'], confirmedProfile: true }), 'eligibility_intelligence', 'assess_all', 'eligibility:daily'),
      },
      {
        name: 'deadlines.scan', cadence: 'daily', description: 'Deadline reminders, deadline changes and closed-opportunity alerts',
        run: async () => (await this.orchestrator.run<{ summary: string }>({ agent: 'deadline_monitoring', task: 'scan', userId: null, input: {}, trigger: 'schedule' })).summary,
      },
      {
        name: 'tracking.scan', cadence: 'daily', description: 'Follow-ups for silent funders and outcome reminders',
        run: async () => (await this.orchestrator.run<{ summary: string }>({ agent: 'application_tracking', task: 'scan', userId: null, input: {}, trigger: 'schedule' })).summary,
      },
      {
        name: 'awards.obligations', cadence: 'daily', description: 'Acceptance deadlines, renewals and reporting obligations',
        run: async () => (await this.orchestrator.run<{ summary: string }>({ agent: 'funding_award', task: 'scan_obligations', userId: null, input: {}, trigger: 'schedule' })).summary,
      },
      {
        name: 'cv.retention', cadence: 'daily', description: 'Delete original CV files past the user’s retention period',
        run: async () => JSON.stringify(await this.cv.enforceRetention()),
      },
      {
        name: 'notifications.digest_daily', cadence: 'daily', description: 'Daily email digest for users who chose it',
        run: async () => JSON.stringify(await this.notifications.sendDigests('daily')),
      },
      {
        name: 'research.refresh', cadence: 'weekly', description: 'Refresh supervisor, research group and funded project matches',
        run: async () => this.fanOut(await this.eligibleUsers({ flag: 'backgroundDiscovery', scopes: ['research_interests'] }), 'research_matching', 'refresh', 'research:weekly'),
      },
      {
        name: 'publications.verify', cadence: 'weekly', description: 'Verify publication DOIs and refresh citation counts via Crossref',
        run: async () => this.fanOut(await this.eligibleUsers({ flag: 'backgroundDiscovery', scopes: ['research_publications'] }), 'research_matching', 'verify_publications', 'publications:weekly'),
      },
      {
        name: 'organisations.verify', cadence: 'weekly', description: 'Verify funding organisations against the Crossref Funder Registry',
        run: async () => JSON.stringify(await this.opportunities.verifyOrganisations(100)),
      },
      {
        name: 'strategy.rebuild', cadence: 'weekly', description: 'Rebuild funding strategies for users with shortlisted opportunities',
        run: async () => {
          const withShortlist = (await this.db.matches.distinct('userId', { status: 'shortlisted' })).map(String);
          const allowed = new Set(await this.eligibleUsers({ flag: 'backgroundDiscovery' }));
          return this.fanOut(withShortlist.filter((u) => allowed.has(u)), 'funding_strategy', 'build', 'strategy:weekly');
        },
      },
      {
        name: 'notifications.digest_weekly', cadence: 'weekly', description: 'Weekly email digest for users who chose it',
        run: async () => JSON.stringify(await this.notifications.sendDigests('weekly')),
      },
      {
        name: 'gaps.refresh', cadence: 'monthly', description: 'Refresh CV gap analysis for confirmed profiles',
        run: async () => this.fanOut(await this.eligibleUsers({ flag: 'backgroundDiscovery', scopes: ['academic_qualifications'], confirmedProfile: true }), 'cv_gap_analysis', 'analyse', 'gaps:monthly'),
      },
      {
        name: 'maintenance.cleanup', cadence: 'monthly', description: 'Remove old read notifications and finished task records (audit logs are retained)',
        run: async () => {
          const cutoff = new Date(Date.now() - 180 * 86_400_000);
          const n = await this.db.notifications.deleteMany({ readAt: { $lt: cutoff } });
          const t = await this.db.agentTasks.deleteMany({ status: { $in: ['succeeded', 'skipped', 'cancelled'] }, finishedAt: { $lt: cutoff } });
          return `${n.deletedCount} notification(s), ${t.deletedCount} task record(s) removed`;
        },
      },
      {
        name: 'sources.health_report', cadence: 'monthly', description: 'Alert administrators about broken or degraded funding sources',
        run: async () => {
          const bad = await this.db.fundingSources.find({ health: { $in: ['broken', 'degraded'] } }, { key: 1, health: 1, lastError: 1 }).lean();
          if (!bad.length) return 'All sources healthy';
          const admins = await this.db.users.find({ roles: 'admin', status: 'active' }, { _id: 1 }).lean();
          for (const a of admins) await this.notifications.notify(String(a._id), { type: 'system', title: `${bad.length} funding source(s) need attention`, body: bad.map((b) => `${b.key}: ${b.health}`).join('; '), link: '/activity', dedupeKey: `sources-health:${new Date().toISOString().slice(0, 7)}` });
          return `${bad.length} unhealthy source(s) reported to ${admins.length} admin(s)`;
        },
      },
    ];
  }

  list() {
    return this.jobs.map(({ name, cadence, description }) => ({ name, cadence, description }));
  }

  async runJob(name: string) {
    const job = this.jobs.find((j) => j.name === name);
    if (!job) throw new Error(`Unknown job ${name}`);
    const rec = await this.db.scheduledJobs.findOne({ name }).lean();
    if (rec && rec.enabled === false) return { name, status: 'disabled' };
    const started = Date.now();
    try {
      const result = await job.run();
      await this.db.scheduledJobs.updateOne({ name }, { $set: { lastRunAt: new Date(), lastStatus: 'succeeded', lastError: null, lastDurationMs: Date.now() - started, lastResult: result.slice(0, 1000) }, $inc: { runCount: 1 } });
      return { name, status: 'succeeded', result };
    } catch (e) {
      const msg = (e as Error).message;
      this.logger.error(`Job ${name} failed: ${msg}`);
      await this.db.scheduledJobs.updateOne({ name }, { $set: { lastRunAt: new Date(), lastStatus: 'failed', lastError: msg.slice(0, 1000), lastDurationMs: Date.now() - started }, $inc: { runCount: 1 } });
      return { name, status: 'failed', error: msg };
    }
  }

  /** Runs every job of a cadence sequentially; one job failing never stops the others. */
  async runCadence(cadence: Cadence) {
    const results = [];
    for (const j of this.jobs.filter((x) => x.cadence === cadence)) results.push(await this.runJob(j.name));
    this.logger.log(`${cadence} schedule: ${results.filter((r) => r.status === 'succeeded').length}/${results.length} jobs succeeded`);
    return results;
  }
}

@Controller('admin/schedules')
@Roles('admin')
export class SchedulerController {
  constructor(
    private readonly db: Db,
    private readonly scheduler: SchedulerService,
  ) {}

  @Get()
  async list() {
    const recs = await this.db.scheduledJobs.find().lean();
    return this.scheduler.list().map((j) => ({ ...j, ...recs.find((r) => r.name === j.name) }));
  }

  @Post(':name/run')
  @HttpCode(200)
  run(@Param('name') name: string) {
    return this.scheduler.runJob(z.string().max(100).parse(name));
  }

  @Post(':name/:state')
  @HttpCode(200)
  async toggle(@Param('name') name: string, @Param('state') state: string) {
    const enabled = z.enum(['enable', 'disable']).parse(state) === 'enable';
    await this.db.scheduledJobs.updateOne({ name }, { $set: { enabled } });
    return { name, enabled };
  }
}

@Module({ imports: [ProfileModule, FundingModule], controllers: [SchedulerController], providers: [SchedulerService], exports: [SchedulerService] })
export class SchedulerModule {}

