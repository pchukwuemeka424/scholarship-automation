import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Injectable, Module, NotFoundException, OnModuleInit, Param, Patch, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { Db } from '../../database/database.service';
import { AuthUser, Ctx, CurrentUser, ObjectIdPipe, oid, paginate, paginationSchema, RequestContext, ZodPipe } from '../../common/http';
import { AuditService } from '../audit/audit.service';
import { ApplicationsModule } from '../applications/applications.module';
import { ApplicationsService } from '../applications/applications.service';
import { NotificationsService } from '../notifications/notifications.module';
import { AgentRegistry } from '../orchestrator/agent-registry';
import { OrchestratorService } from '../orchestrator/orchestrator.service';
import { PrivacyService } from '../privacy/privacy.service';
import { analyseFeedback } from './rejection-analysis';

/** Days-before-due at which reminders fire; one notification per threshold via dedupe keys. */
export const REMINDER_THRESHOLDS = [0, 1, 3, 7, 14, 30];

const DECISIONS = ['offered', 'rejected', 'waitlisted', 'interview_invited', 'additional_information_requested', 'under_review'] as const;
const OutcomeBody = z.object({
  decision: z.enum(DECISIONS),
  evidence: z.string().min(10, 'Paste the funder’s message or describe where the decision was communicated').max(4000),
  evidenceSource: z.enum(['user_reported', 'email', 'portal']).default('user_reported'),
  feedback: z.string().max(10000).optional(),
  decidedAt: z.iso.datetime().optional(),
  award: z
    .object({
      amount: z.object({ value: z.number().min(0), currency: z.string().length(3), period: z.string().max(20) }).optional(),
      stipend: z.object({ value: z.number().min(0), currency: z.string().length(3), period: z.string().max(20) }).optional(),
      tuitionCoverage: z.enum(['full', 'partial', 'none', 'unknown']).optional(),
      startDate: z.iso.date().optional(),
      endDate: z.iso.date().optional(),
      acceptanceDeadline: z.iso.date().optional(),
      conditions: z.array(z.string().max(500)).max(30).optional(),
    })
    .optional(),
});
const MoneyIn = z.object({ value: z.number().min(0), currency: z.string().length(3), period: z.string().max(20) });
const AwardCreate = z.object({
  title: z.string().min(2).max(300),
  funder: z.string().max(300).optional(),
  amount: MoneyIn.optional(),
  stipend: MoneyIn.optional(),
  tuitionCoverage: z.enum(['full', 'partial', 'none', 'unknown']).default('unknown'),
  startDate: z.iso.date().optional(),
  endDate: z.iso.date().optional(),
  acceptanceDeadline: z.iso.date().optional(),
  conditions: z.array(z.string().max(500)).max(30).default([]),
  status: z.enum(['offered', 'accepted', 'active']).default('offered'),
});
const AwardPatch = AwardCreate.partial().extend({ status: z.enum(['offered', 'active', 'completed', 'terminated']).optional() });
const AwardDecision = z.object({ decision: z.enum(['accept', 'decline']), statement: z.string().min(20).max(4000) });
const RenewalBody = z.object({ type: z.enum(['renewal', 'progress_report', 'grant_report', 'expenditure_milestone', 'acceptance']), title: z.string().min(2).max(300), dueAt: z.iso.date(), notes: z.string().max(2000).optional() });
const RenewalPatch = z.object({ status: z.enum(['upcoming', 'completed', 'missed']), title: z.string().max(300), dueAt: z.iso.date(), notes: z.string().max(2000) }).partial();

@Injectable()
export class OutcomesService implements OnModuleInit {
  constructor(
    private readonly db: Db,
    private readonly registry: AgentRegistry,
    private readonly apps: ApplicationsService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly privacy: PrivacyService,
  ) {}

  onModuleInit() {
    this.registry.register({
      name: 'outcome_intelligence',
      task: 'analyse_decision',
      description: 'Categorises funder feedback on a decision and links it to concrete improvement actions.',
      input: z.object({ decisionId: z.string() }),
      output: z.object({ summary: z.string(), reasons: z.number() }),
      scopes: ['applications'],
      maxAttempts: 2,
      failureHandling: 'Deterministic; retried on database errors.',
      handler: async (ctx, input) => this.analyseDecision(ctx.userId!, input.decisionId),
    });
    this.registry.register({
      name: 'funding_award',
      task: 'scan_obligations',
      description: 'Monitors acceptance deadlines, renewals, progress reports and grant reporting obligations; marks missed items.',
      input: z.object({}),
      output: z.object({ summary: z.string(), notified: z.number(), missed: z.number() }),
      scopes: [],
      system: true,
      maxAttempts: 3,
      failureHandling: 'Idempotent notifications (deduplicated per item and threshold); safe to retry.',
      handler: async () => this.scanObligations(),
    });
  }

