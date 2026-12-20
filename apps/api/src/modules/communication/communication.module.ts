import { BadRequestException, Body, Controller, Get, HttpCode, Injectable, Module, NotFoundException, OnModuleInit, Param, Patch, Post, Query, ServiceUnavailableException } from '@nestjs/common';
import { z } from 'zod';
import { Db } from '../../database/database.service';
import { AuthUser, Ctx, CurrentUser, ObjectIdPipe, oid, paginate, paginationSchema, RequestContext, ZodPipe } from '../../common/http';
import { fenceUntrusted, scanForInjection } from '../../common/untrusted';
import { AiService } from '../ai/ai.service';
import { buildEvidence } from '../applications/documents';
import { AuditService } from '../audit/audit.service';
import { MailerService, NotificationsService } from '../notifications/notifications.module';
import { AgentFatalError, AgentRegistry } from '../orchestrator/agent-registry';
import { OrchestratorService } from '../orchestrator/orchestrator.service';
import type { ScopedProfile } from '../privacy/permission-gateway.service';
import { PermissionGateway } from '../privacy/permission-gateway.service';
import { PrivacyService } from '../privacy/privacy.service';
import { detectDecision, extractDeadline } from './inbound';

const KINDS = ['university_enquiry', 'supervisor_enquiry', 'funding_clarification', 'followup', 'interview_response', 'acceptance', 'extension_request', 'other'] as const;

const DraftEmail = z.object({ subject: z.string(), body: z.string(), placeholders: z.array(z.string()) });

const DraftBody = z.object({
  kind: z.enum(KINDS),
  to: z.email().optional(),
  applicationId: z.string().regex(/^[a-f0-9]{24}$/).optional(),
  researchMatchId: z.string().regex(/^[a-f0-9]{24}$/).optional(),
  replyToEmailId: z.string().regex(/^[a-f0-9]{24}$/).optional(),
  instructions: z.string().max(2000).optional(),
});
const ManualBody = z.object({ kind: z.enum(KINDS), to: z.email().optional(), subject: z.string().min(1).max(500), body: z.string().min(1).max(20000), applicationId: z.string().regex(/^[a-f0-9]{24}$/).optional() });
const EditBody = z.object({ to: z.email(), subject: z.string().min(1).max(500), body: z.string().min(1).max(20000) }).partial();
const InboundBody = z.object({ from: z.string().max(320), subject: z.string().max(500), body: z.string().min(1).max(20000), applicationId: z.string().regex(/^[a-f0-9]{24}$/).optional(), receivedAt: z.iso.datetime().optional() });
const FollowupPatch = z.object({ status: z.enum(['pending', 'done', 'cancelled']), dueAt: z.iso.datetime() }).partial();

@Injectable()
export class CommunicationService implements OnModuleInit {
  constructor(
    private readonly db: Db,
    private readonly registry: AgentRegistry,
    private readonly ai: AiService,
    private readonly mailer: MailerService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly privacy: PrivacyService,
    private readonly gateway: PermissionGateway,
  ) {}

  onModuleInit() {
    this.registry.register({
      name: 'communication',
      task: 'draft_email',
      description: 'Drafts professional emails (enquiries, follow-ups, interview responses, extension requests) from approved profile data. Never sends without approval.',
      input: DraftBody,
      output: z.object({ summary: z.string(), emailId: z.string() }),
      scopes: ['communications'],
      optionalScopes: ['personal_information', 'academic_qualifications', 'research_interests', 'research_publications', 'applications'],
      maxAttempts: 2,
      failureHandling: 'Requires an AI provider (OPENROUTER_API_KEY or OPENAI_API_KEY); users can always write emails manually.',
      handler: async (ctx, input) => this.draft(ctx.userId!, await ctx.profile(), input),
    });
  }

