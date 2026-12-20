import { Controller, Get, Injectable, Module, OnModuleInit } from '@nestjs/common';
import { z } from 'zod';
import { Db } from '../../database/database.service';
import { AuthUser, CurrentUser, oid } from '../../common/http';
import { NotificationsService } from '../notifications/notifications.module';
import { AgentRegistry } from '../orchestrator/agent-registry';
import { REMINDER_THRESHOLDS } from '../outcomes/outcomes.module';

const PRE_SUBMISSION = ['discovered', 'eligibility_assessed', 'shortlisted', 'preparation_in_progress', 'awaiting_approval', 'ready_for_submission'];
const AWAITING_DECISION = ['submitted', 'under_review', 'additional_information_requested', 'interview_invited', 'waitlisted'];
const NO_UPDATE_FOLLOWUP_DAYS = 42;

const daysUntil = (d: Date | string) => Math.ceil((new Date(d).getTime() - Date.now()) / 86_400_000);

@Injectable()
export class MonitoringService implements OnModuleInit {
  constructor(
    private readonly db: Db,
    private readonly registry: AgentRegistry,
    private readonly notifications: NotificationsService,
  ) {}

  onModuleInit() {
    this.registry.register({
      name: 'deadline_monitoring',
      task: 'scan',
      description: 'Tracks application and shortlisted-opportunity deadlines, syncs deadline changes from official sources and escalates incomplete applications.',
      input: z.object({}),
      output: z.object({ summary: z.string(), reminders: z.number(), changed: z.number(), closed: z.number() }),
      scopes: [],
      system: true,
      maxAttempts: 3,
      failureHandling: 'Notifications are deduplicated per item and threshold, so retries never double-notify.',
      handler: async () => this.scanDeadlines(),
    });
    this.registry.register({
      name: 'application_tracking',
      task: 'scan',
      description: 'Tracks submitted applications, schedules follow-ups when funders are silent and reminds users to record outcomes.',
      input: z.object({}),
      output: z.object({ summary: z.string(), followupsCreated: z.number(), followupsDue: z.number() }),
      scopes: [],
      system: true,
      maxAttempts: 3,
      failureHandling: 'Idempotent: one open follow-up per application at a time.',
      handler: async () => this.scanTracking(),
    });
  }

  async scanDeadlines() {
    let reminders = 0;
    let changed = 0;
    let closed = 0;
    const apps = await this.db.applications.find({ status: { $in: PRE_SUBMISSION } }).populate('opportunityId', 'title deadline status').lean();
    for (const app of apps) {
      const opp = app.opportunityId as any;
      if (!opp) continue;
      const uid = String(app.userId);
      if (opp.deadline && (!app.deadline || new Date(opp.deadline).getTime() !== new Date(app.deadline).getTime())) {
        await this.db.applications.updateOne({ _id: app._id }, { $set: { deadline: opp.deadline } });
        if (app.deadline) {
          changed++;
          await this.notifications.notify(uid, { type: 'deadline', title: `Deadline changed: ${opp.title}`, body: `Now ${new Date(opp.deadline).toISOString().slice(0, 10)} (was ${new Date(app.deadline).toISOString().slice(0, 10)}), per the official source.`, link: `/applications/${app._id}`, dedupeKey: `deadline-change:${app._id}:${new Date(opp.deadline).getTime()}` });
        }
      }
      if (['closed', 'expired', 'withdrawn'].includes(opp.status)) {
        closed++;
        await this.notifications.notify(uid, { type: 'opportunity_change', title: `Opportunity ${opp.status}: ${opp.title}`, body: 'The official source indicates this opportunity is no longer accepting applications.', link: `/applications/${app._id}`, dedupeKey: `opp-status:${app._id}:${opp.status}` });
        continue;
      }
      const deadline = opp.deadline ?? app.deadline;
      if (!deadline) continue;
      const days = daysUntil(deadline);
      if (days < 0 || days > 30) continue;
      const threshold = REMINDER_THRESHOLDS.find((t) => days <= t)!;
      const blockers = (app as any).readiness?.blockers?.length ?? null;
      const incomplete = app.status !== 'ready_for_submission';
      const res = await this.notifications.notify(uid, {
        type: 'deadline',
        title: `${days === 0 ? 'Due today' : `${days} day(s) left`}: ${opp.title}`,
        body: incomplete ? `Status: ${app.status.replace(/_/g, ' ')}${blockers ? `; ${blockers} blocker(s) outstanding` : ''}.` : 'Approved and ready: submit before the deadline.',
        link: `/applications/${app._id}`,
        dedupeKey: `deadline:${app._id}:${threshold}`,
      });
      if (res) reminders++;
    }

    const shortlisted = await this.db.matches.find({ status: 'shortlisted' }).populate('opportunityId', 'title deadline status').lean();
    for (const m of shortlisted) {
      const opp = m.opportunityId as any;
      if (!opp?.deadline || ['closed', 'expired', 'withdrawn'].includes(opp.status)) continue;
      const days = daysUntil(opp.deadline);
      if (days < 0 || days > 14) continue;
      const hasApp = await this.db.applications.exists({ userId: m.userId, opportunityId: opp._id });
      if (hasApp) continue;
      const threshold = REMINDER_THRESHOLDS.find((t) => days <= t)!;
      const res = await this.notifications.notify(String(m.userId), { type: 'deadline', title: `Shortlisted opportunity closes in ${days} day(s)`, body: `${opp.title}: start an application or dismiss it.`, link: `/opportunities/${opp._id}`, dedupeKey: `shortlist-deadline:${m._id}:${threshold}` });
      if (res) reminders++;
    }
    return { summary: `${reminders} deadline reminder(s), ${changed} deadline change(s), ${closed} closed opportunity alert(s)`, reminders, changed, closed };
  }

