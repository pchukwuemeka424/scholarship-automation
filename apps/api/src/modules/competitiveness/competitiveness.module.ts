import { Body, Controller, Get, HttpCode, Injectable, Logger, Module, OnModuleInit, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { AuthUser, CurrentUser, objectId, oid, ZodPipe } from '../../common/http';
import { Db } from '../../database/database.service';
import { AiService } from '../ai/ai.service';
import { AuditService } from '../audit/audit.service';
import { AgentRegistry } from '../orchestrator/agent-registry';
import { OrchestratorService } from '../orchestrator/orchestrator.service';
import type { ScopedProfile } from '../privacy/permission-gateway.service';
import { scoreCompetitiveness } from './scorer';

const SCOPES = ['academic_qualifications'] as const;
const OPTIONAL = ['personal_information', 'research_publications', 'research_interests', 'employment_history', 'skills_achievements', 'applications'] as const;

const AiRoadmapSchema = z.object({
  additionalWeaknesses: z.array(
    z.object({
      area: z.string(),
      severity: z.enum(['critical', 'high', 'medium', 'low']),
      detail: z.string(),
      impact: z.string(),
    }),
  ),
  roadmap: z.array(
    z.object({
      horizon: z.enum(['30_days', '60_days', '90_days']),
      action: z.string(),
      expectedGain: z.string(),
    }),
  ),
});

@Injectable()
export class CompetitivenessService implements OnModuleInit {
  private readonly logger = new Logger('CompetitivenessCoach');

  constructor(
    private readonly db: Db,
    private readonly registry: AgentRegistry,
    private readonly ai: AiService,
    private readonly audit: AuditService,
  ) {}

  onModuleInit() {
    this.registry.register({
      name: 'competitiveness_coach',
      task: 'assess',
      description: 'Scores win probability across academic record, publications/citations, supervisor alignment, eligibility fit, and readiness, with a 30/60/90-day improvement roadmap.',
      input: z.object({ opportunityId: objectId.optional() }),
      output: z.object({ summary: z.string(), reportId: z.string(), winProbability: z.number(), tier: z.string() }),
      scopes: [...SCOPES],
      optionalScopes: [...OPTIONAL],
      background: true,
      maxAttempts: 2,
      failureHandling: 'Deterministic scoring always completes; AI roadmap enrichment is optional.',
      handler: async (ctx, input) => this.assess(ctx.userId!, await ctx.profile(), input.opportunityId),
    });
  }

  async assess(userId: string, profile: ScopedProfile, opportunityId?: string) {
    const uid = oid(userId);
    const [supervisorsSaved, supervisorsContacted, activeApplications, approvedDocuments, oppDoc, matchDoc] = await Promise.all([
      this.db.researchMatches.countDocuments({ userId: uid, kind: 'supervisor', status: 'saved' }),
      this.db.researchMatches.countDocuments({ userId: uid, kind: 'supervisor', status: 'contacted' }),
      this.db.applications.countDocuments({ userId: uid, status: { $nin: ['rejected', 'withdrawn', 'closed'] } }),
      this.db.applicationDocuments.countDocuments({ userId: uid, approvedVersion: { $ne: null } }),
      opportunityId ? this.db.opportunities.findById(opportunityId, { title: 1, requiredDocuments: 1 }).lean() : Promise.resolve(null),
      opportunityId ? this.db.matches.findOne({ userId: uid, opportunityId: oid(opportunityId) }, { eligibilityOutcome: 1, relevance: 1 }).lean() : Promise.resolve(null),
    ]);

    const base = scoreCompetitiveness({
      profile,
      supervisorsSaved,
      supervisorsContacted,
      activeApplications,
      approvedDocuments,
      opportunity: oppDoc
        ? {
            title: oppDoc.title,
            eligibilityOutcome: matchDoc?.eligibilityOutcome,
            relevanceScore: matchDoc?.relevance ?? undefined,
            requiredDocuments: oppDoc.requiredDocuments,
          }
        : undefined,
    });

    let weaknesses = [...base.weaknesses];
    let roadmap = [...base.roadmap];
    let aiEnriched = false;

    if (this.ai.isConfigured()) {
      try {
        const aiRes = await this.ai.structured({
          name: 'competitiveness_roadmap',
          schema: AiRoadmapSchema,
          system:
            'You are a scholarship and research grant competitiveness coach. Based ONLY on the provided deterministic score breakdown and confirmed profile summary, suggest up to 3 additional concrete weaknesses and a crisp 30/60/90-day action plan to maximize funding win odds. Never invent credentials.',
          user: JSON.stringify({
            opportunity: oppDoc?.title ?? 'Overall funding portfolio',
            winProbability: base.winProbability,
            tier: base.tier,
            dimensions: base.dimensions,
            existingWeaknesses: base.weaknesses,
          }),
          maxTokens: 1500,
        });
        if (aiRes.additionalWeaknesses.length) weaknesses = [...weaknesses, ...aiRes.additionalWeaknesses.slice(0, 3)];
        if (aiRes.roadmap.length) roadmap = aiRes.roadmap.slice(0, 6);
        aiEnriched = true;
      } catch (e) {
        this.logger.warn(`AI roadmap enrichment skipped: ${(e as Error).message}`);
      }
    }

    const report = await this.db.competitivenessReports.create({
      userId: uid,
      opportunityId: opportunityId ? oid(opportunityId) : undefined,
      winProbability: base.winProbability,
      tier: base.tier,
      dimensions: base.dimensions,
      weaknesses,
      roadmap,
      aiEnriched,
    });

    await this.audit.log({
      userId,
      actor: 'agent:competitiveness_coach',
      action: 'competitiveness.assessed',
      resourceId: String(report._id),
      metadata: { opportunityId, winProbability: base.winProbability, tier: base.tier, aiEnriched },
    });

    return {
      summary: `Win probability ${base.winProbability}% (${base.tier}) with ${weaknesses.length} weakness(es) and ${roadmap.length} roadmap action(s).`,
      reportId: String(report._id),
      winProbability: base.winProbability,
      tier: base.tier,
    };
  }
}

const AssessBody = z.object({ opportunityId: objectId.optional() });

@Controller('competitiveness')
export class CompetitivenessController {
  constructor(
    private readonly db: Db,
    private readonly orchestrator: OrchestratorService,
  ) {}

  @Get()
  async latest(@CurrentUser() user: AuthUser, @Query('opportunityId') opportunityId?: string) {
    const uid = oid(user.id);
    if (opportunityId && objectId.safeParse(opportunityId).success) {
      const report = await this.db.competitivenessReports
        .findOne({ userId: uid, opportunityId: oid(opportunityId) })
        .sort({ createdAt: -1 })
        .lean();
      return { report };
    }
    const [overall, recent] = await Promise.all([
      this.db.competitivenessReports.findOne({ userId: uid, opportunityId: null }).sort({ createdAt: -1 }).lean(),
      this.db.competitivenessReports
        .find({ userId: uid, opportunityId: { $ne: null } })
        .sort({ createdAt: -1 })
        .limit(10)
        .populate('opportunityId', 'title organisationName deadline')
        .lean(),
    ]);
    return { overall, recent };
  }

  @Post('assess')
  @HttpCode(200)
  async assess(@CurrentUser() user: AuthUser, @Body(new ZodPipe(AssessBody)) body: z.infer<typeof AssessBody>) {
    const res = await this.orchestrator.run<{ reportId: string }>({
      agent: 'competitiveness_coach',
      task: 'assess',
      userId: user.id,
      input: body,
    });
    const report = await this.db.competitivenessReports.findById(res.reportId).lean();
    return { report };
  }
}

@Module({
  controllers: [CompetitivenessController],
  providers: [CompetitivenessService],
  exports: [CompetitivenessService],
})
export class CompetitivenessModule {}