  private async context(userId: string, input: z.infer<typeof DraftBody>) {
    const parts: string[] = [];
    if (input.applicationId) {
      const app = await this.db.applications.findOne({ _id: oid(input.applicationId), userId: oid(userId) }).populate('opportunityId', 'title organisationName deadline').lean();
      if (!app) throw new AgentFatalError('Application not found');
      const o = app.opportunityId as any;
      parts.push(`APPLICATION: ${o?.title} (${o?.organisationName ?? ''}); status ${app.status}; submitted ${app.submission?.submittedAt?.toISOString().slice(0, 10) ?? 'not yet'}; reference ${app.submission?.reference ?? 'none'}`);
    }
    if (input.researchMatchId) {
      const m = await this.db.researchMatches.findOne({ _id: oid(input.researchMatchId), userId: oid(userId) }).lean();
      if (!m) throw new AgentFatalError('Research match not found');
      parts.push(fenceUntrusted('RECIPIENT PUBLIC RESEARCH PROFILE', `${m.name}, ${m.institution ?? ''}. Topics: ${(m.topics ?? []).join(', ')}. ${m.rationale ?? ''}`, 2000));
    }
    if (input.replyToEmailId) {
      const e = await this.db.emails.findOne({ _id: oid(input.replyToEmailId), userId: oid(userId) }).lean();
      if (!e) throw new AgentFatalError('Email to reply to not found');
      parts.push(fenceUntrusted('MESSAGE BEING REPLIED TO', `From: ${e.from}\nSubject: ${e.subject}\n\n${e.body}`, 8000));
    }
    return parts.join('\n\n');
  }

  async draft(userId: string, profile: ScopedProfile, input: z.infer<typeof DraftBody>) {
    const evidence = buildEvidence(profile);
    const ctx = await this.context(userId, input);
    const out = await this.ai.structured({
      name: 'email_draft',
      schema: DraftEmail,
      temperature: 0.3,
      system: `You are the Communication Agent drafting a ${input.kind.replace(/_/g, ' ')} email for an applicant.
Rules: concise, courteous, professional. Use only facts in the EVIDENCE. Never invent achievements, dates or commitments.
Never accept offers, make legal declarations, or agree to terms on the applicant's behalf: use a [placeholder] where the applicant must decide.
Sign off with the applicant's name if known.`,
      user: [`EVIDENCE:\n${evidence.map((e) => `- ${e.text}`).join('\n').slice(0, 10000)}`, ctx, input.instructions ? `APPLICANT INSTRUCTIONS: ${input.instructions}` : ''].filter(Boolean).join('\n\n'),
    });
    const email = await this.db.emails.create({ userId: oid(userId), applicationId: input.applicationId ? oid(input.applicationId) : undefined, kind: input.kind, direction: 'outbound', to: input.to, subject: out.subject, body: out.body, status: 'draft', generatedBy: 'agent', inReplyTo: input.replyToEmailId ? oid(input.replyToEmailId) : undefined });
    return { summary: `Drafted ${input.kind.replace(/_/g, ' ')} email${out.placeholders.length ? ` (${out.placeholders.length} placeholder(s) to complete)` : ''}`, emailId: String(email._id) };
  }

