import { Body, Controller, Get, HttpCode, Module, Param, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { Db } from '../../database/database.service';
import { DEGREE_LEVELS, FUNDING_TYPES } from '../../database/funding.schemas';
import { ELIGIBILITY_OUTCOMES } from '../../database/matching.schemas';
import { AuthUser, Ctx, CurrentUser, ObjectIdPipe, oid, paginate, paginationSchema, RequestContext, Roles, ZodPipe } from '../../common/http';
import { AuditService } from '../audit/audit.service';
import { OrchestratorService } from '../orchestrator/orchestrator.service';
import { EligibilityService } from '../eligibility/eligibility.service';
import { OpportunityService } from './opportunity.service';

const OpportunityQuery = paginationSchema.extend({
  q: z.string().trim().max(200).optional(),
  country: z.string().max(100).optional(),
  degreeLevel: z.enum(DEGREE_LEVELS).optional(),
  fundingType: z.enum(FUNDING_TYPES).optional(),
  status: z.enum(['open', 'forecasted', 'closed', 'expired', 'withdrawn', 'unknown', 'active']).default('active'),
  verifiedOnly: z.coerce.boolean().default(false),
  deadlineBefore: z.coerce.date().optional(),
  source: z.string().max(50).optional(),
  sort: z.enum(['deadline', 'recent', 'relevance']).default('deadline'),
});

const MatchQuery = paginationSchema.extend({
  outcome: z.enum(ELIGIBILITY_OUTCOMES).optional(),
  status: z.enum(['new', 'viewed', 'shortlisted', 'dismissed', 'applied']).optional(),
  minRelevance: z.coerce.number().min(0).max(100).default(0),
  minScore: z.coerce.number().min(0).max(100).optional(),
  maxScore: z.coerce.number().min(0).max(100).optional(),
});

const AssessBody = z.object({ opportunityId: z.string().optional(), semantic: z.boolean().default(true) });

@Controller()
export class FundingController {
  constructor(
    private readonly db: Db,
    private readonly opportunities: OpportunityService,
    private readonly orchestrator: OrchestratorService,
    private readonly audit: AuditService,
  ) {}

  @Get('opportunities')
  async list(@Query(new ZodPipe(OpportunityQuery)) q: z.infer<typeof OpportunityQuery>) {
    const filter: Record<string, unknown> = { duplicateOf: null };
    if (q.status === 'active') filter.status = { $in: ['open', 'forecasted', 'unknown'] };
    else filter.status = q.status;
    if (q.country) filter.country = q.country;
    if (q.degreeLevel) filter.degreeLevels = q.degreeLevel;
    if (q.fundingType) filter.fundingTypes = q.fundingType;
    if (q.verifiedOnly) filter.verificationStatus = 'verified';
    if (q.source) filter.sourceKey = q.source;
    if (q.deadlineBefore) filter.deadline = { $lte: q.deadlineBefore };
    if (q.q) filter.$text = { $search: q.q };
    const { skip, limit } = paginate(q.page, q.pageSize);
    const sort: Record<string, 1 | -1 | { $meta: 'textScore' }> =
      q.q && q.sort === 'relevance' ? { score: { $meta: 'textScore' } } : q.sort === 'recent' ? { firstSeenAt: -1 } : { deadline: 1, firstSeenAt: -1 };
    const projection = { description: 0, eligibilityText: 0, ...(q.q ? { score: { $meta: 'textScore' } } : {}) };
    const [items, total, facets] = await Promise.all([
      this.db.opportunities.find(filter, projection).sort(sort).skip(skip).limit(limit).lean(),
      this.db.opportunities.countDocuments(filter),
      this.db.opportunities.aggregate([
        { $match: { duplicateOf: null, status: { $in: ['open', 'forecasted', 'unknown'] } } },
        { $facet: { countries: [{ $group: { _id: '$country', n: { $sum: 1 } } }, { $sort: { n: -1 } }, { $limit: 40 }], sources: [{ $group: { _id: '$sourceKey', n: { $sum: 1 } } }] } },
      ]),
    ]);
    return { items, total, page: q.page, pageSize: q.pageSize, facets: facets[0] };
  }

  @Get('opportunities/recommended')
  async recommended(@CurrentUser() user: AuthUser, @Query(new ZodPipe(MatchQuery)) q: z.infer<typeof MatchQuery>) {
    return this.matches(user, { ...q, status: q.status });
  }

  @Get('opportunities/:id')
  async get(@CurrentUser() user: AuthUser, @Param('id', ObjectIdPipe) id: string) {
    const opp = await this.opportunities.getOne(id);
    const [assessment, match, application] = await Promise.all([
      this.db.assessments.findOne({ userId: oid(user.id), opportunityId: oid(id) }).lean(),
      this.db.matches.findOneAndUpdate({ userId: oid(user.id), opportunityId: oid(id), status: 'new' }, { $set: { status: 'viewed' } }, { returnDocument: 'after' }).lean()
        .then((m) => m ?? this.db.matches.findOne({ userId: oid(user.id), opportunityId: oid(id) }).lean()),
      this.db.applications.findOne({ userId: oid(user.id), opportunityId: oid(id) }, { status: 1 }).lean(),
    ]);
    return { ...opp, assessment, match, application };
  }

  @Post('opportunities/:id/verify')
  @HttpCode(200)
  async verify(@CurrentUser() user: AuthUser, @Param('id', ObjectIdPipe) id: string, @Ctx() ctx: RequestContext) {
    await this.audit.log({ userId: user.id, actor: 'user', action: 'opportunity.verify_requested', resourceId: id, ctx });
    return this.orchestrator.run({ agent: 'opportunity_verification', task: 'verify', userId: null, input: { opportunityId: id, trigger: 'user' }, trigger: 'user' });
  }

  @Post('opportunities/:id/shortlist')
  @HttpCode(200)
  async shortlist(@CurrentUser() user: AuthUser, @Param('id', ObjectIdPipe) id: string) {
    await this.db.matches.updateOne({ userId: oid(user.id), opportunityId: oid(id) }, { $set: { status: 'shortlisted' } }, { upsert: true });
    return { status: 'shortlisted' };
  }

  @Post('opportunities/:id/dismiss')
  @HttpCode(200)
  async dismiss(@CurrentUser() user: AuthUser, @Param('id', ObjectIdPipe) id: string) {
    await this.db.matches.updateOne({ userId: oid(user.id), opportunityId: oid(id) }, { $set: { status: 'dismissed' } }, { upsert: true });
    return { status: 'dismissed' };
  }

  @Get('matches')
  async matches(@CurrentUser() user: AuthUser, @Query(new ZodPipe(MatchQuery)) q: z.infer<typeof MatchQuery>) {
    const filter: Record<string, unknown> = { userId: oid(user.id), relevance: { $gte: q.minRelevance } };
    if (q.outcome) filter.eligibilityOutcome = q.outcome;
    if (q.minScore !== undefined || q.maxScore !== undefined) filter.eligibilityScore = { ...(q.minScore !== undefined && { $gte: q.minScore }), ...(q.maxScore !== undefined && { $lt: q.maxScore }) };
    filter.status = q.status ?? { $ne: 'dismissed' };
    const { skip, limit } = paginate(q.page, q.pageSize);
    const [items, total] = await Promise.all([
      this.db.matches
        .find(filter)
        .sort({ eligibilityScore: -1, relevance: -1 })
        .skip(skip)
        .limit(limit)
        .populate('opportunityId', 'title organisationName country degreeLevels fundingTypes deadline status verificationStatus amount tuitionCoverage sourceUrl lastVerifiedAt')
        .lean(),
      this.db.matches.countDocuments(filter),
    ]);
    return { items: items.filter((m) => m.opportunityId), total, page: q.page, pageSize: q.pageSize };
  }

  @Get('sources')
  async sources() {
    return this.db.fundingSources.find({}, { config: 0 }).sort({ name: 1 }).lean();
  }

  @Roles('admin')
  @Post('sources/:key/run')
  @HttpCode(200)
  async runSource(@CurrentUser() user: AuthUser, @Param('key') key: string, @Body(new ZodPipe(z.object({ limit: z.number().int().min(1).max(500).default(60) }))) body: { limit: number }) {
    return this.orchestrator.dispatch({ agent: 'funding_discovery', task: 'run_connector', userId: null, input: { source: key, limit: body.limit }, idempotencyKey: `discovery:${key}:manual:${Date.now()}`, trigger: 'user' });
  }

  @Post('eligibility/assess')
  @HttpCode(200)
  async assess(@CurrentUser() user: AuthUser, @Body(new ZodPipe(AssessBody)) body: z.infer<typeof AssessBody>) {
    if (body.opportunityId) {
      const res = await this.orchestrator.run<{ assessmentId: string }>({ agent: 'eligibility_intelligence', task: 'assess_one', userId: user.id, input: { opportunityId: body.opportunityId, semantic: body.semantic } });
      return this.db.assessments.findById(res.assessmentId).lean();
    }
    return this.orchestrator.dispatch({ agent: 'eligibility_intelligence', task: 'assess_all', userId: user.id, input: {}, idempotencyKey: `eligibility:assess_all:${user.id}:manual:${Date.now()}` });
  }

  @Get('eligibility/results')
  async results(@CurrentUser() user: AuthUser, @Query(new ZodPipe(MatchQuery)) q: z.infer<typeof MatchQuery>) {
    const filter: Record<string, unknown> = { userId: oid(user.id) };
    if (q.outcome) filter.outcome = q.outcome;
    const { skip, limit } = paginate(q.page, q.pageSize);
    const [items, total, counts] = await Promise.all([
      this.db.assessments.find(filter).sort({ updatedAt: -1 }).skip(skip).limit(limit).populate('opportunityId', 'title organisationName country deadline status').lean(),
      this.db.assessments.countDocuments(filter),
      this.db.assessments.aggregate([{ $match: { userId: oid(user.id) } }, { $group: { _id: '$outcome', n: { $sum: 1 } } }]),
    ]);
    return { items, total, page: q.page, pageSize: q.pageSize, counts: Object.fromEntries(counts.map((c) => [c._id, c.n])) };
  }
}

@Module({
  controllers: [FundingController],
  providers: [OpportunityService, EligibilityService],
  exports: [OpportunityService, EligibilityService],
})
export class FundingModule {}
