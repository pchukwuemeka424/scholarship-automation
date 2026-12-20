import { Body, Controller, Delete, Get, HttpCode, Module, NotFoundException, Param, ParseIntPipe, Patch, Post, Put, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { Db } from '../../database/database.service';
import { APPLICATION_STATUSES, DOCUMENT_TYPES } from '../../database/applications.schemas';
import { AuthUser, Ctx, CurrentUser, ObjectIdPipe, oid, paginate, paginationSchema, RequestContext, ZodPipe } from '../../common/http';
import { OrchestratorService } from '../orchestrator/orchestrator.service';
import { ApplicationsService } from './applications.service';
import { AutopilotService } from './autopilot.service';
import { SubmissionService } from './submission.service';

const ListQuery = paginationSchema.extend({ status: z.enum(APPLICATION_STATUSES).optional(), active: z.coerce.boolean().optional() });
const CreateBody = z.object({ opportunityId: z.string().regex(/^[a-f0-9]{24}$/) });
const PatchBody = z.object({ priority: z.enum(['high', 'medium', 'low']), notes: z.string().max(5000), portalUrl: z.url().max(2000) }).partial();
const StatusBody = z.object({ to: z.enum(APPLICATION_STATUSES), note: z.string().max(2000).optional(), evidence: z.string().max(20000).optional() });
const GenerateBody = z.object({
  type: z.enum(DOCUMENT_TYPES),
  wordLimit: z.number().int().positive().max(20000).optional(),
  instructions: z.string().max(2000).optional(),
  supervisorMatchId: z.string().regex(/^[a-f0-9]{24}$/).optional(),
  content: z.string().min(1).max(60000).optional().describe('Provide to add a document you wrote yourself instead of generating one'),
});
const EditBody = z.object({ content: z.string().min(1).max(60000), changeSummary: z.string().max(500).optional() });
const AnswerCreate = z.object({ question: z.string().min(3).max(2000), wordLimit: z.number().int().positive().max(5000).optional(), mandatory: z.boolean().default(true) });
const AnswerPatch = z.object({ answer: z.string().max(20000).optional(), status: z.enum(['draft', 'approved']).optional() });
const ApproveBody = z.object({
  kind: z.enum(['final_submission', 'declaration', 'attestation', 'referee_details', 'financial_declaration', 'data_disclosure', 'documents']),
  statement: z.string().min(20).max(4000),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
});
const ManualSubmitBody = z.object({ reference: z.string().max(200).optional(), evidence: z.string().min(5).max(20000), submittedAt: z.iso.datetime().optional() });

@Controller('applications')
export class ApplicationsController {
  constructor(
    private readonly db: Db,
    private readonly apps: ApplicationsService,
    private readonly submissions: SubmissionService,
    private readonly orchestrator: OrchestratorService,
  ) {}

  @Get()
  async list(@CurrentUser() user: AuthUser, @Query(new ZodPipe(ListQuery)) q: z.infer<typeof ListQuery>) {
    const filter: Record<string, unknown> = { userId: oid(user.id) };
    if (q.status) filter.status = q.status;
    else if (q.active) filter.status = { $nin: ['rejected', 'withdrawn', 'closed'] };
    const { skip, limit } = paginate(q.page, q.pageSize);
    const [items, total, byStatus] = await Promise.all([
      this.db.applications.find(filter).sort({ deadline: 1, updatedAt: -1 }).skip(skip).limit(limit).populate('opportunityId', 'title organisationName country deadline status verificationStatus sourceUrl').lean(),
      this.db.applications.countDocuments(filter),
      this.db.applications.aggregate([{ $match: { userId: oid(user.id) } }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
    ]);
    const oppIds = items.map((i: any) => i.opportunityId?._id).filter(Boolean);
    const { byOpp, cvGaps } = await this.apps.eligibilityFor(user.id, oppIds);
    const enriched = items.map((i: any) => {
      const id = i.opportunityId?._id ? String(i.opportunityId._id) : null;
      return { ...i, eligibility: (id && byOpp.get(id)) || { score: null, outcome: null, reason: null, met: [], notMet: [], missing: [], uncertain: [], cvGaps } };
    });
    return { items: enriched, total, page: q.page, pageSize: q.pageSize, byStatus: Object.fromEntries(byStatus.map((s) => [s._id, s.n])) };
  }

  @Post()
  create(@CurrentUser() user: AuthUser, @Body(new ZodPipe(CreateBody)) body: z.infer<typeof CreateBody>) {
    return this.apps.create(user.id, body.opportunityId);
  }

  @Post('autopilot')
  @HttpCode(200)
  autopilot(
    @CurrentUser() user: AuthUser,
    @Body(new ZodPipe(z.object({ minRelevance: z.number().min(0).max(100).optional(), maxPerRun: z.number().int().min(1).max(10).optional() })))
    body: { minRelevance?: number; maxPerRun?: number },
  ) {
    return this.orchestrator.run({ agent: 'autopilot_prep', task: 'prepare_top_matches', userId: user.id, input: body });
  }

  @Get(':id')
  detail(@CurrentUser() user: AuthUser, @Param('id', ObjectIdPipe) id: string) {
    return this.apps.detail(user.id, id);
  }

  @Patch(':id')
  async patch(@CurrentUser() user: AuthUser, @Param('id', ObjectIdPipe) id: string, @Body(new ZodPipe(PatchBody)) body: z.infer<typeof PatchBody>) {
    const app = await this.apps.owned(user.id, id);
    app.set(body);
    await app.save();
    return app.toObject();
  }

  @Post(':id/status')
  @HttpCode(200)
  status(@CurrentUser() user: AuthUser, @Param('id', ObjectIdPipe) id: string, @Body(new ZodPipe(StatusBody)) body: z.infer<typeof StatusBody>) {
    return this.apps.userTransition(user.id, id, body.to, body.note, body.evidence);
  }

  @Get(':id/content-hash')
  async contentHash(@CurrentUser() user: AuthUser, @Param('id', ObjectIdPipe) id: string) {
    await this.apps.owned(user.id, id);
    return { contentHash: await this.apps.contentHash(id) };
  }

  // documents
  @Post(':id/documents')
  @HttpCode(200)
  generate(@CurrentUser() user: AuthUser, @Param('id', ObjectIdPipe) id: string, @Body(new ZodPipe(GenerateBody)) body: z.infer<typeof GenerateBody>) {
    if (body.content) return this.apps.createManualDocument(user.id, id, { type: body.type, content: body.content, wordLimit: body.wordLimit });
    return this.orchestrator.run({ agent: 'application_preparation', task: 'generate_document', userId: user.id, input: { applicationId: id, ...body } });
  }

  @Get(':id/documents/:docId/versions')
  async versions(@CurrentUser() user: AuthUser, @Param('id', ObjectIdPipe) id: string, @Param('docId', ObjectIdPipe) docId: string) {
    await this.apps.owned(user.id, id);
    return this.db.applicationVersions.find({ documentId: oid(docId), applicationId: oid(id), userId: oid(user.id) }).sort({ version: -1 }).lean();
  }

  @Put(':id/documents/:docId')
  edit(@CurrentUser() user: AuthUser, @Param('docId', ObjectIdPipe) docId: string, @Body(new ZodPipe(EditBody)) body: z.infer<typeof EditBody>) {
    return this.apps.editDocument(user.id, docId, body.content, body.changeSummary);
  }

  @Post(':id/documents/:docId/approve/:version')
  @HttpCode(200)
  approveDocument(@CurrentUser() user: AuthUser, @Param('docId', ObjectIdPipe) docId: string, @Param('version', ParseIntPipe) version: number, @Ctx() ctx: RequestContext) {
    return this.apps.approveDocument(user.id, docId, version, ctx);
  }

  @Delete(':id/documents/:docId')
  async deleteDocument(@CurrentUser() user: AuthUser, @Param('id', ObjectIdPipe) id: string, @Param('docId', ObjectIdPipe) docId: string) {
    const app = await this.apps.owned(user.id, id);
    if (!['discovered', 'eligibility_assessed', 'shortlisted', 'preparation_in_progress', 'awaiting_approval'].includes(app.status)) throw new NotFoundException('Documents cannot be removed at this stage');
    await this.db.applicationDocuments.updateOne({ _id: oid(docId), applicationId: app._id }, { $set: { status: 'archived' } });
    return { archived: true };
  }

  // answers
  @Post(':id/answers')
  addAnswer(@CurrentUser() user: AuthUser, @Param('id', ObjectIdPipe) id: string, @Body(new ZodPipe(AnswerCreate)) body: z.infer<typeof AnswerCreate>) {
    return this.apps.addAnswer(user.id, id, body);
  }

  @Patch(':id/answers/:answerId')
  updateAnswer(@CurrentUser() user: AuthUser, @Param('answerId', ObjectIdPipe) answerId: string, @Body(new ZodPipe(AnswerPatch)) body: z.infer<typeof AnswerPatch>) {
    return this.apps.updateAnswer(user.id, answerId, body);
  }

  @Post(':id/answers/:answerId/draft')
  @HttpCode(200)
  draftAnswer(@CurrentUser() user: AuthUser, @Param('answerId', ObjectIdPipe) answerId: string) {
    return this.orchestrator.run({ agent: 'application_preparation', task: 'draft_answer', userId: user.id, input: { answerId } });
  }

  // quality, approval, submission
  @Post(':id/quality-check')
  @HttpCode(200)
  quality(@CurrentUser() user: AuthUser, @Param('id', ObjectIdPipe) id: string) {
    return this.orchestrator.run({ agent: 'application_quality', task: 'review', userId: user.id, input: { applicationId: id } });
  }

  @Post(':id/approve')
  @HttpCode(200)
  approve(@CurrentUser() user: AuthUser, @Param('id', ObjectIdPipe) id: string, @Body(new ZodPipe(ApproveBody)) body: z.infer<typeof ApproveBody>, @Ctx() ctx: RequestContext) {
    return this.apps.approve(user.id, id, body, ctx);
  }

  @Post(':id/submission/prepare')
  @HttpCode(200)
  prepare(@CurrentUser() user: AuthUser, @Param('id', ObjectIdPipe) id: string) {
    return this.orchestrator.run({ agent: 'application_submission', task: 'prepare', userId: user.id, input: { applicationId: id } });
  }

  @Post(':id/submit')
  @HttpCode(200)
  async submit(@CurrentUser() user: AuthUser, @Param('id', ObjectIdPipe) id: string, @Body(new ZodPipe(z.object({ submissionId: z.string().regex(/^[a-f0-9]{24}$/) }))) body: { submissionId: string }) {
    await this.submissions.ensureSubmittable(user.id, id, body.submissionId);
    return this.orchestrator.run({ agent: 'application_submission', task: 'submit', userId: user.id, input: { applicationId: id, submissionId: body.submissionId }, idempotencyKey: `submit:${id}:${body.submissionId}` });
  }

  @Post(':id/mark-submitted')
  @HttpCode(200)
  markSubmitted(@CurrentUser() user: AuthUser, @Param('id', ObjectIdPipe) id: string, @Body(new ZodPipe(ManualSubmitBody)) body: z.infer<typeof ManualSubmitBody>, @Ctx() ctx: RequestContext) {
    return this.apps.markSubmitted(user.id, id, body, ctx);
  }

  @Get(':id/submissions/:sid/screenshots/:index')
  async screenshot(@CurrentUser() user: AuthUser, @Param('sid', ObjectIdPipe) sid: string, @Param('index', ParseIntPipe) index: number, @Res() res: Response) {
    const png = await this.submissions.screenshotFor(user.id, sid, index);
    res.set({ 'content-type': 'image/png', 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' }).send(png);
  }

  @Get(':id/events')
  async events(@CurrentUser() user: AuthUser, @Param('id', ObjectIdPipe) id: string) {
    await this.apps.owned(user.id, id);
    return this.db.applicationEvents.find({ applicationId: oid(id), userId: oid(user.id) }).sort({ createdAt: -1 }).limit(500).lean();
  }
}

@Module({ controllers: [ApplicationsController], providers: [ApplicationsService, SubmissionService, AutopilotService], exports: [ApplicationsService, AutopilotService] })
export class ApplicationsModule {}