  async approve(userId: string, emailId: string, ctx: RequestContext) {
    const e = await this.db.emails.findOne({ _id: oid(emailId), userId: oid(userId), direction: 'outbound' });
    if (!e) throw new NotFoundException('Email not found');
    if (!['draft', 'failed'].includes(e.status)) throw new BadRequestException(`Email is ${e.status}`);
    if (/\[[^\]\n]{2,80}\]/.test(`${e.subject} ${e.body}`)) throw new BadRequestException('Complete all [placeholders] before approving');
    if (!e.to) throw new BadRequestException('Add a recipient before approving');
    e.status = 'approved';
    e.approvedAt = new Date();
    await e.save();
    await this.audit.log({ userId, actor: 'user', action: 'email.approved', resource: 'email_records', resourceId: emailId, metadata: { to: e.to, kind: e.kind }, ctx });
    return e.toObject();
  }

  async send(userId: string, emailId: string, ctx: RequestContext) {
    await this.gateway.assert(userId, 'communication', ['communications']);
    const perms = await this.db.aiPermissions.findOne({ userId: oid(userId) }).lean();
    if (!perms?.automation?.emailIntegration) throw new BadRequestException('Enable email integration in Privacy settings to send emails from ScholarPilot');
    if (!this.mailer.isConfigured()) throw new ServiceUnavailableException({ code: 'EMAIL_NOT_CONFIGURED', message: 'Outbound email is not configured on this server (SMTP_HOST, SMTP_USER, SMTP_PASS).' });
    const e = await this.db.emails.findOneAndUpdate({ _id: oid(emailId), userId: oid(userId), status: 'approved' }, { $set: { status: 'sending' } }, { returnDocument: 'after' });
    if (!e) throw new BadRequestException('Only approved emails can be sent (and each only once)');
    const user = await this.db.users.findById(userId, { email: 1 }).lean();
    try {
      const res = await this.mailer.send({ to: e.to!, subject: e.subject!, text: e.body!, replyTo: user?.email });
      await this.db.emails.updateOne({ _id: e._id }, { $set: { status: 'sent', sentAt: new Date(), providerMessageId: res.messageId } });
      if (e.applicationId && ['followup', 'funding_clarification', 'extension_request'].includes(e.kind)) {
        await this.db.followups.create({ userId: oid(userId), emailRecordId: e._id, applicationId: e.applicationId, reason: `No reply to "${e.subject}"`, dueAt: new Date(Date.now() + 14 * 86_400_000) });
      }
      await this.audit.log({ userId, actor: 'user', action: 'email.sent', resource: 'email_records', resourceId: emailId, metadata: { to: e.to, kind: e.kind }, ctx });
      return { sent: true, messageId: res.messageId };
    } catch (err) {
      await this.db.emails.updateOne({ _id: e._id }, { $set: { status: 'failed', error: (err as Error).message.slice(0, 500) } });
      throw new ServiceUnavailableException({ code: 'EMAIL_SEND_FAILED', message: `Email could not be sent: ${(err as Error).message}` });
    }
  }

  async inbound(userId: string, body: z.infer<typeof InboundBody>) {
    if (body.applicationId) {
      const app = await this.db.applications.findOne({ _id: oid(body.applicationId), userId: oid(userId) }).lean();
      if (!app) throw new NotFoundException('Application not found');
    }
    const email = await this.db.emails.create({ userId: oid(userId), applicationId: body.applicationId ? oid(body.applicationId) : undefined, kind: 'other', direction: 'inbound', from: body.from, subject: body.subject, body: body.body, status: 'received', receivedAt: body.receivedAt ? new Date(body.receivedAt) : new Date(), generatedBy: 'user' });
    const suggestion = detectDecision(`${body.subject}. ${body.body}`);
    const deadline = extractDeadline(body.body);
    const injection = scanForInjection(body.body);
    if (body.applicationId) {
      await this.db.followups.updateMany({ applicationId: oid(body.applicationId), status: { $in: ['pending', 'drafted'] } }, { $set: { status: 'done' } });
      await this.db.applicationEvents.create({ userId: oid(userId), applicationId: oid(body.applicationId), type: 'email_received', actor: 'user', data: { emailId: String(email._id), subject: body.subject, suggestion: suggestion?.decision } });
    }
    return { email: email.toObject(), suggestion: suggestion && { ...suggestion, note: 'Suggested from the message text. Confirm it to record the outcome.' }, responseDeadline: deadline, injectionWarning: injection.suspicious };
  }

  async draftFollowup(userId: string, followupId: string, orchestrator: OrchestratorService) {
    const f = await this.db.followups.findOne({ _id: oid(followupId), userId: oid(userId) });
    if (!f) throw new NotFoundException('Follow-up not found');
    const original = f.emailRecordId ? await this.db.emails.findById(f.emailRecordId, { to: 1 }).lean() : null;
    const res = await orchestrator.run<{ emailId: string }>({ agent: 'communication', task: 'draft_email', userId, input: { kind: 'followup', applicationId: f.applicationId ? String(f.applicationId) : undefined, replyToEmailId: f.emailRecordId ? String(f.emailRecordId) : undefined, to: original?.to, instructions: f.reason ?? undefined } });
    f.status = 'drafted';
    f.draftEmailId = oid(res.emailId);
    await f.save();
    return this.db.emails.findById(res.emailId).lean();
  }
}

@Controller()
export class CommunicationController {
  constructor(
    private readonly db: Db,
    private readonly comms: CommunicationService,
    private readonly orchestrator: OrchestratorService,
  ) {}

