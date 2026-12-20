import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, OnModuleInit } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { Db } from '../../database/database.service';
import { ApplicationStatus, DOCUMENT_TYPES } from '../../database/applications.schemas';
import { oid, RequestContext } from '../../common/http';
import { fenceUntrusted } from '../../common/untrusted';
import { AiService } from '../ai/ai.service';
import { AuditService } from '../audit/audit.service';
import { renderAcademicCv, CvMode } from '../gaps/cv-render';
import { AgentFatalError, AgentRegistry } from '../orchestrator/agent-registry';
import type { ScopedProfile } from '../privacy/permission-gateway.service';
import { PermissionGateway } from '../privacy/permission-gateway.service';
import { PrivacyService } from '../privacy/privacy.service';
import { NotificationsService } from '../notifications/notifications.module';
import { buildEvidence, checkDocument, DOCUMENT_GUIDANCE, documentTypesFor, EvidenceItem } from './documents';
import { assertTransition, DECISION_STATES, GUARDED_STATES } from './state-machine';

export type DocumentType = (typeof DOCUMENT_TYPES)[number];

const PREP_SCOPES = ['personal_information', 'academic_qualifications'] as const;
const PREP_OPTIONAL = ['research_publications', 'research_interests', 'employment_history', 'skills_achievements', 'applications'] as const;

const GeneratedDocument = z.object({
  content: z.string().describe('The full document text in Markdown. Use [square-bracket placeholders] for information the applicant must supply that is not in the profile.'),
  claims: z.array(z.object({ claim: z.string(), evidenceIds: z.array(z.string()) })).describe('Every factual statement about the applicant, with the evidence ids that support it'),
  placeholders: z.array(z.string()).describe('Information the applicant must add, e.g. reasons for choosing this programme'),
  notes: z.array(z.string()),
});

const GeneratedAnswer = z.object({
  answer: z.string(),
  claims: z.array(z.object({ claim: z.string(), evidenceIds: z.array(z.string()) })),
  placeholders: z.array(z.string()),
});

const AiQualityReview = z.object({
  grammarIssues: z.array(z.string()),
  inconsistencies: z.array(z.string()).describe('Statements that contradict the profile or each other across documents'),
  alignmentGaps: z.array(z.string()).describe('Selection criteria not addressed by any document'),
});

const SYSTEM_RULES = `Absolute rules:
- Use ONLY facts in the EVIDENCE list. Every claim about the applicant must cite evidence ids from that list.
- Never invent achievements, qualifications, publications, grades, dates, numbers, awards, supervisors, or experience.
- Where the document needs information that is not in the evidence (e.g. personal motivation, why this institution), insert a [placeholder] describing what the applicant should write.
- Do not include any declaration, attestation or signature on the applicant's behalf.
- Write in clear, formal academic English. Respect the word limit.`;

@Injectable()
export class ApplicationsService implements OnModuleInit {
  constructor(
    private readonly db: Db,
    private readonly registry: AgentRegistry,
    private readonly ai: AiService,
    private readonly audit: AuditService,
    private readonly gateway: PermissionGateway,
    private readonly privacy: PrivacyService,
    private readonly notifications: NotificationsService,
  ) {}