  async recordOutcome(userId: string, applicationId: string, body: z.infer<typeof OutcomeBody>, ctx: RequestContext) {
    const app = await this.apps.owned(userId, applicationId);
    if (!['submitted', 'under_review', 'additional_information_requested', 'interview_invited', 'waitlisted'].includes(app.status)) {
      throw new BadRequestException('Outcomes can only be recorded for submitted applications');
    }
    await this.apps.transition(userId, applicationId, body.decision, 'user', { evidenceSource: body.evidenceSource });
    const analysis = body.decision === 'rejected' ? analyseFeedback(body.feedback) : { reasons: [] };
    const decision = await this.db.decisions.create({ userId: oid(userId), applicationId: app._id, decision: body.decision, evidence: body.evidence, evidenceSource: body.evidenceSource, feedback: body.feedback, reasons: analysis.reasons, decidedAt: body.decidedAt ? new Date(body.decidedAt) : new Date() });
    await this.audit.log({ userId, actor: 'user', action: 'application.outcome_recorded', resource: 'application_decisions', resourceId: String(decision._id), metadata: { decision: body.decision, evidenceSource: body.evidenceSource }, ctx });

    let award = null;
    if (body.decision === 'offered') {
      const opp: any = await this.db.opportunities.findById(app.opportunityId).lean();
      award = await this.db.fundingAwards.create({
        userId: oid(userId),
        applicationId: app._id,
        opportunityId: app.opportunityId,
        title: opp?.title ?? 'Funding award',
        funder: opp?.organisationName,
        amount: body.award?.amount,
        stipend: body.award?.stipend,
        tuitionCoverage: body.award?.tuitionCoverage ?? opp?.tuitionCoverage ?? 'unknown',
        startDate: body.award?.startDate ? new Date(body.award.startDate) : undefined,
        endDate: body.award?.endDate ? new Date(body.award.endDate) : undefined,
        acceptanceDeadline: body.award?.acceptanceDeadline ? new Date(body.award.acceptanceDeadline) : undefined,
        conditions: body.award?.conditions ?? [],
      });
      if (award.acceptanceDeadline) await this.db.renewals.create({ userId: oid(userId), awardId: award._id, type: 'acceptance', title: `Respond to offer: ${award.title}`, dueAt: award.acceptanceDeadline });
      await this.notifications.notify(userId, { type: 'application_update', title: 'Congratulations: funding offered', body: `${award.title}. Review the conditions${award.acceptanceDeadline ? ` and respond by ${award.acceptanceDeadline.toISOString().slice(0, 10)}` : ''}.`, link: `/outcomes`, dedupeKey: `offer:${applicationId}` });
    }
    await this.db.followups.updateMany({ applicationId: app._id, status: { $in: ['pending', 'drafted'] } }, { $set: { status: 'cancelled' } });
    return { decision: decision.toObject(), award, analysis };
  }

  async analyseDecision(userId: string, decisionId: string) {
    const d = await this.db.decisions.findOne({ _id: oid(decisionId), userId: oid(userId) });
    if (!d) throw new NotFoundException('Decision not found');
    const analysis = analyseFeedback(d.feedback);
    d.reasons = analysis.reasons as any;
    await d.save();
    return { summary: analysis.reasons.length ? `Feedback mentions: ${analysis.reasons.map((r) => r.category.replace('_', ' ')).join(', ')}` : 'No specific reasons stated in feedback', reasons: analysis.reasons.length };
  }

