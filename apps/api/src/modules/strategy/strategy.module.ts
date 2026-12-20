import { Controller, Get, HttpCode, Injectable, Module, OnModuleInit, Post } from '@nestjs/common';
import { z } from 'zod';
import { Db } from '../../database/database.service';
import { AuthUser, CurrentUser, oid } from '../../common/http';
import { AgentRegistry } from '../orchestrator/agent-registry';
import { OrchestratorService } from '../orchestrator/orchestrator.service';
import type { ScopedProfile } from '../privacy/permission-gateway.service';
import { buildStrategy, StrategyOpportunity } from './strategy';

const OPP_FIELDS = 'title organisationName fundingTypes tuitionCoverage amount livingStipend stacking deadline country status degreeLevels sourceUrl verificationStatus';

@Injectable()
export class StrategyService implements OnModuleInit {
  constructor(
    private readonly db: Db,
    private readonly registry: AgentRegistry,
  ) {}

  onModuleInit() {
    this.registry.register({
      name: 'funding_strategy',
      task: 'build',
      description: 'Builds funding packages from shortlisted and eligible opportunities, checks combination rules and calculates remaining gaps.',
      input: z.object({}),
      output: z.object({ summary: z.string(), strategyId: z.string() }),
      scopes: [],
      optionalScopes: ['financial_information'],
      background: true,
      maxAttempts: 2,
      failureHandling: 'Deterministic; failures are database errors and are retried.',
      handler: async (ctx) => this.build(ctx.userId!, await ctx.profile()),
    });
  }

  private toStrategyOpp(m: any): StrategyOpportunity {
    const o = m.opportunityId;
    return { id: String(o._id), title: o.title, organisationName: o.organisationName, fundingTypes: o.fundingTypes, tuitionCoverage: o.tuitionCoverage, amount: o.amount, livingStipend: o.livingStipend, stacking: o.stacking, eligibilityOutcome: m.eligibilityOutcome, relevance: m.relevance, deadline: o.deadline };
  }

  async build(userId: string, profile: ScopedProfile) {
    const uid = oid(userId);
    const appOpps = (await this.db.applications.find({ userId: uid, status: { $nin: ['withdrawn', 'rejected', 'closed'] } }, { opportunityId: 1 }).lean()).map((a) => a.opportunityId);
    const core = await this.db.matches
      .find({ userId: uid, $or: [{ status: 'shortlisted' }, { opportunityId: { $in: appOpps } }], eligibilityOutcome: { $ne: 'ineligible' } })
      .populate('opportunityId', OPP_FIELDS)
      .lean();
    const pool = await this.db.matches
      .find({ userId: uid, status: { $nin: ['dismissed', 'shortlisted'] }, eligibilityOutcome: { $in: ['eligible', 'potentially_eligible'] } })
      .sort({ relevance: -1 })
      .limit(100)
      .populate('opportunityId', OPP_FIELDS)
      .lean();
    const goals = (profile.goals as any) ?? {};
    const cost = goals.estimatedAnnualCost ?? profile.financial?.annualBudget;
    const years = goals.targetDegreeLevels?.includes('phd') ? 3 : goals.targetDegreeLevels?.includes('undergraduate') ? 3 : 1;
    const result = buildStrategy(
      core.filter((m) => m.opportunityId).map((m) => this.toStrategyOpp(m)),
      { amount: cost?.amount, currency: cost?.currency, years },
      pool.filter((m) => m.opportunityId && !['closed', 'expired', 'withdrawn'].includes(m.opportunityId.status)).map((m) => this.toStrategyOpp(m)),
    );
    const doc = await this.db.strategies.create({ userId: uid, targetCost: { amount: cost?.amount, currency: cost?.currency, years }, ...result, packages: result.packages.map((p) => ({ ...p, opportunityIds: p.opportunityIds.map(oid) })) });
    return { summary: `${result.packages.length} funding package(s), ${result.conflicts.length} conflict(s), ${result.alternatives.length} alternative(s)`, strategyId: String(doc._id) };
  }
}

@Controller('strategy')
export class StrategyController {
  constructor(
    private readonly db: Db,
    private readonly orchestrator: OrchestratorService,
  ) {}

  @Get()
  async latest(@CurrentUser() user: AuthUser) {
    return this.db.strategies.findOne({ userId: oid(user.id) }).sort({ createdAt: -1 }).populate('packages.opportunityIds', 'title organisationName deadline sourceUrl').lean();
  }

  @Post()
  @HttpCode(200)
  async run(@CurrentUser() user: AuthUser) {
    const res = await this.orchestrator.run<{ strategyId: string }>({ agent: 'funding_strategy', task: 'build', userId: user.id, input: {} });
    return this.db.strategies.findById(res.strategyId).populate('packages.opportunityIds', 'title organisationName deadline sourceUrl').lean();
  }

  @Get('comparison')
  async comparison(@CurrentUser() user: AuthUser) {
    const uid = oid(user.id);
    const appOpps = (await this.db.applications.find({ userId: uid }, { opportunityId: 1, status: 1 }).lean());
    const matches = await this.db.matches
      .find({ userId: uid, $or: [{ status: 'shortlisted' }, { opportunityId: { $in: appOpps.map((a) => a.opportunityId) } }] })
      .populate('opportunityId', `${OPP_FIELDS} duration travelAllowance`)
      .lean();
    return matches.filter((m) => m.opportunityId).map((m) => ({
      opportunity: m.opportunityId,
      eligibilityOutcome: m.eligibilityOutcome,
      relevance: m.relevance,
      applicationStatus: appOpps.find((a) => String(a.opportunityId) === String(m.opportunityId._id))?.status ?? null,
    }));
  }
}

@Module({ controllers: [StrategyController], providers: [StrategyService] })
export class StrategyModule {}