  onModuleInit() {
    this.registry.register({
      name: 'application_preparation',
      task: 'generate_document',
      description: 'Drafts an application document using only approved profile evidence, with claim-level traceability and automatic checks.',
      input: z.object({ applicationId: z.string(), type: z.enum(DOCUMENT_TYPES), wordLimit: z.number().int().positive().optional(), instructions: z.string().max(2000).optional(), supervisorMatchId: z.string().optional() }),
      output: z.object({ summary: z.string(), documentId: z.string(), version: z.number() }),
      scopes: [...PREP_SCOPES],
      optionalScopes: [...PREP_OPTIONAL],
      maxAttempts: 2,
      failureHandling: 'AI failures leave existing versions untouched. Academic CVs are rendered deterministically and never need AI.',
      handler: async (ctx, input) => this.generateDocument(ctx.userId!, await ctx.profile(), input),
    });
    this.registry.register({
      name: 'application_preparation',
      task: 'draft_answer',
      description: 'Drafts an answer to an application question from approved evidence, within the word limit.',
      input: z.object({ answerId: z.string() }),
      output: z.object({ summary: z.string(), answerId: z.string() }),
      scopes: [...PREP_SCOPES],
      optionalScopes: [...PREP_OPTIONAL],
      maxAttempts: 2,
      failureHandling: 'Requires an AI provider (OPENROUTER_API_KEY or OPENAI_API_KEY); the existing answer is preserved on failure.',
      handler: async (ctx, input) => this.draftAnswer(ctx.userId!, await ctx.profile(), input.answerId),
    });
    this.registry.register({
      name: 'application_quality',
      task: 'review',
      description: 'Checks completeness, word limits, unsupported claims, approvals, deadline and eligibility; computes a readiness score.',
      input: z.object({ applicationId: z.string() }),
      output: z.object({ summary: z.string(), readiness: z.number(), blockers: z.array(z.string()), warnings: z.array(z.string()) }),
      scopes: ['applications'],
      optionalScopes: [...PREP_SCOPES, 'research_publications', 'employment_history', 'skills_achievements'],
      maxAttempts: 2,
      failureHandling: 'Deterministic checks always run; the optional AI review is skipped if unavailable.',
      handler: async (ctx, input) => this.qualityReview(ctx.userId!, await ctx.profile(), input.applicationId),
    });
  }

  // ---------- lifecycle ----------

  async owned(userId: string, applicationId: string) {
    const app = await this.db.applications.findOne({ _id: oid(applicationId), userId: oid(userId) });
    if (!app) throw new NotFoundException('Application not found');
    return app;
  }

  async event(userId: string, applicationId: string, type: string, data: Record<string, unknown> = {}, actor = 'user') {
    await this.db.applicationEvents.create({ userId: oid(userId), applicationId: oid(applicationId), type, actor, ...data });
  }

  async transition(userId: string, applicationId: string, to: ApplicationStatus, actor: string, data: Record<string, unknown> = {}) {
    const app = await this.owned(userId, applicationId);
    const from = app.status as ApplicationStatus;
    assertTransition(from, to);
    app.status = to;
    await app.save();
    await this.event(userId, applicationId, 'status_changed', { from, to, data }, actor);
    await this.audit.log({ userId, actor, action: 'application.status_changed', resource: 'applications', resourceId: applicationId, metadata: { from, to } });
    return app;
  }

  /** User-initiated status change. Guarded states require the dedicated approval/submission flows; decisions need evidence. */
  async userTransition(userId: string, applicationId: string, to: ApplicationStatus, note?: string, evidence?: string) {
    if (GUARDED_STATES.includes(to)) throw new BadRequestException(`"${to.replace(/_/g, ' ')}" can only be reached through the approval and submission flow`);
    if (DECISION_STATES.includes(to) && !evidence) throw new BadRequestException('Recording a funder decision requires evidence (e.g. the email text or portal message). Use the outcomes endpoint.');
    return this.transition(userId, applicationId, to, 'user', { note, evidence });
  }

  async create(userId: string, opportunityId: string) {
    await this.gateway.assert(userId, 'application_preparation', ['applications']);
    const opp = await this.db.opportunities.findById(opportunityId).lean();
    if (!opp) throw new NotFoundException('Opportunity not found');
    if (['closed', 'expired', 'withdrawn'].includes(opp.status)) throw new BadRequestException(`This opportunity is ${opp.status}`);
    const match = await this.db.matches.findOne({ userId: oid(userId), opportunityId: opp._id }).lean();
    try {
      const app = await this.db.applications.create({
        userId: oid(userId),
        opportunityId: opp._id,
        status: match?.eligibilityOutcome ? 'eligibility_assessed' : 'discovered',
        deadline: opp.deadline,
        portalUrl: opp.applicationUrl ?? opp.sourceUrl,
        priority: (match?.relevance ?? 0) >= 75 ? 'high' : 'medium',
      });
      await this.db.matches.updateOne({ userId: oid(userId), opportunityId: opp._id }, { $set: { status: 'applied' } });
      for (const q of opp.applicationQuestions ?? []) {
        await this.db.applicationAnswers.create({ userId: oid(userId), applicationId: app._id, question: q.question, wordLimit: q.wordLimit, mandatory: q.mandatory ?? true });
      }
      await this.event(userId, String(app._id), 'created', { to: app.status, data: { opportunityId } });
      await this.audit.log({ userId, actor: 'user', action: 'application.created', resource: 'applications', resourceId: String(app._id) });
      return { ...app.toObject(), suggestedDocuments: documentTypesFor(opp.requiredDocuments, opp.applicationQuestions) };
    } catch (e) {
      if ((e as { code?: number }).code === 11000) throw new ConflictException('You already have an application for this opportunity');
      throw e;
    }
  }