  async scanTracking() {
    let followupsCreated = 0;
    const apps = await this.db.applications.find({ status: { $in: AWAITING_DECISION } }, { userId: 1, status: 1, opportunityId: 1, updatedAt: 1 }).populate('opportunityId', 'title').lean();
    for (const app of apps) {
      const last = await this.db.applicationEvents.findOne({ applicationId: app._id }).sort({ createdAt: -1 }).lean();
      const idleDays = -daysUntil(last?.createdAt ?? app.updatedAt);
      if (idleDays < NO_UPDATE_FOLLOWUP_DAYS) continue;
      const open = await this.db.followups.exists({ applicationId: app._id, status: { $in: ['pending', 'drafted'] } });
      if (open) continue;
      await this.db.followups.create({ userId: app.userId, applicationId: app._id, reason: `No update for ${idleDays} days on "${(app.opportunityId as any)?.title ?? 'application'}". Ask politely about the expected decision timeline.`, dueAt: new Date() });
      followupsCreated++;
    }
    const due = await this.db.followups.find({ status: 'pending', dueAt: { $lte: new Date() } }).lean();
    for (const f of due) {
      await this.notifications.notify(String(f.userId), { type: 'followup', title: 'Follow-up suggested', body: f.reason, link: f.applicationId ? `/applications/${f.applicationId}` : '/communications', dedupeKey: `followup:${f._id}` });
    }
    return { summary: `${followupsCreated} follow-up(s) scheduled; ${due.length} due`, followupsCreated, followupsDue: due.length };
  }
}

@Controller('dashboard')
export class DashboardController {
  constructor(private readonly db: Db) {}

