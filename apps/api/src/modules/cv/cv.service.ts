import { BadRequestException, Injectable, Logger, NotFoundException, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { env } from '../../config/env';
import { Db } from '../../database/database.service';
import { oid, RequestContext } from '../../common/http';
import { fenceUntrusted, scanForInjection } from '../../common/untrusted';
import { AiNotConfiguredError, AiService } from '../ai/ai.service';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.module';
import { ActivityBus } from '../orchestrator/activity-bus';
import { AgentFatalError, AgentRegistry } from '../orchestrator/agent-registry';
import { OrchestratorService } from '../orchestrator/orchestrator.service';
import { PrivacyService } from '../privacy/privacy.service';
import { StorageService } from '../storage/storage.service';
import { CV_EXTRACTION_SYSTEM_PROMPT, CvExtraction, CvExtractionSchema } from './extraction.schema';
import { FileRejectedError, scanFile, sniffCvType } from './file-validation';
import { heuristicExtract, ParsedSection } from './heuristic-extractor';
import { normaliseExtraction } from './normaliser';
import { PROFILE_SECTIONS, ProfileSection, recordKey, SECTION_MODEL, toRecordFields } from './sections';
import { buildQuestions } from './questions';

interface ParserResponse {
  text: string;
  pages: number;
  used_ocr: boolean;
  characters: number;
  sections: ParsedSection[];
  warnings: string[];
  structural_findings: string[];
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JobDoc = any;

@Injectable()
export class CvService implements OnModuleInit {
  private readonly logger = new Logger('CvIntelligence');

  constructor(
    private readonly db: Db,
    private readonly storage: StorageService,
    private readonly ai: AiService,
    private readonly audit: AuditService,
    private readonly privacy: PrivacyService,
    private readonly orchestrator: OrchestratorService,
    private readonly registry: AgentRegistry,
    private readonly notifications: NotificationsService,
    private readonly bus: ActivityBus,
  ) {}

  onModuleInit() {
    this.registry.register({
      name: 'cv_intelligence',
      task: 'process_cv',
      description: 'Extracts text from an uploaded CV, runs structured extraction, normalises and validates the result, and stages records for user review.',
      input: z.object({ jobId: z.string() }),
      output: z.object({ summary: z.string(), method: z.enum(['ai', 'heuristic']), records: z.number(), confidence: z.number() }),
      scopes: [],
      maxAttempts: 2,
      failureHandling: 'Parser/network errors retry once with backoff. Rejected files and missing configuration fail immediately and the job is marked failed with a user-facing reason.',
      handler: async (ctx, input) => this.process(input.jobId, (m) => ctx.progress(m), ctx.finalAttempt),
    });
  }

  async upload(userId: string, file: Express.Multer.File | undefined, ctx: RequestContext) {
    if (!file) throw new BadRequestException('No file provided. Upload a PDF or DOCX CV in the "file" field.');
    if (file.size > env().CV_MAX_BYTES) throw new BadRequestException(`CV exceeds the ${Math.round(env().CV_MAX_BYTES / 1048576)}MB limit`);
    let mime: Awaited<ReturnType<typeof sniffCvType>>;
    try {
      mime = await sniffCvType(file.buffer, file.originalname);
    } catch (e) {
      await this.audit.log({ userId, actor: 'user', action: 'cv.upload_rejected', outcome: 'denied', metadata: { reason: (e as Error).message }, ctx });
      throw new BadRequestException((e as Error).message);
    }
    const scan = await scanFile(file.buffer, mime).catch((e) => {
      throw new ServiceUnavailableException(`Malware scan failed: ${(e as Error).message}`);
    });
    if (scan.status === 'rejected') {
      await this.audit.log({ userId, actor: 'system', action: 'cv.upload_rejected', outcome: 'denied', metadata: { findings: scan.findings }, ctx });
      throw new BadRequestException(`The file was rejected by security scanning (${scan.findings.join(', ')}). Please upload a plain PDF or DOCX without macros, scripts or embedded files.`);
    }

    const sha = createHash('sha256').update(file.buffer).digest('hex');
    const ext = mime === 'application/pdf' ? 'pdf' : 'docx';
    const key = `cv/${userId}/${Date.now()}-${sha.slice(0, 12)}.${ext}.enc`;
    const stored = await this.storage.put(key, file.buffer, mime);
    const user = await this.db.users.findById(userId, { dataRetention: 1 }).lean();
    const retentionDays = user?.dataRetention?.cvRetentionDays ?? env().CV_RETENTION_DAYS;

    await this.db.cvDocuments.updateMany({ userId: oid(userId), isCurrent: true }, { $set: { isCurrent: false } });
    const doc = await this.db.cvDocuments.create({
      userId: oid(userId),
      storageKey: stored.key,
      storageDriver: stored.driver,
      originalFilename: file.originalname.replace(/[^\w.\- ]/g, '_').slice(0, 200),
      mimeType: mime,
      sizeBytes: file.size,
      sha256: sha,
      scan: { ...scan, scannedAt: new Date() },
      retainUntil: new Date(Date.now() + retentionDays * 86_400_000),
    });
    const job = await this.db.cvJobs.create({
      userId: oid(userId),
      cvDocumentId: doc._id,
      status: 'queued',
      steps: [
        { step: 'validate', status: 'done', at: new Date(), detail: `${mime}, ${file.size} bytes` },
        { step: 'scan', status: 'done', at: new Date(), detail: `${scan.status} (${scan.engine})` },
      ],
    });
    await this.privacy.recordConsent(userId, 'cv_processing', true, 'Uploaded CV for automated extraction', ctx, { cvDocumentId: String(doc._id) });
    await this.db.users.updateOne({ _id: oid(userId) }, { $set: { 'onboarding.cvUploaded': true } });
    await this.audit.log({ userId, actor: 'user', action: 'cv.uploaded', resource: 'cv_documents', resourceId: String(doc._id), metadata: { scan: scan.status }, ctx });
    const task = await this.orchestrator.dispatch({
      agent: 'cv_intelligence',
      task: 'process_cv',
      userId,
      input: { jobId: String(job._id) },
      idempotencyKey: `cv_intelligence:process_cv:${job._id}`,
    });
    return { jobId: String(job._id), cvDocumentId: String(doc._id), taskId: task.taskId, status: job.status, scan: scan.status };
  }

  private async step(job: JobDoc, status: string, step: string, detail?: string) {
    job.set({ status });
    job.steps.push({ step, status: 'done', at: new Date(), detail });
    await job.save();
    await this.bus.publish({ userId: String(job.userId), type: 'cv_job', payload: { jobId: String(job._id), status, step, detail } });
  }

  async callParser(buf: Buffer, filename: string, mime: string): Promise<ParserResponse> {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(buf)], { type: mime }), filename);
    let res: Response;
    try {
      res = await fetch(`${env().CV_PARSER_URL}/parse`, {
        method: 'POST',
        body: form,
        headers: process.env.PARSER_TOKEN ? { 'x-parser-token': process.env.PARSER_TOKEN } : {},
        signal: AbortSignal.timeout(120_000),
      });
    } catch (e) {
      throw new Error(`CV parser service unreachable at ${env().CV_PARSER_URL}: ${(e as Error).message}`);
    }
    if (res.status === 422) {
      const body = (await res.json().catch(() => ({}))) as { detail?: string };
      throw new AgentFatalError(body.detail ?? 'The CV could not be parsed');
    }
    if (!res.ok) throw new Error(`CV parser returned HTTP ${res.status}`);
    return (await res.json()) as ParserResponse;
  }

  async process(jobId: string, progress: (m: string) => Promise<void> = async () => undefined, finalAttempt = true) {
    const job = await this.db.cvJobs.findById(jobId);
    if (!job) throw new AgentFatalError(`CV job ${jobId} not found`);
    const userId = String(job.userId);
    try {
      const doc = await this.db.cvDocuments.findById(job.cvDocumentId).lean();
      if (!doc || doc.deletedAt) throw new AgentFatalError('The CV file has been deleted');

      await this.step(job, 'extracting_text', 'extract_text');
      await progress('Extracting text from CV');
      const buf = await this.storage.get(doc.storageKey, doc.storageDriver);
      const parsed = await this.callParser(buf, doc.originalFilename ?? 'cv', doc.mimeType!);
      if (parsed.characters < 50) {
        throw new AgentFatalError(
          parsed.warnings.includes('scanned_pdf_ocr_unavailable')
            ? 'This CV appears to be a scanned image and OCR is unavailable. Please upload a text-based PDF or DOCX.'
            : 'Very little text could be extracted from this CV.',
        );
      }
      const injection = scanForInjection(parsed.text);
      job.set({
        textStats: { characters: parsed.characters, pages: parsed.pages, usedOcr: parsed.used_ocr, sections: parsed.sections.map((s) => s.key) },
        injectionFlags: injection.matches,
      });

      await this.step(job, 'ai_extraction', 'structured_extraction');
      await progress('Running structured information extraction');
      let extraction: CvExtraction;
      let method: 'ai' | 'heuristic' = 'heuristic';
      if (this.ai.isConfigured()) {
        try {
          extraction = await this.ai.structured({
            name: 'cv_extraction',
            schema: CvExtractionSchema,
            system: CV_EXTRACTION_SYSTEM_PROMPT,
            user: `Detected section headings: ${parsed.sections.map((s) => s.heading).join(', ') || 'none'}\n\n${fenceUntrusted('CV', parsed.text, 60_000)}`,
            maxTokens: 12_000,
          });
          method = 'ai';
        } catch (e) {
          if (e instanceof AiNotConfiguredError) throw e;
          this.logger.warn(`AI extraction failed, using rule-based extraction: ${(e as Error).message}`);
          job.steps.push({ step: 'ai_fallback', status: 'warning', at: new Date(), detail: `AI extraction failed (${(e as Error).message.slice(0, 200)}); used rule-based extraction` });
          extraction = heuristicExtract(parsed.text, parsed.sections);
        }
      } else {
        job.steps.push({ step: 'ai_unavailable', status: 'warning', at: new Date(), detail: 'No AI provider configured (OPENROUTER_API_KEY or OPENAI_API_KEY); used rule-based extraction (lower confidence)' });
        extraction = heuristicExtract(parsed.text, parsed.sections);
      }

      await this.step(job, 'normalising', 'normalise_validate');
      await progress('Normalising and validating extracted data');
      const norm = normaliseExtraction(extraction, parsed.text);
      const { created, duplicates } = await this.stageRecords(userId, String(doc._id), norm.extraction, method);

      job.set({
        method,
        extraction: norm.extraction,
        validationIssues: norm.issues,
        duplicates,
        missingFields: norm.missingFields,
        questions: buildQuestions(norm.missingFields),
        confidence: norm.confidence,
        completedAt: new Date(),
      });
      await this.step(job, 'awaiting_review', 'staged_for_review', `${created} records staged, ${duplicates.length} already in profile`);
      await this.db.academicProfiles.updateOne({ userId: oid(userId) }, { $set: { status: 'awaiting_confirmation' } });
      await this.notifications.notify(userId, {
        type: 'cv_processed',
        title: 'Your CV has been processed',
        body: `${created} items were extracted. Please review and confirm them.`,
        link: '/onboarding',
        dedupeKey: `cv_processed:${jobId}`,
      });
      await this.audit.log({ userId, actor: 'agent:cv_intelligence', action: 'cv.processed', resourceId: jobId, metadata: { method, created, confidence: norm.confidence } });
      return { summary: `Extracted ${created} records (${method}); awaiting your review`, method, records: created, confidence: norm.confidence };
    } catch (e) {
      const fatal = finalAttempt || e instanceof AgentFatalError || e instanceof AiNotConfiguredError;
      job.set({ status: fatal ? 'failed' : job.status, error: (e as Error).message });
      job.steps.push({ step: 'error', status: 'failed', at: new Date(), detail: (e as Error).message.slice(0, 500) });
      await job.save();
      if (fatal) await this.bus.publish({ userId, type: 'cv_job', payload: { jobId, status: 'failed', error: (e as Error).message } });
      throw e;
    }
  }

  /**
   * Stage extracted records as pending_review. Confirmed records are never overwritten:
   * identical ones are skipped, changed ones become proposals that supersede on confirmation.
   */
  async stageRecords(userId: string, cvDocumentId: string, ex: CvExtraction, method: 'ai' | 'heuristic') {
    const uid = oid(userId);
    let created = 0;
    const duplicates: { section: string; existingId: string; path: string }[] = [];
    for (const section of PROFILE_SECTIONS) {
      const model = this.db[SECTION_MODEL[section]] as unknown as Db['education'];
      await model.deleteMany({ userId: uid, status: 'pending_review', 'provenance.source': 'cv' });
      const confirmed = await model.find({ userId: uid, status: 'confirmed' }).lean();
      const byKey = new Map(confirmed.map((c) => [recordKey(section, c as Record<string, unknown>), c]));
      const items = (ex[section] ?? []) as Record<string, unknown>[];
      for (const [i, item] of items.entries()) {
        const fields = toRecordFields(section, item);
        const key = recordKey(section, fields);
        const existing = key ? byKey.get(key) : undefined;
        if (existing && sameContent(section, existing as Record<string, unknown>, fields)) {
          duplicates.push({ section, existingId: String(existing._id), path: `${section}[${i}]` });
          continue;
        }
        await model.create({
          ...fields,
          userId: uid,
          status: 'pending_review',
          supersedesId: existing?._id,
          provenance: {
            source: 'cv',
            sourceRef: String(item.sourceText ?? '').slice(0, 2000),
            cvDocumentId: oid(cvDocumentId),
            extractedAt: new Date(),
            extractionMethod: method,
            verificationStatus: 'unverified',
            confidence: Number(item.confidence ?? 0.5),
            userConfirmed: false,
          },
        });
        created++;
      }
    }
    return { created, duplicates };
  }

  async latestJob(userId: string) {
    const job = await this.db.cvJobs.findOne({ userId: oid(userId) }).sort({ createdAt: -1 }).lean();
    if (!job) return null;
    const doc = await this.db.cvDocuments.findById(job.cvDocumentId, { storageKey: 0 }).lean();
    return { ...job, extraction: undefined, cvDocument: doc && { ...doc, available: !doc.deletedAt } };
  }

  async extractedProfile(userId: string) {
    const job = await this.db.cvJobs.findOne({ userId: oid(userId), status: { $in: ['awaiting_review', 'confirmed'] } }).sort({ createdAt: -1 }).lean();
    if (!job) throw new NotFoundException('No processed CV found. Upload a CV first.');
    const uid = oid(userId);
    const sections: Record<string, unknown[]> = {};
    for (const section of PROFILE_SECTIONS) {
      const model = this.db[SECTION_MODEL[section]] as unknown as Db['education'];
      const pending = await model.find({ userId: uid, status: 'pending_review' }).lean();
      const supersededIds = pending.map((p) => p.supersedesId).filter(Boolean);
      const current = supersededIds.length ? await model.find({ _id: { $in: supersededIds } }).lean() : [];
      sections[section] = pending.map((p) => ({ ...p, id: String(p._id), currentConfirmed: current.find((c) => String(c._id) === String(p.supersedesId)) ?? null }));
    }
    const profile = await this.db.academicProfiles.findOne({ userId: uid }).lean();
    const ex = job.extraction as CvExtraction | undefined;
    return {
      jobId: String(job._id),
      status: job.status,
      method: job.method,
      confidence: job.confidence,
      personal: ex?.personal,
      currentPersonal: profile && {
        fullName: profile.fullName?.value,
        email: profile.email?.value,
        summary: profile.summary?.value,
        nationality: profile.nationality?.value,
        countryOfResidence: profile.countryOfResidence?.value,
      },
      sections,
      validationIssues: job.validationIssues,
      duplicates: job.duplicates,
      missingFields: job.missingFields,
      questions: job.questions,
      ambiguities: ex?.ambiguities ?? [],
      injectionWarning: (job.injectionFlags?.length ?? 0) > 0,
    };
  }

  /** Delete only the original CV file. The confirmed structured profile is retained. */
  async deleteCv(userId: string, ctx: RequestContext, reason = 'user_request') {
    const docs = await this.db.cvDocuments.find({ userId: oid(userId), deletedAt: null });
    for (const doc of docs) {
      await this.storage.delete(doc.storageKey, doc.storageDriver);
      doc.set({ deletedAt: new Date(), isCurrent: false });
      await doc.save();
    }
    await this.audit.log({ userId, actor: reason === 'retention' ? 'system' : 'user', action: 'cv.deleted', metadata: { count: docs.length, reason }, ctx });
    return { deleted: docs.length, profileRetained: true };
  }

  async enforceRetention() {
    const expired = await this.db.cvDocuments.find({ deletedAt: null, retainUntil: { $lte: new Date() } }).lean();
    for (const doc of expired) {
      await this.storage.delete(doc.storageKey, doc.storageDriver).catch((e) => this.logger.error(e.message));
      await this.db.cvDocuments.updateOne({ _id: doc._id }, { $set: { deletedAt: new Date(), isCurrent: false } });
      await this.audit.log({ userId: String(doc.userId), actor: 'system', action: 'cv.deleted', metadata: { reason: 'retention_expired' } });
    }
    return { deleted: expired.length };
  }
}

function sameContent(section: ProfileSection, existing: Record<string, unknown>, fields: Record<string, unknown>): boolean {
  const keys = Object.keys(fields).filter((k) => fields[k] !== null && fields[k] !== undefined && !(Array.isArray(fields[k]) && !(fields[k] as unknown[]).length));
  return keys.every((k) => JSON.stringify(existing[k] ?? null) === JSON.stringify(fields[k]));
}