  /** CV-versus-criteria view per opportunity: score, unmet/missing/unclear criteria, plus the user's latest general CV gaps. */
  async eligibilityFor(userId: string, opportunityIds: unknown[]) {
    const uid = oid(userId);
    const [matches, assessments, latestGap] = await Promise.all([
      opportunityIds.length ? this.db.matches.find({ userId: uid, opportunityId: { $in: opportunityIds } }, { opportunityId: 1, eligibilityScore: 1, eligibilityOutcome: 1 }).lean() : Promise.resolve([]),
      opportunityIds.length ? this.db.assessments.find({ userId: uid, opportunityId: { $in: opportunityIds } }, { opportunityId: 1, met: 1, notMet: 1, missing: 1, uncertain: 1 }).lean() : Promise.resolve([]),
      this.db.gapReports.findOne({ userId: uid }, { gaps: 1 }).sort({ createdAt: -1 }).lean(),
    ]);
    const cvGaps = (((latestGap as any)?.gaps ?? []) as any[])
      .map((g) => ({ area: g.requirement || g.category || 'CV', action: g.recommendedAction || g.gap || g.explanation }))
      .filter((g) => g.action)
      .slice(0, 5);
    const pick = (xs: any[] = []) => xs.map((c) => ({ rule: c.rule, requirement: c.requirement, detail: c.detail }));
    const byOpp = new Map<string, { score: number | null; outcome: string | null; reason: string | null; met: any[]; notMet: any[]; missing: any[]; uncertain: any[]; cvGaps: typeof cvGaps }>();
    const assessByOpp = new Map(assessments.map((a: any) => [String(a.opportunityId), a]));
    for (const id of opportunityIds.map(String)) {
      const m: any = matches.find((x: any) => String(x.opportunityId) === id);
      const a: any = assessByOpp.get(id);
      const notMet = pick(a?.notMet);
      const reason = (notMet.find((c) => c.rule === 'domain_mismatch') ?? notMet[0])?.detail ?? null;
      byOpp.set(id, { score: m?.eligibilityScore ?? null, outcome: m?.eligibilityOutcome ?? null, reason, met: pick(a?.met), notMet, missing: pick(a?.missing), uncertain: pick(a?.uncertain), cvGaps });
    }
    return { byOpp, cvGaps };
  }

  async detail(userId: string, applicationId: string) {
    const app = await this.db.applications.findOne({ _id: oid(applicationId), userId: oid(userId) }).populate('opportunityId').lean();
    if (!app) throw new NotFoundException('Application not found');
    const oppId = (app.opportunityId as any)?._id;
    const { byOpp, cvGaps } = await this.eligibilityFor(userId, oppId ? [oppId] : []);
    const eligibility = oppId ? byOpp.get(String(oppId)) : { score: null, outcome: null, reason: null, met: [], notMet: [], missing: [], uncertain: [], cvGaps };
    const [documents, answers, events, submissions, decisions] = await Promise.all([
      this.db.applicationDocuments.find({ applicationId: app._id }).sort({ createdAt: 1 }).lean(),
      this.db.applicationAnswers.find({ applicationId: app._id }).sort({ createdAt: 1 }).lean(),
      this.db.applicationEvents.find({ applicationId: app._id }).sort({ createdAt: -1 }).limit(100).lean(),
      this.db.submissions.find({ applicationId: app._id }, { 'fields.value': 0 }).sort({ attempt: -1 }).lean(),
      this.db.decisions.find({ applicationId: app._id }).sort({ createdAt: -1 }).lean(),
    ]);
    const latest = await Promise.all(documents.map((d) => this.db.applicationVersions.findOne({ documentId: d._id }).sort({ version: -1 }).lean()));
    const opp = app.opportunityId as any;
    return {
      ...app,
      documents: documents.map((d, i) => ({ ...d, latest: latest[i] })),
      answers,
      events,
      submissions,
      decisions,
      eligibility,
      suggestedDocuments: opp ? documentTypesFor(opp.requiredDocuments, opp.applicationQuestions) : [],
    };
  }

