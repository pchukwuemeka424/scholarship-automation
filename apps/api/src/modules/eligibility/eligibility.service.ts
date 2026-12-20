import { Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { z } from 'zod';
import { Db } from '../../database/database.service';
import { oid } from '../../common/http';
import { fenceUntrusted } from '../../common/untrusted';
import { AiService, cosine } from '../ai/ai.service';
import { NotificationsService } from '../notifications/notifications.module';
import { AgentRegistry } from '../orchestrator/agent-registry';
import type { ScopedProfile } from '../privacy/permission-gateway.service';
import { eligibilityPercent, evaluateEligibility, Rule, scoreRelevance } from './engine';

const SCOPES = {
  required: ['academic_qualifications'] as const,
  optional: ['personal_information', 'research_interests', 'research_publications', 'employment_history', 'skills_achievements', 'financial_information'] as const,
};

const SemanticReview = z.object({
  alignment: z.enum(['strong', 'moderate', 'weak', 'unclear']),
  rationale: z.string(),
  concerns: z.array(z.object({ requirement: z.string(), concern: z.string() })),
});

@Injectable()
export class EligibilityService implements OnModuleInit {
  private readonly logger = new Logger('Eligibility');
  constructor(
    private readonly db: Db,
    private readonly registry: AgentRegistry,
    private readonly ai: AiService,
    private readonly notifications: NotificationsService,
  ) {}

  onModuleInit() {
    this.registry.register({
      name: 'eligibility_intelligence',
      task: 'assess_all',
      description: 'Evaluates all active opportunities against the approved profile using structured rules and records matches.',
      input: z.object({ opportunityIds: z.array(z.string()).optional() }),
      output: z.object({ summary: z.string(), assessed: z.number(), eligible: z.number(), potential: z.number(), newMatches: z.number() }),
      scopes: [...SCOPES.required],
      optionalScopes: [...SCOPES.optional],
      background: true,
      maxAttempts: 3,
      failureHandling: 'Retries transient database errors. Fails without retry if academic qualification access is not granted.',
      handler: async (ctx, input) => this.assessAll(ctx.userId!, await ctx.profile(), input.opportunityIds),
    });
    this.registry.register({
      name: 'eligibility_intelligence',
      task: 'assess_one',
      description: 'Detailed eligibility assessment of one opportunity, with optional AI semantic review of alignment.',
      input: z.object({ opportunityId: z.string(), semantic: z.boolean().default(true) }),
      output: z.object({ summary: z.string(), outcome: z.string(), assessmentId: z.string() }),
      scopes: [...SCOPES.required],
      optionalScopes: [...SCOPES.optional],
      maxAttempts: 2,
      failureHandling: 'AI semantic review failures are recorded on the assessment; the rule-based outcome is still saved.',
      handler: async (ctx, input) => this.assessOne(ctx.userId!, await ctx.profile(), input.opportunityId, input.semantic),
    });
  }

  private async rulesFor(opportunityIds: unknown[]) {
    const rows = await this.db.eligibilityRules.find({ opportunityId: { $in: opportunityIds } }).lean();
    return new Map(rows.map((r) => [String(r.opportunityId), { rules: (r.rules ?? []) as Rule[], version: r.rulesVersion }]));
  }

  private async profileEmbedding(profile: ScopedProfile): Promise<number[] | undefined> {
    if (!this.ai.isConfigured()) return undefined;
    const text = [
      ...(profile.researchInterests ?? []).map((r: any) => r.topic),
      ...(profile.education ?? []).map((e: any) => `${e.degreeName ?? ''} ${e.subject ?? ''}`),
      ...(((profile.goals as any)?.targetDisciplines as string[]) ?? []),
    ].join('; ');
    if (!text.trim()) return undefined;
    try {
      return (await this.ai.embed([text]))[0];
    } catch (e) {
      this.logger.warn(`Embedding failed: ${(e as Error).message}`);
      return undefined;
    }
  }

  private async persist(userId: string, opp: any, profile: ScopedProfile, rules: Rule[], rulesVersion: number | undefined, embedding?: number[]) {
    const result = evaluateEligibility(profile, opp, rules);
    const similarity = embedding && opp.embedding?.length ? cosine(embedding, opp.embedding) : undefined;
    const { relevance, factors } = scoreRelevance(profile, opp, similarity);
    const eligibilityScore = eligibilityPercent(result, factors);
    const evidence = opp.sourceUrl ? [{ url: opp.sourceUrl, excerpt: (opp.eligibilityText ?? '').slice(0, 500) }] : [];
    const assessment = await this.db.assessments.findOneAndUpdate(
      { userId: oid(userId), opportunityId: opp._id },
      { $set: { ...result, eligibilityScore, officialEvidence: evidence, profileVersion: profile.profileVersion, rulesVersion } },
      { upsert: true, returnDocument: 'after' },
    );
    const prior = await this.db.matches.findOne({ userId: oid(userId), opportunityId: opp._id }).lean();
    await this.db.matches.updateOne(
      { userId: oid(userId), opportunityId: opp._id },
      { $set: { relevance, relevanceFactors: factors, eligibilityOutcome: result.outcome, eligibilityScore }, $setOnInsert: { status: 'new' } },
      { upsert: true },
    );
    return { assessment, relevance, isNew: !prior, outcome: result.outcome };
  }

  async assessAll(userId: string, profile: ScopedProfile, opportunityIds?: string[]) {
    const goals = (profile.goals as any) ?? {};
    const filter: Record<string, unknown> = { duplicateOf: null, status: { $in: ['open', 'forecasted', 'unknown'] } };
    if (opportunityIds?.length) filter._id = { $in: opportunityIds.map(oid) };
    else if (goals.targetDegreeLevels?.length) filter.$or = [{ degreeLevels: { $in: goals.targetDegreeLevels } }, { degreeLevels: { $size: 0 } }];
    const opps = await this.db.opportunities.find(filter).select('+embedding').sort({ deadline: 1 }).limit(2000).lean();
    const rules = await this.rulesFor(opps.map((o) => o._id));
    const embedding = await this.profileEmbedding(profile);
    const user = await this.db.users.findById(userId, { notificationPrefs: 1 }).lean();
    const minRelevance = user?.notificationPrefs?.minRelevance ?? 55;
    let eligible = 0;
    let potential = 0;
    const fresh: { title: string; id: string; relevance: number }[] = [];
    for (const opp of opps) {
      const r = rules.get(String(opp._id));
      const res = await this.persist(userId, opp, profile, r?.rules ?? [], r?.version, embedding);
      if (res.outcome === 'eligible') eligible++;
      if (res.outcome === 'potentially_eligible') potential++;
      if (res.isNew && ['eligible', 'potentially_eligible'].includes(res.outcome) && res.relevance >= minRelevance) {
        fresh.push({ title: opp.title, id: String(opp._id), relevance: res.relevance });
      }
    }
    for (const m of fresh.sort((a, b) => b.relevance - a.relevance).slice(0, 5)) {
      await this.notifications.notify(userId, {
        type: 'new_match',
        title: `New funding match: ${m.title.slice(0, 120)}`,
        body: `Relevance ${m.relevance}/100. Review eligibility details and decide whether to shortlist.`,
        link: `/opportunities/${m.id}`,
        dedupeKey: `new_match:${m.id}`,
      });
    }
    await this.db.matches.updateMany({ userId: oid(userId), opportunityId: { $in: fresh.map((f) => oid(f.id)) } }, { $set: { notifiedAt: new Date() } });
    return { summary: `Assessed ${opps.length} opportunities: ${eligible} eligible, ${potential} potentially eligible, ${fresh.length} new relevant matches`, assessed: opps.length, eligible, potential, newMatches: fresh.length };
  }

  async assessOne(userId: string, profile: ScopedProfile, opportunityId: string, semantic: boolean) {
    const opp = await this.db.opportunities.findById(opportunityId).select('+embedding').lean();
    if (!opp) throw new NotFoundException('Opportunity not found');
    const r = (await this.rulesFor([opp._id])).get(String(opp._id));
    const { assessment, outcome } = await this.persist(userId, opp, profile, r?.rules ?? [], r?.version, await this.profileEmbedding(profile));
    if (semantic && this.ai.isConfigured()) {
      try {
        const review = await this.ai.structured({
          name: 'eligibility_semantic_review',
          schema: SemanticReview,
          system: `You are the Eligibility Intelligence Agent. Assess how well an applicant's APPROVED profile aligns with an opportunity's official criteria.
You must not change hard rule outcomes and must not guess missing facts. Flag concerns only where official criteria and the profile genuinely conflict or are unclear.`,
          user: `APPLICANT PROFILE (approved, JSON):\n${JSON.stringify(stripIds(profile)).slice(0, 15000)}\n\n${fenceUntrusted('OPPORTUNITY', `${opp.title}\n${opp.eligibilityText ?? ''}\n${opp.academicRequirements ?? ''}\n${(opp.selectionCriteria ?? []).join('\n')}`, 15000)}`,
        });
        assessment.set({
          semantic: { used: true, relevance: { strong: 90, moderate: 65, weak: 35, unclear: 50 }[review.alignment], rationale: review.rationale },
          uncertain: [...assessment.uncertain, ...review.concerns.map((c) => ({ rule: 'semantic', requirement: c.requirement, detail: c.concern }))],
        });
        if (review.concerns.length && assessment.outcome === 'eligible') assessment.set({ outcome: 'potentially_eligible', nextAction: 'Review the concerns raised against the official guidance before applying.' });
      } catch (e) {
        assessment.set({ semantic: { used: false, error: (e as Error).message.slice(0, 300) } });
      }
      await assessment.save();
    }
    return { summary: `${opp.title.slice(0, 80)}: ${assessment.outcome ?? outcome}`, outcome: assessment.outcome ?? outcome, assessmentId: String(assessment._id) };
  }
}

function stripIds(p: ScopedProfile) {
  return JSON.parse(JSON.stringify(p, (k, v) => (k === '_id' || k === 'userId' || k === 'email' ? undefined : v)));
}