  /** Historical counts from the user's own recorded outcomes. Never a prediction. */
  async insights(userId: string) {
    const uid = oid(userId);
    const [funnel, decisions, byType] = await Promise.all([
      this.db.applications.aggregate([{ $match: { userId: uid } }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
      this.db.decisions.aggregate([{ $match: { userId: uid } }, { $unwind: { path: '$reasons', preserveNullAndEmptyArrays: true } }, { $group: { _id: { decision: '$decision', reason: '$reasons.category' }, n: { $sum: 1 } } }]),
      this.db.applications.aggregate([
        { $match: { userId: uid, status: { $in: ['offered', 'rejected', 'waitlisted'] } } },
        { $lookup: { from: 'funding_opportunities', localField: 'opportunityId', foreignField: '_id', as: 'o' } },
        { $unwind: '$o' },
        { $unwind: '$o.fundingTypes' },
        { $group: { _id: { type: '$o.fundingTypes', status: '$status' }, n: { $sum: 1 } } },
      ]),
    ]);
    const counts = Object.fromEntries(funnel.map((f) => [f._id, f.n]));
    const submitted = ['submitted', 'under_review', 'additional_information_requested', 'interview_invited', 'offered', 'rejected', 'waitlisted'].reduce((s, k) => s + (counts[k] ?? 0), 0);
    const reasons: Record<string, number> = {};
    for (const d of decisions) if (d._id.decision === 'rejected' && d._id.reason) reasons[d._id.reason] = (reasons[d._id.reason] ?? 0) + d.n;
    const byFundingType: Record<string, Record<string, number>> = {};
    for (const r of byType) (byFundingType[r._id.type] ??= {})[r._id.status] = r.n;
    const recommendations = Object.entries(reasons).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([cat]) => analyseFeedback(cat.replace('_', ' ')).suggestions[0]).filter(Boolean);
    return {
      note: 'Counts of your own recorded outcomes. These are not predictions or probabilities of success.',
      statusCounts: counts,
      submitted,
      offers: counts.offered ?? 0,
      rejections: counts.rejected ?? 0,
      interviews: counts.interview_invited ?? 0,
      rejectionReasons: reasons,
      byFundingType,
      recommendations,
    };
  }

  async decideAward(userId: string, awardId: string, body: z.infer<typeof AwardDecision>, ctx: RequestContext) {
    const award = await this.db.fundingAwards.findOne({ _id: oid(awardId), userId: oid(userId) });
    if (!award) throw new NotFoundException('Award not found');
    if (award.status !== 'offered') throw new BadRequestException(`This award is already ${award.status}`);
    await this.privacy.recordConsent(userId, 'declaration', true, body.statement, ctx, { awardId, decision: body.decision });
    award.status = body.decision === 'accept' ? 'accepted' : 'declined';
    await award.save();
    await this.db.renewals.updateMany({ awardId: award._id, type: 'acceptance', status: 'upcoming' }, { $set: { status: 'completed' } });
    if (award.applicationId) await this.apps.transition(userId, String(award.applicationId), 'closed', 'user', { award: body.decision }).catch(() => undefined);
    await this.audit.log({ userId, actor: 'user', action: `award.${body.decision}ed`, resource: 'funding_awards', resourceId: awardId, metadata: { statement: body.statement.slice(0, 200) }, ctx });
    return award.toObject();
  }

  async scanObligations() {
    const now = Date.now();
    const missed = await this.db.renewals.updateMany({ status: 'upcoming', dueAt: { $lt: new Date(now - 86_400_000) } }, { $set: { status: 'missed' } });
    const due = await this.db.renewals.find({ status: 'upcoming', dueAt: { $lte: new Date(now + 30 * 86_400_000) } }).populate('awardId', 'title').lean();
    let notified = 0;
    for (const r of due) {
      const days = Math.ceil((new Date(r.dueAt).getTime() - now) / 86_400_000);
      const threshold = REMINDER_THRESHOLDS.find((t) => days <= t)!;
      const res = await this.notifications.notify(String(r.userId), { type: 'renewal', title: `${r.title ?? r.type.replace('_', ' ')} due ${days <= 0 ? 'today' : `in ${days} day(s)`}`, body: (r.awardId as any)?.title, link: '/outcomes', dedupeKey: `renewal:${r._id}:${threshold}` });
      if (res) notified++;
      await this.db.renewals.updateOne({ _id: r._id }, { $set: { lastNotifiedAt: new Date() } });
    }
    return { summary: `${due.length} obligation(s) due within 30 days; ${notified} reminder(s) sent; ${missed.modifiedCount} marked missed`, notified, missed: missed.modifiedCount };
  }
}

@Controller()
export class OutcomesController {
  constructor(
    private readonly db: Db,
    private readonly outcomes: OutcomesService,
    private readonly orchestrator: OrchestratorService,
  ) {}

  @Post('applications/:id/outcome')
  @HttpCode(200)
  record(@CurrentUser() user: AuthUser, @Param('id', ObjectIdPipe) id: string, @Body(new ZodPipe(OutcomeBody)) body: z.infer<typeof OutcomeBody>, @Ctx() ctx: RequestContext) {
    return this.outcomes.recordOutcome(user.id, id, body, ctx);
  }