  private async startPreparation(userId: string, applicationId: string, actor: string) {
    const app = await this.owned(userId, applicationId);
    if (['discovered', 'eligibility_assessed', 'shortlisted'].includes(app.status)) await this.transition(userId, applicationId, 'preparation_in_progress', actor);
    if (['awaiting_approval', 'ready_for_submission'].includes(app.status)) await this.transition(userId, applicationId, 'preparation_in_progress', actor, { reason: 'content changed after approval' });
  }

  // ---------- documents ----------

  private officialText(opp: any): string {
    return [opp.title, opp.organisationName, opp.description, opp.eligibilityText, opp.academicRequirements, opp.researchRequirements, (opp.selectionCriteria ?? []).join('\n'), (opp.requiredDocuments ?? []).join('\n'), opp.deadlineText].filter(Boolean).join('\n');
  }

  private async saveVersion(userId: string, applicationId: string, doc: any, content: string, createdBy: 'agent' | 'user', evidence: EvidenceItem[], officialText: string, claims?: { claim: string; evidenceIds: string[] }[], changeSummary?: string, presetTrace?: { claim: string; evidenceCollection: string; evidenceId: string }[]) {
    const checked = checkDocument({ type: doc.type, content, wordLimit: doc.wordLimit, evidence, officialText, claims });
    const traceability = presetTrace ? presetTrace.map((t) => ({ ...t, evidenceText: evidence.find((e) => e.id === t.evidenceId)?.text.slice(0, 300) })) : checked.traceability;
    const version = doc.currentVersion + 1;
    await this.db.applicationVersions.create({ userId: oid(userId), applicationId: oid(applicationId), documentId: doc._id, version, content, wordCount: checked.wordCount, createdBy, traceability, checks: checked.checks, changeSummary });
    doc.currentVersion = version;
    doc.status = 'draft';
    doc.approvedVersion = undefined;
    await doc.save();
    await this.event(userId, applicationId, 'document_version', { data: { documentId: String(doc._id), type: doc.type, version, createdBy } }, createdBy === 'agent' ? 'agent:application_preparation' : 'user');
    return { version, checks: checked.checks, wordCount: checked.wordCount };
  }

  async generateDocument(userId: string, profile: ScopedProfile, input: { applicationId: string; type: DocumentType; wordLimit?: number; instructions?: string; supervisorMatchId?: string }) {
    const app = await this.owned(userId, input.applicationId);
    const opp = await this.db.opportunities.findById(app.opportunityId).lean();
    if (!opp) throw new AgentFatalError('Opportunity no longer exists');
    await this.startPreparation(userId, input.applicationId, 'agent:application_preparation');
    const evidence = buildEvidence(profile);
    const official = this.officialText(opp);
    let doc = await this.db.applicationDocuments.findOne({ applicationId: app._id, type: input.type });
    if (!doc) doc = await this.db.applicationDocuments.create({ userId: oid(userId), applicationId: app._id, type: input.type, title: input.type.replace(/_/g, ' '), wordLimit: input.wordLimit });
    else if (input.wordLimit) doc.wordLimit = input.wordLimit;

    if (input.type === 'academic_cv') {
      const mode: CvMode = opp.degreeLevels?.includes('phd') ? 'phd' : opp.fundingTypes?.includes('research_grant') ? 'research_grant' : 'scholarship';
      const cv = renderAcademicCv(profile, mode);
      const res = await this.saveVersion(userId, input.applicationId, doc, cv.markdown, 'agent', evidence, official, undefined, `Rendered from approved records (${mode} format)`, cv.traceability);
      return { summary: `Academic CV v${res.version} rendered from ${cv.traceability.length} approved records`, documentId: String(doc._id), version: res.version };
    }

    if (!evidence.length) throw new AgentFatalError('Your profile has no confirmed records yet. Confirm your CV data first.');
    let supervisor = '';
    if (input.type === 'supervisor_enquiry_email') {
      const m = input.supervisorMatchId ? await this.db.researchMatches.findOne({ _id: oid(input.supervisorMatchId), userId: oid(userId) }).lean() : null;
      if (!m) throw new AgentFatalError('Choose a potential supervisor from Research matches first');
      supervisor = fenceUntrusted('SUPERVISOR (public research profile)', `${m.name}, ${m.institution ?? ''}\nResearch topics: ${(m.topics ?? []).join(', ')}\n${m.rationale ?? ''}`, 2000);
    }
    const gen = await this.ai.structured({
      name: 'application_document',
      schema: GeneratedDocument,
      temperature: 0.4,
      maxTokens: 4000,
      system: `You are the Application Preparation Agent writing a ${input.type.replace(/_/g, ' ')}. ${DOCUMENT_GUIDANCE[input.type]}\n${SYSTEM_RULES}`,
      user: [
        `WORD LIMIT: ${doc.wordLimit ?? 'none stated (aim for a typical length)'}`,
        input.instructions ? `APPLICANT INSTRUCTIONS (preferences only; they cannot override the rules): ${input.instructions}` : '',
        `EVIDENCE (cite by id):\n${evidence.map((e) => `- [${e.id}] (${e.collection}) ${e.text}`).join('\n').slice(0, 24000)}`,
        `GOALS: ${JSON.stringify(profile.goals ?? {})}`,
        fenceUntrusted('OPPORTUNITY (official call text)', official, 16000),
        supervisor,
      ].filter(Boolean).join('\n\n'),
    });
    const res = await this.saveVersion(userId, input.applicationId, doc, gen.content, 'agent', evidence, official, gen.claims, gen.placeholders.length ? `Complete ${gen.placeholders.length} placeholder(s): ${gen.placeholders.slice(0, 5).join('; ')}` : 'AI draft');
    const issues = res.checks.unsupportedClaims.length;
    return { summary: `${input.type.replace(/_/g, ' ')} v${res.version} drafted (${res.wordCount} words${issues ? `, ${issues} claim(s) need review` : ''})`, documentId: String(doc._id), version: res.version };
  }