  @Get('communications')
  async list(@CurrentUser() user: AuthUser, @Query(new ZodPipe(paginationSchema.extend({ applicationId: z.string().regex(/^[a-f0-9]{24}$/).optional(), status: z.enum(['draft', 'approved', 'sent', 'failed', 'received']).optional() }))) q: any) {
    const filter: Record<string, unknown> = { userId: oid(user.id) };
    if (q.applicationId) filter.applicationId = oid(q.applicationId);
    if (q.status) filter.status = q.status;
    const { skip, limit } = paginate(q.page, q.pageSize);
    const [items, total] = await Promise.all([this.db.emails.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(), this.db.emails.countDocuments(filter)]);
    return { items, total, page: q.page, pageSize: q.pageSize };
  }

  @Post('communications/draft')
  @HttpCode(200)
  async draft(@CurrentUser() user: AuthUser, @Body(new ZodPipe(DraftBody)) body: z.infer<typeof DraftBody>) {
    const res = await this.orchestrator.run<{ emailId: string }>({ agent: 'communication', task: 'draft_email', userId: user.id, input: body });
    return this.db.emails.findById(res.emailId).lean();
  }

  @Post('communications')
  create(@CurrentUser() user: AuthUser, @Body(new ZodPipe(ManualBody)) body: z.infer<typeof ManualBody>) {
    return this.db.emails.create({ ...body, applicationId: body.applicationId ? oid(body.applicationId) : undefined, userId: oid(user.id), direction: 'outbound', status: 'draft', generatedBy: 'user' });
  }

  @Patch('communications/:id')
  async edit(@CurrentUser() user: AuthUser, @Param('id', ObjectIdPipe) id: string, @Body(new ZodPipe(EditBody)) body: z.infer<typeof EditBody>) {
    const e = await this.db.emails.findOneAndUpdate({ _id: oid(id), userId: oid(user.id), direction: 'outbound', status: { $in: ['draft', 'approved', 'failed'] } }, { $set: { ...body, status: 'draft' }, $unset: { approvedAt: 1 } }, { returnDocument: 'after' }).lean();
    if (!e) throw new NotFoundException('Editable email not found');
    return e;
  }

  @Post('communications/:id/approve')
  @HttpCode(200)
  approve(@CurrentUser() user: AuthUser, @Param('id', ObjectIdPipe) id: string, @Ctx() ctx: RequestContext) {
    return this.comms.approve(user.id, id, ctx);
  }

  @Post('communications/:id/send')
  @HttpCode(200)
  send(@CurrentUser() user: AuthUser, @Param('id', ObjectIdPipe) id: string, @Ctx() ctx: RequestContext) {
    return this.comms.send(user.id, id, ctx);
  }

  @Post('communications/inbound')
  inbound(@CurrentUser() user: AuthUser, @Body(new ZodPipe(InboundBody)) body: z.infer<typeof InboundBody>) {
    return this.comms.inbound(user.id, body);
  }

  @Get('followups')
  followups(@CurrentUser() user: AuthUser) {
    return this.db.followups.find({ userId: oid(user.id), status: { $in: ['pending', 'drafted'] } }).sort({ dueAt: 1 }).populate({ path: 'applicationId', select: 'status opportunityId', populate: { path: 'opportunityId', select: 'title' } }).lean();
  }

  @Post('followups/:id/draft')
  @HttpCode(200)
  draftFollowup(@CurrentUser() user: AuthUser, @Param('id', ObjectIdPipe) id: string) {
    return this.comms.draftFollowup(user.id, id, this.orchestrator);
  }

  @Patch('followups/:id')
  async patchFollowup(@CurrentUser() user: AuthUser, @Param('id', ObjectIdPipe) id: string, @Body(new ZodPipe(FollowupPatch)) body: z.infer<typeof FollowupPatch>) {
    const f = await this.db.followups.findOneAndUpdate({ _id: oid(id), userId: oid(user.id) }, { $set: { ...body, ...(body.dueAt ? { dueAt: new Date(body.dueAt) } : {}) } }, { returnDocument: 'after' }).lean();
    if (!f) throw new NotFoundException('Follow-up not found');
    return f;
  }
}

@Module({ controllers: [CommunicationController], providers: [CommunicationService] })
export class CommunicationModule {}