  @Get('outcomes')
  async list(@CurrentUser() user: AuthUser, @Query(new ZodPipe(paginationSchema)) q: z.infer<typeof paginationSchema>) {
    const { skip, limit } = paginate(q.page, q.pageSize);
    const filter = { userId: oid(user.id) };
    const [items, total] = await Promise.all([
      this.db.decisions.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).populate({ path: 'applicationId', select: 'opportunityId status', populate: { path: 'opportunityId', select: 'title organisationName' } }).lean(),
      this.db.decisions.countDocuments(filter),
    ]);
    return { items, total, page: q.page, pageSize: q.pageSize };
  }

  @Get('outcomes/insights')
  insights(@CurrentUser() user: AuthUser) {
    return this.outcomes.insights(user.id);
  }

  @Get('awards')
  async awards(@CurrentUser() user: AuthUser) {
    const awards = await this.db.fundingAwards.find({ userId: oid(user.id) }).sort({ createdAt: -1 }).lean();
    const renewals = await this.db.renewals.find({ userId: oid(user.id) }).sort({ dueAt: 1 }).lean();
    return awards.map((a) => ({ ...a, obligations: renewals.filter((r) => String(r.awardId) === String(a._id)) }));
  }

  @Post('awards')
  async createAward(@CurrentUser() user: AuthUser, @Body(new ZodPipe(AwardCreate)) body: z.infer<typeof AwardCreate>) {
    return this.db.fundingAwards.create({ ...body, userId: oid(user.id), startDate: body.startDate && new Date(body.startDate), endDate: body.endDate && new Date(body.endDate), acceptanceDeadline: body.acceptanceDeadline && new Date(body.acceptanceDeadline) });
  }

  @Patch('awards/:id')
  async patchAward(@CurrentUser() user: AuthUser, @Param('id', ObjectIdPipe) id: string, @Body(new ZodPipe(AwardPatch)) body: z.infer<typeof AwardPatch>) {
    const a = await this.db.fundingAwards.findOneAndUpdate({ _id: oid(id), userId: oid(user.id) }, { $set: body }, { returnDocument: 'after' }).lean();
    if (!a) throw new NotFoundException('Award not found');
    return a;
  }

  @Post('awards/:id/decision')
  @HttpCode(200)
  decide(@CurrentUser() user: AuthUser, @Param('id', ObjectIdPipe) id: string, @Body(new ZodPipe(AwardDecision)) body: z.infer<typeof AwardDecision>, @Ctx() ctx: RequestContext) {
    return this.outcomes.decideAward(user.id, id, body, ctx);
  }

  @Post('awards/:id/obligations')
  async addObligation(@CurrentUser() user: AuthUser, @Param('id', ObjectIdPipe) id: string, @Body(new ZodPipe(RenewalBody)) body: z.infer<typeof RenewalBody>) {
    const a = await this.db.fundingAwards.findOne({ _id: oid(id), userId: oid(user.id) }).lean();
    if (!a) throw new NotFoundException('Award not found');
    return this.db.renewals.create({ ...body, dueAt: new Date(body.dueAt), userId: oid(user.id), awardId: a._id });
  }

  @Get('renewals')
  renewals(@CurrentUser() user: AuthUser) {
    return this.db.renewals.find({ userId: oid(user.id) }).sort({ dueAt: 1 }).populate('awardId', 'title funder').lean();
  }

  @Patch('renewals/:id')
  async patchRenewal(@CurrentUser() user: AuthUser, @Param('id', ObjectIdPipe) id: string, @Body(new ZodPipe(RenewalPatch)) body: z.infer<typeof RenewalPatch>) {
    const r = await this.db.renewals.findOneAndUpdate({ _id: oid(id), userId: oid(user.id) }, { $set: { ...body, ...(body.dueAt ? { dueAt: new Date(body.dueAt) } : {}) } }, { returnDocument: 'after' }).lean();
    if (!r) throw new NotFoundException('Obligation not found');
    return r;
  }

  @Delete('renewals/:id')
  async deleteRenewal(@CurrentUser() user: AuthUser, @Param('id', ObjectIdPipe) id: string) {
    const r = await this.db.renewals.deleteOne({ _id: oid(id), userId: oid(user.id) });
    if (!r.deletedCount) throw new NotFoundException('Obligation not found');
    return { deleted: true };
  }
}

@Module({ imports: [ApplicationsModule], controllers: [OutcomesController], providers: [OutcomesService], exports: [OutcomesService] })
export class OutcomesModule {}