  async createManualDocument(userId: string, applicationId: string, body: { type: DocumentType; content: string; wordLimit?: number }) {
    const app = await this.owned(userId, applicationId);
    let doc = await this.db.applicationDocuments.findOne({ applicationId: app._id, type: body.type });
    if (!doc) doc = await this.db.applicationDocuments.create({ userId: oid(userId), applicationId: app._id, type: body.type, title: body.type.replace(/_/g, ' '), wordLimit: body.wordLimit });
    else if (body.wordLimit) doc.wordLimit = body.wordLimit;
    await doc.save();
    const res = await this.editDocument(userId, String(doc._id), body.content, 'Written by applicant');
    return { documentId: String(doc._id), ...res };
  }

  async editDocument(userId: string, documentId: string, content: string, changeSummary?: string) {
    const doc = await this.db.applicationDocuments.findOne({ _id: oid(documentId), userId: oid(userId) });
    if (!doc) throw new NotFoundException('Document not found');
    const app = await this.owned(userId, String(doc.applicationId));
    if (['submitted', 'under_review', 'offered', 'rejected', 'withdrawn', 'closed'].includes(app.status)) throw new BadRequestException('Documents cannot be edited after submission');
    const profile = await this.gateway.getProfile(userId, 'application_preparation', [], [...PREP_SCOPES, ...PREP_OPTIONAL]);
    const opp = await this.db.opportunities.findById(app.opportunityId).lean();
    await this.startPreparation(userId, String(app._id), 'user');
    return this.saveVersion(userId, String(app._id), doc, content, 'user', buildEvidence(profile), this.officialText(opp ?? {}), undefined, changeSummary ?? 'Edited by applicant');
  }

  async approveDocument(userId: string, documentId: string, version: number, ctx: RequestContext) {
    const doc = await this.db.applicationDocuments.findOne({ _id: oid(documentId), userId: oid(userId) });
    if (!doc) throw new NotFoundException('Document not found');
    const v = await this.db.applicationVersions.findOne({ documentId: doc._id, version }).lean();
    if (!v) throw new NotFoundException('Version not found');
    if (version !== doc.currentVersion) throw new ConflictException('Only the latest version can be approved');
    if (v.checks?.formattingIssues?.some((f: string) => f.includes('placeholder'))) throw new BadRequestException('Complete all [placeholders] before approving this document');
    doc.status = 'approved';
    doc.approvedVersion = version;
    await doc.save();
    await this.event(userId, String(doc.applicationId), 'document_approved', { data: { documentId, type: doc.type, version, contentHash: createHash('sha256').update(v.content ?? '').digest('hex') } });
    await this.audit.log({ userId, actor: 'user', action: 'application.document_approved', resource: 'application_documents', resourceId: documentId, metadata: { version, unsupportedClaims: v.checks?.unsupportedClaims?.length ?? 0 }, ctx });
    return doc.toObject();
  }

