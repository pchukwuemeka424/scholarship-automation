import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { z } from 'zod';
import { env } from '../../config/env';
import { Db } from '../../database/database.service';
import { oid } from '../../common/http';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.module';
import { AgentRegistry, type AgentName } from '../orchestrator/agent-registry';
import { OrchestratorService } from '../orchestrator/orchestrator.service';
import type { ScopedProfile } from '../privacy/permission-gateway.service';
import { ApplicationsService, DocumentType } from './applications.service';
import { documentTypesFor } from './documents';

export interface CandidateMatch {
  opportunityId: string;
  eligibilityOutcome: string;
  relevanceScore: number;
  /** Topic factor (0-1) from relevance scoring; level/timing alone must not qualify a match. */
  topicFit?: number;
  status?: string;
}

export function selectTopMatchesForAutopilot(
  matches: CandidateMatch[],
  existingOpportunityIds: Set<string>,
  opts: { minRelevance: number; maxPerRun: number; minTopicFit?: number },
): CandidateMatch[] {
  const rankOutcome = (o: string) => (o === 'eligible' ? 2 : o === 'potentially_eligible' ? 1 : 0);
  return matches
    .filter(
      (m) =>
        (m.eligibilityOutcome === 'eligible' || m.eligibilityOutcome === 'potentially_eligible') &&
        m.status !== 'dismissed' &&
        m.relevanceScore >= opts.minRelevance &&
        (m.topicFit === undefined || m.topicFit >= (opts.minTopicFit ?? 0)) &&
        !existingOpportunityIds.has(m.opportunityId),
    )
    .sort((a, b) => rankOutcome(b.eligibilityOutcome) - rankOutcome(a.eligibilityOutcome) || b.relevanceScore - a.relevanceScore)
    .slice(0, Math.max(0, opts.maxPerRun));
}

const AutopilotInput = z.object({
  minRelevance: z.number().min(0).max(100).optional(),
  maxPerRun: z.number().int().min(1).max(10).optional(),
});

const CycleInput = z.object({ mode: z.enum(['scheduled', 'manual']).default('scheduled') });

type CycleStep = { agent: AgentName; task: string; input?: Record<string, unknown>; when?: (userId: string) => Promise<boolean> };

@Injectable()
export class AutopilotService implements OnModuleInit {
  private readonly logger = new Logger('AutopilotPrep');

  constructor(
    private readonly db: Db,
    private readonly registry: AgentRegistry,
    private readonly apps: ApplicationsService,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
    private readonly orchestrator: OrchestratorService,
  ) {}

  onModuleInit() {
    this.registry.register({
      name: 'autopilot_prep',
      task: 'prepare_top_matches',
      description: 'Automatically shortlists top eligible opportunities, creates draft applications, generates tailored documents, runs quality checks, and queues them for user approval.',
      input: AutopilotInput,
      output: z.object({
        summary: z.string(),
        prepared: z.number(),
        documentsGenerated: z.number(),
        applicationIds: z.array(z.string()),
      }),
      scopes: ['personal_information', 'academic_qualifications'],
      optionalScopes: ['research_publications', 'research_interests', 'employment_history', 'skills_achievements', 'applications'],
      background: true,
      maxAttempts: 2,
      failureHandling: 'Each application is prepared independently; AI drafting failures still preserve the deterministic academic CV.',
      handler: async (ctx, input) => this.prepareTopMatches(ctx.userId!, await ctx.profile(), input),
    });
    this.registry.register({
      name: 'autopilot_prep',
      task: 'full_cycle',
      description: 'Runs the funding-winning pipeline in order: eligibility, gap analysis, research matching, win-probability scoring, application preparation and strategy.',
      input: CycleInput,
      output: z.object({
        summary: z.string(),
        steps: z.array(z.object({ step: z.string(), status: z.enum(['succeeded', 'failed', 'skipped']), detail: z.string() })),
      }),
      scopes: ['academic_qualifications'],
      background: true,
      maxAttempts: 1,
      failureHandling: 'Each step runs independently; a failed or unpermitted step is recorded and the cycle continues.',
      handler: async (ctx, input) => this.fullCycle(ctx.userId!, input.mode),
    });
  }