  @Get()
  async get(@CurrentUser() user: AuthUser) {
    const uid = oid(user.id);
    const soon = new Date(Date.now() + 60 * 86_400_000);
    const [u, profile, cvJob, matchCounts, newMatches, appCounts, upcoming, unread, activity, awards, obligations, research, sources, latestGap, followups] = await Promise.all([
      this.db.users.findById(uid, { automationPaused: 1, onboarding: 1, name: 1 }).lean(),
      this.db.academicProfiles.findOne({ userId: uid }, { completeness: 1, status: 1, profileVersion: 1 }).lean(),
      this.db.cvJobs.findOne({ userId: uid }, { status: 1, createdAt: 1, method: 1 }).sort({ createdAt: -1 }).lean(),
      this.db.matches.aggregate([{ $match: { userId: uid, status: { $ne: 'dismissed' } } }, { $group: { _id: '$eligibilityOutcome', n: { $sum: 1 } } }]),
      this.db.matches.find({ userId: uid, status: { $ne: 'dismissed' } }).sort({ eligibilityScore: -1, relevance: -1 }).limit(8).populate('opportunityId', 'title organisationName deadline country').lean(),
      this.db.applications.aggregate([{ $match: { userId: uid } }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
      this.db.applications.find({ userId: uid, status: { $in: PRE_SUBMISSION }, deadline: { $gte: new Date(), $lte: soon } }, { status: 1, deadline: 1, opportunityId: 1, readiness: 1 }).sort({ deadline: 1 }).limit(8).populate('opportunityId', 'title').lean(),
      this.db.notifications.countDocuments({ userId: uid, readAt: null }),
      this.db.agentRuns.find({ userId: uid }, { agent: 1, task: 1, status: 1, result: 1, error: 1, createdAt: 1 }).sort({ createdAt: -1 }).limit(8).lean(),
      this.db.fundingAwards.find({ userId: uid, status: { $in: ['offered', 'accepted', 'active'] } }, { title: 1, status: 1, acceptanceDeadline: 1 }).lean(),
      this.db.renewals.find({ userId: uid, status: 'upcoming', dueAt: { $lte: soon } }, { title: 1, type: 1, dueAt: 1 }).sort({ dueAt: 1 }).limit(5).lean(),
      this.db.researchMatches.aggregate([{ $match: { userId: uid, status: { $ne: 'dismissed' } } }, { $group: { _id: '$kind', n: { $sum: 1 } } }]),
      this.db.fundingSources.find({}, { key: 1, name: 1, health: 1, lastSuccessAt: 1, 'stats.opportunitiesActive': 1 }).lean(),
      this.db.gapReports.findOne({ userId: uid }, { scores: 1, createdAt: 1 }).sort({ createdAt: -1 }).lean(),
      this.db.followups.countDocuments({ userId: uid, status: 'pending', dueAt: { $lte: new Date() } }),
    ]);
    const toMap = (rows: { _id: string; n: number }[]) => Object.fromEntries(rows.filter((r) => r._id).map((r) => [r._id, r.n]));
    const bands = await this.db.matches.aggregate<{ _id: string; n: number }>([
      { $match: { userId: uid, status: { $ne: 'dismissed' }, eligibilityScore: { $ne: null } } },
      { $group: { _id: { $switch: { branches: [{ case: { $gte: ['$eligibilityScore', 75] }, then: 'high' }, { case: { $gte: ['$eligibilityScore', 50] }, then: 'medium' }], default: 'low' } }, n: { $sum: 1 } } },
    ]);
    return {
      user: { name: u?.name, automationPaused: u?.automationPaused ?? false, onboarding: u?.onboarding },
      profile: { completeness: profile?.completeness ?? null, status: profile?.status ?? 'draft', version: profile?.profileVersion ?? 0, cvStatus: cvJob?.status ?? null },
      matches: { byOutcome: toMap(matchCounts), byScore: toMap(bands), newRelevant: newMatches },
      applications: { byStatus: toMap(appCounts), upcomingDeadlines: upcoming },
      notificationsUnread: unread,
      followupsDue: followups,
      recentActivity: activity,
      awards,
      obligations,
      research: toMap(research),
      gapScores: latestGap?.scores ?? null,
      sources: sources.map((s) => ({ key: s.key, name: s.name, health: s.health, lastSuccessAt: s.lastSuccessAt, active: s.stats?.opportunitiesActive ?? 0 })),
    };
  }
}

@Controller('deadlines')
export class DeadlinesController {
  constructor(private readonly db: Db) {}

  /** Unified, date-ordered list of everything with a due date for this user. */
  @Get()
  async list(@CurrentUser() user: AuthUser) {
    const uid = oid(user.id);
    const horizon = new Date(Date.now() + 365 * 86_400_000);
    const [apps, shortlisted, obligations, followups] = await Promise.all([
      this.db.applications.find({ userId: uid, status: { $in: PRE_SUBMISSION }, deadline: { $ne: null, $lte: horizon } }, { status: 1, deadline: 1, opportunityId: 1, readiness: 1 }).populate('opportunityId', 'title organisationName').lean(),
      this.db.matches.find({ userId: uid, status: 'shortlisted' }).populate('opportunityId', 'title organisationName deadline status').lean(),
      this.db.renewals.find({ userId: uid, status: 'upcoming' }).populate('awardId', 'title').lean(),
      this.db.followups.find({ userId: uid, status: { $in: ['pending', 'drafted'] } }).lean(),
    ]);
    const appOpps = new Set(apps.map((a) => String((a.opportunityId as any)?._id ?? a.opportunityId)));
    const items = [
      ...apps.map((a) => ({ kind: 'application', id: String(a._id), title: (a.opportunityId as any)?.title ?? 'Application', subtitle: (a.opportunityId as any)?.organisationName, dueAt: a.deadline, status: a.status, blockers: (a as any).readiness?.blockers?.length ?? null, link: `/applications/${a._id}` })),
      ...shortlisted
        .filter((m) => (m.opportunityId as any)?.deadline && !appOpps.has(String((m.opportunityId as any)._id)) && !['closed', 'expired', 'withdrawn'].includes((m.opportunityId as any).status))
        .map((m) => ({ kind: 'shortlisted', id: String(m._id), title: (m.opportunityId as any).title, subtitle: (m.opportunityId as any).organisationName, dueAt: (m.opportunityId as any).deadline, status: 'shortlisted', blockers: null, link: `/opportunities/${(m.opportunityId as any)._id}` })),
      ...obligations.map((r) => ({ kind: 'obligation', id: String(r._id), title: r.title ?? r.type, subtitle: (r.awardId as any)?.title, dueAt: r.dueAt, status: r.type, blockers: null, link: '/outcomes' })),
      ...followups.map((f) => ({ kind: 'followup', id: String(f._id), title: 'Follow-up', subtitle: f.reason, dueAt: f.dueAt, status: f.status, blockers: null, link: '/communications' })),
    ];
    items.sort((a, b) => new Date(a.dueAt as Date).getTime() - new Date(b.dueAt as Date).getTime());
    return items.map((i) => ({ ...i, daysLeft: daysUntil(i.dueAt as Date) }));
  }
}

@Module({ controllers: [DashboardController, DeadlinesController], providers: [MonitoringService], exports: [MonitoringService] })
export class MonitoringModule {}