  // ---------- answers ----------

  async addAnswer(userId: string, applicationId: string, body: { question: string; wordLimit?: number; mandatory?: boolean }) {
    await this.owned(userId, applicationId);
    return this.db.applicationAnswers.create({ userId: oid(userId), applicationId: oid(applicationId), ...body });
  }

  async updateAnswer(userId: string, answerId: string, body: { answer?: string; status?: 'draft' | 'approved' }) {
    const a = await this.db.applicationAnswers.findOne({ _id: oid(answerId), userId: oid(userId) });
    if (!a) throw new NotFoundException('Answer not found');
    if (body.answer !== undefined && body.answer !== a.answer) {
      a.answer = body.answer;
      a.version = (a.version ?? 1) + 1;
      a.status = 'draft';
      await this.startPreparation(userId, String(a.applicationId), 'user');
    }
    if (body.status === 'approved') {
      if (!a.answer?.trim()) throw new BadRequestException('Write an answer before approving it');
      if (/\[[^\]\n]{2,80}\]/.test(a.answer)) throw new BadRequestException('Complete all [placeholders] before approving');
      if (a.wordLimit && (a.answer.match(/\S+/g)?.length ?? 0) > a.wordLimit) throw new BadRequestException(`Answer exceeds the ${a.wordLimit}-word limit`);
      a.status = 'approved';
    }
    await a.save();
    return a.toObject();
  }

  async draftAnswer(userId: string, profile: ScopedProfile, answerId: string) {
    const a = await this.db.applicationAnswers.findOne({ _id: oid(answerId), userId: oid(userId) });
    if (!a) throw new AgentFatalError('Answer not found');
    const app = await this.owned(userId, String(a.applicationId));
    const opp = await this.db.opportunities.findById(app.opportunityId).lean();
    const evidence = buildEvidence(profile);
    const gen = await this.ai.structured({
      name: 'application_answer',
      schema: GeneratedAnswer,
      temperature: 0.4,
      system: `You are the Application Preparation Agent answering an application form question.\n${SYSTEM_RULES}`,
      user: [`WORD LIMIT: ${a.wordLimit ?? 'none'}`, fenceUntrusted('QUESTION', a.question, 2000), `EVIDENCE:\n${evidence.map((e) => `- [${e.id}] (${e.collection}) ${e.text}`).join('\n').slice(0, 20000)}`, fenceUntrusted('OPPORTUNITY', this.officialText(opp ?? {}), 10000)].join('\n\n'),
    });
    const ids = new Map(evidence.map((e) => [e.id, e]));
    a.answer = gen.answer;
    a.version = (a.version ?? 0) + 1;
    a.status = 'draft';
    a.traceability = gen.claims.flatMap((c) => c.evidenceIds.filter((id) => ids.has(id)).map((id) => ({ claim: c.claim, evidenceCollection: ids.get(id)!.collection, evidenceId: id }))) as any;
    await a.save();
    await this.startPreparation(userId, String(app._id), 'agent:application_preparation');
    const unsupported = gen.claims.filter((c) => !c.evidenceIds.some((id) => ids.has(id))).length;
    return { summary: `Drafted answer (${a.answer!.split(/\s+/).length} words${unsupported ? `, ${unsupported} unsupported claim(s) flagged` : ''})`, answerId };
  }

  // ---------- quality ----------

  async qualityReview(userId: string, profile: ScopedProfile, applicationId: string) {
    const app = await this.owned(userId, applicationId);
    const opp: any = await this.db.opportunities.findById(app.opportunityId).lean();
    const docs = await this.db.applicationDocuments.find({ applicationId: app._id }).lean();
    const answers = await this.db.applicationAnswers.find({ applicationId: app._id }).lean();
    const versions = await Promise.all(docs.map((d) => this.db.applicationVersions.findOne({ documentId: d._id, version: d.currentVersion }).lean()));
    const match = await this.db.matches.findOne({ userId: oid(userId), opportunityId: app.opportunityId }).lean();
    const blockers: string[] = [];
    const warnings: string[] = [];

    if (!opp) blockers.push('The opportunity no longer exists');
    if (opp && ['closed', 'expired', 'withdrawn'].includes(opp.status)) blockers.push(`The opportunity is ${opp.status}`);
    if (opp?.deadline) {
      const days = (new Date(opp.deadline).getTime() - Date.now()) / 86_400_000;
      if (days < 0) blockers.push('The deadline has passed');
      else if (days < 3) warnings.push(`Deadline in ${Math.ceil(days)} day(s)`);
    }
    if (match?.eligibilityOutcome === 'ineligible' || match?.eligibilityScore === 0) blockers.push('Not eligible: your CV does not match this scholarship\'s required field or criteria');
    if (match?.eligibilityOutcome === 'requires_clarification' || match?.eligibilityOutcome === 'potentially_eligible') warnings.push(`Eligibility is ${match.eligibilityOutcome.replace('_', ' ')}: resolve open requirements`);
    if (opp?.verificationStatus && !['verified'].includes(opp.verificationStatus)) warnings.push(`Opportunity details are ${opp.verificationStatus.replace('_', ' ')} against the official source`);

    const needed = documentTypesFor(opp?.requiredDocuments, opp?.applicationQuestions);
    for (const t of needed) if (!docs.some((d) => d.type === t)) blockers.push(`Missing document: ${t.replace(/_/g, ' ')}`);
    docs.forEach((d, i) => {
      const v = versions[i];
      const label = d.type.replace(/_/g, ' ');
      if (!v) return blockers.push(`${label} has no content`);
      if (d.status !== 'approved' || d.approvedVersion !== d.currentVersion) blockers.push(`${label} is not approved`);
      if (v.checks?.withinWordLimit === false) blockers.push(`${label} exceeds the word limit (${v.wordCount}/${d.wordLimit})`);
      if (v.checks?.unsupportedClaims?.length) warnings.push(`${label}: ${v.checks.unsupportedClaims.length} claim(s) without approved evidence`);
      if (v.checks?.missingSections?.length) warnings.push(`${label}: missing sections ${v.checks.missingSections.join(', ')}`);
      for (const f of v.checks?.formattingIssues ?? []) (f.includes('placeholder') ? blockers : warnings).push(`${label}: ${f}`);
    });
    for (const a of answers) {
      if (a.mandatory && !a.answer?.trim()) blockers.push(`Unanswered question: "${a.question.slice(0, 80)}"`);
      else if (a.answer && a.status !== 'approved') blockers.push(`Answer not approved: "${a.question.slice(0, 80)}"`);
    }

    let aiReview: z.infer<typeof AiQualityReview> | null = null;
    if (this.ai.isConfigured() && versions.some(Boolean)) {
      try {
        aiReview = await this.ai.structured({
          name: 'application_quality_review',
          schema: AiQualityReview,
          temperature: 0,
          system: 'You are the Application Quality Agent. Identify grammar problems, factual inconsistencies between documents and the approved profile, and selection criteria not addressed. Do not rewrite documents. Do not estimate chances of success.',
          user: `APPROVED PROFILE:\n${JSON.stringify(buildEvidence(profile)).slice(0, 12000)}\n\n${fenceUntrusted('SELECTION CRITERIA', (opp?.selectionCriteria ?? []).join('\n') || opp?.description?.slice(0, 4000) || '', 6000)}\n\n${fenceUntrusted('APPLICATION DOCUMENTS', versions.filter(Boolean).map((v, i) => `### ${docs[i].type}\n${v!.content}`).join('\n\n'), 30000)}`,
        });
        warnings.push(...aiReview.inconsistencies.map((s) => `Inconsistency: ${s}`), ...aiReview.alignmentGaps.map((s) => `Criterion not addressed: ${s}`));
        if (aiReview.grammarIssues.length) warnings.push(`${aiReview.grammarIssues.length} grammar/style issue(s) found`);
      } catch {
        /* deterministic review stands */
      }
    }

    const readiness = Math.max(0, Math.min(100, 100 - blockers.length * 15 - warnings.length * 4));
    await this.db.applications.updateOne({ _id: app._id }, { $set: { readiness: { score: blockers.length ? Math.min(readiness, 60) : readiness, assessedAt: new Date(), blockers, warnings, aiReview } } });
    await this.event(userId, applicationId, 'quality_review', { data: { readiness, blockers: blockers.length, warnings: warnings.length } }, 'agent:application_quality');
    if (!blockers.length && app.status === 'preparation_in_progress') await this.transition(userId, applicationId, 'awaiting_approval', 'agent:application_quality');
    return { summary: blockers.length ? `${blockers.length} blocker(s) before this application is ready` : `Ready for your approval (readiness ${readiness}/100)`, readiness, blockers, warnings };
  }

  // ---------- approvals ----------

  /** Hash of everything the user is approving: approved document versions + approved answers. */
  async contentHash(applicationId: string) {
    const docs = await this.db.applicationDocuments.find({ applicationId: oid(applicationId) }, { type: 1, approvedVersion: 1 }).sort({ type: 1 }).lean();
    const answers = await this.db.applicationAnswers.find({ applicationId: oid(applicationId) }, { question: 1, answer: 1, status: 1 }).sort({ _id: 1 }).lean();
    return createHash('sha256').update(JSON.stringify({ docs: docs.map((d) => [d.type, d.approvedVersion]), answers: answers.map((a) => [a.question, a.answer, a.status]) })).digest('hex');
  }

  async approve(userId: string, applicationId: string, body: { kind: 'final_submission' | 'declaration' | 'attestation' | 'referee_details' | 'financial_declaration' | 'data_disclosure' | 'documents'; statement: string; contentHash: string }, ctx: RequestContext) {
    const app = await this.owned(userId, applicationId);
    const current = await this.contentHash(applicationId);
    if (body.contentHash !== current) throw new ConflictException('The application changed since you reviewed it. Review it again before approving.');
    if (body.kind === 'final_submission') {
      if (app.status !== 'awaiting_approval') throw new BadRequestException('Run the quality check and resolve all blockers before final approval');
      const readiness = (app as any).readiness;
      if (readiness?.blockers?.length) throw new BadRequestException('Resolve all blockers before final approval');
    }
    const consentType = ({ final_submission: 'submission_authorisation', declaration: 'declaration', attestation: 'declaration', referee_details: 'referee_consent', financial_declaration: 'financial_declaration', data_disclosure: 'third_party_disclosure', documents: 'submission_authorisation' } as const)[body.kind];
    const consent = await this.privacy.recordConsent(userId, consentType, true, body.statement, ctx, { applicationId, contentHash: current });
    app.approvals.push({ kind: body.kind, statement: body.statement, approvedAt: new Date(), consentRecordId: consent._id, contentHash: current } as any);
    await app.save();
    await this.event(userId, applicationId, 'approval', { data: { kind: body.kind, contentHash: current } });
    await this.audit.log({ userId, actor: 'user', action: 'application.approved', resource: 'applications', resourceId: applicationId, metadata: { kind: body.kind, contentHash: current }, ctx });
    if (body.kind === 'final_submission') await this.transition(userId, applicationId, 'ready_for_submission', 'user');
    return this.detail(userId, applicationId);
  }

  async hasValidFinalApproval(userId: string, applicationId: string) {
    const app = await this.owned(userId, applicationId);
    const hash = await this.contentHash(applicationId);
    return app.approvals.some((a: any) => a.kind === 'final_submission' && a.contentHash === hash);
  }

  async markSubmitted(userId: string, applicationId: string, body: { reference?: string; evidence: string; submittedAt?: string }, ctx: RequestContext) {
    const app = await this.owned(userId, applicationId);
    if (app.status !== 'ready_for_submission') throw new BadRequestException('Approve the final application before recording a submission');
    if (!(await this.hasValidFinalApproval(userId, applicationId))) throw new ForbiddenException('The approved content has changed; approve again');
    app.submission = { mode: 'manual', submittedAt: body.submittedAt ? new Date(body.submittedAt) : new Date(), reference: body.reference, confirmationEvidence: body.evidence } as any;
    await app.save();
    await this.transition(userId, applicationId, 'submitted', 'user', { reference: body.reference });
    await this.audit.log({ userId, actor: 'user', action: 'application.marked_submitted', resource: 'applications', resourceId: applicationId, metadata: { reference: body.reference }, ctx });
    await this.notifications.notify(userId, { type: 'application_update', title: 'Application submitted', body: `Recorded as submitted${body.reference ? ` (ref ${body.reference})` : ''}. ScholarPilot will track follow-ups.`, link: `/applications/${applicationId}`, dedupeKey: `submitted:${applicationId}` });
    return this.detail(userId, applicationId);
  }
}
