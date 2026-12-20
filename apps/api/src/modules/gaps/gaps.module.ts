import { Body, Controller, Get, HttpCode, Injectable, Module, NotFoundException, OnModuleInit, Param, ParseIntPipe, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { Db } from '../../database/database.service';
import { AuthUser, Ctx, CurrentUser, ObjectIdPipe, objectId, oid, RequestContext, ZodPipe } from '../../common/http';
import { fenceUntrusted } from '../../common/untrusted';
import { AiService } from '../ai/ai.service';
import { AuditService } from '../audit/audit.service';
import { AgentFatalError, AgentRegistry } from '../orchestrator/agent-registry';
import { OrchestratorService } from '../orchestrator/orchestrator.service';
import type { ScopedProfile } from '../privacy/permission-gateway.service';
import { ProfileModule } from '../profile/profile.module';
import { ProfileService } from '../profile/profile.service';
import { PROFILE_SECTIONS, ProfileSection } from '../cv/sections';
import { evaluateEligibility, Rule } from '../eligibility/engine';
import { conventionalRequirements, Gap, generalGaps, sortGaps } from './gap-rules';
import { CvMode, renderAcademicCv } from './cv-render';

const SCOPES = ['academic_qualifications'] as const;
const OPTIONAL = ['personal_information', 'research_interests', 'research_publications', 'employment_history', 'skills_achievements'] as const;

const AiGapReview = z.object({
  gaps: z.array(
    z.object({
      requirement: z.string(),
      existingEvidence: z.string(),
      gap: z.string(),
      severity: z.enum(['critical', 'high', 'medium', 'low']),
      explanation: z.string(),
      recommendedAction: z.string(),
      needsClarification: z.boolean(),
    }),
  ),
  strengths: z.array(z.string()),
});

const AiSuggestions = z.object({
  suggestions: z.array(
    z.object({
      section: z.enum(PROFILE_SECTIONS),
      recordId: z.string(),
      field: z.enum(['responsibilities', 'achievements', 'description', 'title', 'summary']),
      type: z.enum(['rewrite', 'highlight', 'formatting']),
      original: z.string(),
      suggested: z.string(),
      rationale: z.string(),
    }),
  ),
});

@Injectable()
export class GapsService implements OnModuleInit {
  constructor(
    private readonly db: Db,
    private readonly registry: AgentRegistry,
    private readonly ai: AiService,
    private readonly profiles: ProfileService,
    private readonly audit: AuditService,
  ) {}

  onModuleInit() {
    this.registry.register({
      name: 'cv_gap_analysis',
      task: 'analyse',
      description: 'Assesses the approved profile for gaps in general, or against a specific opportunity’s criteria.',
      input: z.object({ opportunityId: z.string().optional() }),
      output: z.object({ summary: z.string(), reportId: z.string() }),
      scopes: [...SCOPES],
      optionalScopes: [...OPTIONAL],
      background: true,
      maxAttempts: 2,
      failureHandling: 'Rule-based analysis always completes; AI review failures are noted on the report.',
      handler: async (ctx, input) => this.analyse(ctx.userId!, await ctx.profile(), input.opportunityId),
    });
    this.registry.register({
      name: 'cv_improvement',
      task: 'improve',
      description: 'Produces a tailored academic CV from approved records and suggests wording improvements for user approval.',
      input: z.object({ mode: z.enum(['general', 'scholarship', 'phd', 'research_grant']), opportunityId: z.string().optional() }),
      output: z.object({ summary: z.string(), improvementId: z.string() }),
      scopes: [...SCOPES],
      optionalScopes: [...OPTIONAL],
      maxAttempts: 2,
      failureHandling: 'Deterministic CV rendering always completes; AI suggestion failures are recorded and shown.',
      handler: async (ctx, input) => this.improve(ctx.userId!, await ctx.profile(), input.mode, input.opportunityId),
    });
  }

  async analyse(userId: string, profile: ScopedProfile, opportunityId?: string) {
    const general = generalGaps(profile);
    let gaps: Gap[] = general.gaps;
    let strengths = general.strengths;
    let applicationReadiness: number | undefined;
    let method: 'rules' | 'rules+ai' = 'rules';

    if (opportunityId) {
      const opp = await this.db.opportunities.findById(opportunityId).lean();
      if (!opp) throw new AgentFatalError('Opportunity not found');
      const rules = ((await this.db.eligibilityRules.findOne({ opportunityId: opp._id }).lean())?.rules ?? []) as Rule[];
      const elig = evaluateEligibility(profile, opp, rules);
      const specific: Gap[] = [];
      for (const c of elig.notMet) specific.push({ requirement: c.requirement, existingEvidence: c.evidence ?? 'None', gap: c.detail, severity: 'critical', explanation: 'Stated eligibility requirement not met by your approved profile.', recommendedAction: 'If your profile is incomplete or incorrect, update it; otherwise consider alternative opportunities.', needsClarification: false, category: 'eligibility' });
      for (const c of elig.missing) specific.push({ requirement: c.requirement, existingEvidence: 'None', gap: c.detail, severity: 'high', explanation: 'Information needed to check this requirement is missing or not authorised.', recommendedAction: 'Provide the missing information or grant the relevant AI permission.', needsClarification: true, category: 'eligibility' });
      for (const c of elig.uncertain) specific.push({ requirement: c.requirement, existingEvidence: c.evidence ?? '—', gap: c.detail, severity: 'medium', explanation: 'Could not be confirmed automatically.', recommendedAction: 'Check the official guidance or contact the funder.', needsClarification: true, category: 'eligibility' });
      const conventional = conventionalRequirements(opp.degreeLevels ?? [], opp.requiredDocuments ?? []);
      let weightTotal = 0;
      let weightMet = 0;
      for (const req of conventional) {
        const { evidence, satisfied } = req.check(profile);
        const w = req.mandatory ? 2 : 1;
        weightTotal += w;
        if (satisfied === true) weightMet += w;
        if (satisfied === null) weightMet += w * 0.5;
        if (satisfied !== true) specific.push({ requirement: req.requirement, existingEvidence: evidence ?? 'None', gap: satisfied === null ? 'Cannot be confirmed from your profile' : 'Not evidenced in your profile', severity: req.mandatory ? 'high' : 'medium', explanation: req.mandatory ? 'Typically required for this type of funding.' : 'Typically strengthens applications of this type.', recommendedAction: req.action, needsClarification: satisfied === null, category: req.category });
      }
      for (const c of elig.met) weightMet += 2;
      weightTotal += (elig.met.length + elig.notMet.length + elig.missing.length + elig.uncertain.length) * 2;
      weightMet += elig.uncertain.length;
      applicationReadiness = weightTotal ? Math.round((weightMet / weightTotal) * 100) : undefined;
      if (elig.notMet.length) applicationReadiness = Math.min(applicationReadiness ?? 0, 20);
      strengths = [...elig.met.map((m) => `${m.requirement}: ${m.detail}`), ...strengths];

      if (this.ai.isConfigured() && (opp.selectionCriteria?.length || opp.description)) {
        try {
          const review = await this.ai.structured({
            name: 'opportunity_gap_review',
            schema: AiGapReview,
            system: `You are the CV Gap Analysis Agent. Compare an applicant's APPROVED profile with an opportunity's official selection criteria.
Cite only evidence present in the profile JSON. Never invent achievements. Do not estimate chances of winning. Return only gaps not already obvious from missing data.`,
            user: `PROFILE JSON:\n${JSON.stringify(profile).slice(0, 15000)}\n\n${fenceUntrusted('OPPORTUNITY', `${opp.title}\nSelection criteria:\n${(opp.selectionCriteria ?? []).join('\n')}\nRequirements:\n${opp.academicRequirements ?? ''}\n${opp.researchRequirements ?? ''}\n${(opp.description ?? '').slice(0, 6000)}`, 20000)}`,
          });
          specific.push(...review.gaps.map((g) => ({ ...g, category: 'selection_criteria' })));
          strengths = [...strengths, ...review.strengths];
          method = 'rules+ai';
        } catch {
          /* rule-based result still stands */
        }
      }
      gaps = sortGaps([...specific, ...general.gaps.filter((g) => ['high', 'critical'].includes(g.severity))]);
    }

    const report = await this.db.gapReports.create({
      userId: oid(userId),
      opportunityId: opportunityId ? oid(opportunityId) : undefined,
      scope: opportunityId ? 'opportunity' : 'general',
      scores: { completeness: general.completeness, academicStrength: general.academicStrength, researchReadiness: general.researchReadiness, applicationReadiness },
      gaps,
      strengths,
      method,
      profileVersion: profile.profileVersion,
    });
    return { summary: `${gaps.length} gap(s) identified${applicationReadiness !== undefined ? `; application readiness ${applicationReadiness}/100` : ''}`, reportId: String(report._id) };
  }

  async improve(userId: string, profile: ScopedProfile, mode: CvMode, opportunityId?: string) {
    const original = renderAcademicCv(profile, 'general');
    const tailored = renderAcademicCv(profile, mode);
    const general = generalGaps(profile);
    const suggestions: Record<string, unknown>[] = general.gaps
      .filter((g) => g.needsClarification || g.category === 'research')
      .slice(0, 20)
      .map((g) => ({ section: g.category, type: 'missing_information', original: g.existingEvidence, suggested: g.recommendedAction, rationale: g.explanation, status: 'informational' }));
    suggestions.push({ section: 'structure', type: 'ordering', original: 'Standard section order', suggested: `Sections reordered for a ${mode.replace('_', ' ')} CV`, rationale: 'Leads with the evidence this type of reviewer weighs most.', status: 'informational' });

    let method: 'rules' | 'rules+ai' = 'rules';
    let aiError: string | undefined;
    if (this.ai.isConfigured()) {
      try {
        const opp = opportunityId ? await this.db.opportunities.findById(opportunityId, { title: 1, selectionCriteria: 1 }).lean() : null;
        const res = await this.ai.structured({
          name: 'cv_improvement',
          schema: AiSuggestions,
          system: `You are the CV Improvement Agent. Suggest clearer, more precise academic wording for EXISTING records only.
Rules: never add facts, numbers, outcomes, tools, or achievements that are not in the original text; you may restructure, tighten, use active verbs and academic register.
Each suggestion must reference an existing recordId and quote the original text exactly.`,
          user: `Target CV type: ${mode}${opp ? `\nTarget opportunity: ${opp.title}\nCriteria: ${(opp.selectionCriteria ?? []).join('; ')}` : ''}\n\nPROFILE RECORDS JSON:\n${JSON.stringify(profile).slice(0, 20000)}`,
        });
        const validIds = new Set(PROFILE_SECTIONS.flatMap((s) => ((profile as any)[s] ?? []).map((r: any) => String(r._id))));
        for (const s of res.suggestions) {
          if (!validIds.has(s.recordId)) continue;
          suggestions.unshift({ ...s, status: 'pending' });
        }
        method = 'rules+ai';
      } catch (e) {
        aiError = (e as Error).message.slice(0, 300);
      }
    } else {
      aiError = 'AI provider not configured; wording suggestions unavailable. Structural improvements and the tailored CV were generated from your approved profile.';
    }
    const doc = await this.db.cvImprovements.create({
      userId: oid(userId),
      mode,
      opportunityId: opportunityId ? oid(opportunityId) : undefined,
      originalCv: original.markdown,
      tailoredCv: tailored.markdown,
      traceability: tailored.traceability,
      suggestions,
      method,
      aiError,
      profileVersion: profile.profileVersion,
    });
    return { summary: `Tailored ${mode} CV generated with ${suggestions.length} suggestion(s)`, improvementId: String(doc._id) };
  }

  /** Apply an approved wording suggestion to the underlying profile record. */
  async decide(userId: string, improvementId: string, index: number, decision: 'accept' | 'reject', ctx: RequestContext) {
    const doc = await this.db.cvImprovements.findOne({ _id: oid(improvementId), userId: oid(userId) });
    if (!doc) throw new NotFoundException('Improvement not found');
    const s = doc.suggestions[index];
    if (!s || s.status !== 'pending') throw new NotFoundException('Suggestion not found or already decided');
    if (decision === 'accept' && s.recordId && s.field) {
      const section = s.section as ProfileSection;
      const model = this.db[section === 'researchExperience' ? 'researchExperience' : section] as typeof this.db.education;
      const rec = await model.findOne({ _id: oid(s.recordId), userId: oid(userId) }).lean();
      if (!rec) throw new NotFoundException('Record no longer exists');
      const current = rec[s.field];
      let value: unknown = s.suggested;
      if (Array.isArray(current)) {
        const idx = current.findIndex((x: string) => x === s.original);
        value = idx >= 0 ? current.map((x: string, i: number) => (i === idx ? s.suggested : x)) : [...current, s.suggested];
      }
      await this.profiles.updateRecord(userId, section, s.recordId, { [s.field]: value }, ctx);
    }
    s.status = decision === 'accept' ? 'accepted' : 'rejected';
    s.decidedAt = new Date();
    doc.markModified('suggestions');
    await doc.save();
    await this.audit.log({ userId, actor: 'user', action: `cv_improvement.${decision}`, resourceId: improvementId, metadata: { index }, ctx });
    return doc.toJSON();
  }
}

const RunBody = z.object({ opportunityId: objectId.optional() });
const ImproveBody = z.object({ mode: z.enum(['general', 'scholarship', 'phd', 'research_grant']).default('general'), opportunityId: objectId.optional() });

@Controller('cv')
export class GapsController {
  constructor(
    private readonly db: Db,
    private readonly orchestrator: OrchestratorService,
    private readonly gaps: GapsService,
  ) {}

  @Get('gap-analysis')
  async latest(@CurrentUser() user: AuthUser, @Query(new ZodPipe(RunBody)) q: z.infer<typeof RunBody>) {
    const filter: Record<string, unknown> = { userId: oid(user.id), scope: q.opportunityId ? 'opportunity' : 'general' };
    if (q.opportunityId) filter.opportunityId = oid(q.opportunityId);
    const report = await this.db.gapReports.findOne(filter).sort({ createdAt: -1 }).populate('opportunityId', 'title').lean();
    const profile = await this.db.academicProfiles.findOne({ userId: oid(user.id) }, { profileVersion: 1 }).lean();
    return { report, stale: !report || report.profileVersion !== profile?.profileVersion };
  }

  @Post('gap-analysis')
  @HttpCode(200)
  async run(@CurrentUser() user: AuthUser, @Body(new ZodPipe(RunBody)) body: z.infer<typeof RunBody>) {
    const res = await this.orchestrator.run<{ reportId: string }>({ agent: 'cv_gap_analysis', task: 'analyse', userId: user.id, input: body });
    return this.db.gapReports.findById(res.reportId).populate('opportunityId', 'title').lean();
  }

  @Post('improvement')
  @HttpCode(200)
  async improve(@CurrentUser() user: AuthUser, @Body(new ZodPipe(ImproveBody)) body: z.infer<typeof ImproveBody>) {
    const res = await this.orchestrator.run<{ improvementId: string }>({ agent: 'cv_improvement', task: 'improve', userId: user.id, input: body });
    return this.db.cvImprovements.findById(res.improvementId).lean();
  }

  @Get('improvements')
  list(@CurrentUser() user: AuthUser) {
    return this.db.cvImprovements.find({ userId: oid(user.id) }, { originalCv: 0, traceability: 0 }).sort({ createdAt: -1 }).limit(20).lean();
  }

  @Get('improvements/:id')
  async get(@CurrentUser() user: AuthUser, @Param('id', ObjectIdPipe) id: string) {
    const doc = await this.db.cvImprovements.findOne({ _id: oid(id), userId: oid(user.id) }).lean();
    if (!doc) throw new NotFoundException();
    return doc;
  }

  @Post('improvements/:id/suggestions/:index/:decision')
  @HttpCode(200)
  decide(
    @CurrentUser() user: AuthUser,
    @Param('id', ObjectIdPipe) id: string,
    @Param('index', ParseIntPipe) index: number,
    @Param('decision', new ZodPipe(z.enum(['accept', 'reject']))) decision: 'accept' | 'reject',
    @Ctx() ctx: RequestContext,
  ) {
    return this.gaps.decide(user.id, id, index, decision, ctx);
  }
}

@Module({ imports: [ProfileModule], controllers: [GapsController], providers: [GapsService], exports: [GapsService] })
export class GapsModule {}