  /** Steps run sequentially so later agents see the results of earlier ones (e.g. autopilot uses fresh eligibility). */
  async fullCycle(userId: string, mode: 'scheduled' | 'manual') {
    const hasShortlist = async (u: string) => Boolean(await this.db.matches.exists({ userId: oid(u), status: 'shortlisted' }));
    const steps: CycleStep[] = [
      { agent: 'eligibility_intelligence', task: 'assess_all' },
      ...(mode === 'manual'
        ? ([
            { agent: 'cv_gap_analysis', task: 'analyse' },
            { agent: 'research_matching', task: 'refresh' },
            { agent: 'research_matching', task: 'verify_publications' },
          ] as CycleStep[])
        : []),
      { agent: 'competitiveness_coach', task: 'assess' },
      { agent: 'autopilot_prep', task: 'prepare_top_matches' },
      { agent: 'funding_strategy', task: 'build', when: hasShortlist },
    ];
    const results: { step: string; status: 'succeeded' | 'failed' | 'skipped'; detail: string }[] = [];
    for (const s of steps) {
      const step = `${s.agent}:${s.task}`;
      if (s.when && !(await s.when(userId))) {
        results.push({ step, status: 'skipped', detail: 'Not applicable yet' });
        continue;
      }
      try {
        const out = await this.orchestrator.run<{ summary?: string }>({ agent: s.agent, task: s.task, userId, input: s.input ?? {}, trigger: mode === 'manual' ? 'system' : 'schedule' });
        results.push({ step, status: 'succeeded', detail: String(out?.summary ?? 'Done').slice(0, 300) });
      } catch (e) {
        const msg = (e as Error).message;
        results.push({ step, status: /permission|consent|scope/i.test(msg) ? 'skipped' : 'failed', detail: msg.slice(0, 300) });
      }
    }
    const ok = results.filter((r) => r.status === 'succeeded').length;
    return { summary: `Autopilot cycle: ${ok}/${results.length} step(s) succeeded`, steps: results };
  }

  async prepareTopMatches(userId: string, profile: ScopedProfile, input: z.infer<typeof AutopilotInput> = {}) {
    const uid = oid(userId);
    const minRelevance = input.minRelevance ?? env().AUTOPILOT_MIN_RELEVANCE;
    const maxPerRun = input.maxPerRun ?? env().AUTOPILOT_MAX_APPS_PER_RUN;

    const [rawMatches, existingApps] = await Promise.all([
      this.db.matches
        .find({ userId: uid, eligibilityOutcome: { $in: ['eligible', 'potentially_eligible'] }, status: { $ne: 'dismissed' } }, { opportunityId: 1, eligibilityOutcome: 1, relevance: 1, relevanceFactors: 1, status: 1 })
        .sort({ relevance: -1 })
        .limit(50)
        .lean(),
      this.db.applications.find({ userId: uid }, { opportunityId: 1 }).lean(),
    ]);

    const existingSet = new Set(existingApps.map((a: any) => String(a.opportunityId)));
    const selected = selectTopMatchesForAutopilot(
      rawMatches.map((m: any) => ({
        opportunityId: String(m.opportunityId),
        eligibilityOutcome: m.eligibilityOutcome,
        relevanceScore: Number(m.relevance ?? 0),
        topicFit: (m.relevanceFactors ?? []).find((f: { factor: string }) => f.factor === 'topic')?.score,
        status: m.status,
      })),
      existingSet,
      { minRelevance, maxPerRun, minTopicFit: env().AUTOPILOT_MIN_TOPIC_FIT },
    );

    if (!selected.length) {
      return {
        summary: `No new eligible matches with relevance >= ${minRelevance}% and strong topic fit to prepare.`,
        prepared: 0,
        documentsGenerated: 0,
        applicationIds: [],
      };
    }

    const applicationIds: string[] = [];
    let documentsGenerated = 0;

    for (const match of selected) {
      try {
        const appDoc = await this.apps.create(userId, match.opportunityId);
        const appId = String(appDoc._id ?? appDoc.id);
        await this.db.matches.updateOne({ userId: uid, opportunityId: oid(match.opportunityId) }, { $set: { status: 'shortlisted' } });
        applicationIds.push(appId);

        const opp = await this.db.opportunities.findById(match.opportunityId, { title: 1, requiredDocuments: 1 }).lean();
        const docTypes = documentTypesFor(opp?.requiredDocuments ?? []).slice(0, 3) as DocumentType[];

        for (const type of docTypes) {
          try {
            await this.apps.generateDocument(userId, profile, { applicationId: appId, type });
            documentsGenerated++;
          } catch (e) {
            this.logger.warn(`Autopilot doc ${type} for app ${appId} skipped: ${(e as Error).message}`);
          }
        }

        await this.apps.qualityReview(userId, profile, appId).catch((e: Error) => this.logger.warn(`Autopilot qualityReview skipped: ${e.message}`));

        await this.db.applications.updateOne(
          { _id: oid(appId), userId: uid, status: 'preparation_in_progress' },
          { $set: { status: 'awaiting_approval' } },
        );

        await this.notifications.notify(userId, {
          type: 'approval_required',
          title: `Application prepared for your review: ${opp?.title ?? 'Funding opportunity'}`,
          body: `Autopilot shortlisted this match (${match.relevanceScore}% relevance), generated draft documents, and ran quality checks. Review and approve before submission.`,
          link: `/applications/${appId}`,
          dedupeKey: `autopilot:app:${appId}`,
        });
      } catch (e) {
        this.logger.warn(`Autopilot failed for opportunity ${match.opportunityId}: ${(e as Error).message}`);
      }
    }

    await this.audit.log({
      userId,
      actor: 'agent:autopilot_prep',
      action: 'autopilot.applications_prepared',
      metadata: { minRelevance, maxPerRun, prepared: applicationIds.length, documentsGenerated, applicationIds },
    });

    return {
      summary: `Prepared ${applicationIds.length} application(s) with ${documentsGenerated} draft document(s), now awaiting your approval.`,
      prepared: applicationIds.length,
      documentsGenerated,
      applicationIds,
    };
  }
}
