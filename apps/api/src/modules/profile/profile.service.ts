import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { Db } from '../../database/database.service';
import { oid, RequestContext } from '../../common/http';
import { PERMISSION_SCOPES } from '../../database/permissions.schemas';
import { AuditService } from '../audit/audit.service';
import { PrivacyService } from '../privacy/privacy.service';
import { OrchestratorService } from '../orchestrator/orchestrator.service';
import { ESSENTIAL_QUESTIONS } from '../cv/questions';
import { PROFILE_SECTIONS, ProfileSection, SECTION_MODEL, SECTION_PATCH_SCHEMAS } from '../cv/sections';
import { computeCompleteness, ProfileSnapshot } from './completeness';

const fact = z.string().trim().max(4000).nullable();

export const ConfirmBody = z.object({
  personal: z
    .object({ fullName: fact, email: fact, summary: fact, nationality: fact, countryOfResidence: fact })
    .partial()
    .optional(),
  records: z
    .array(
      z.object({
        section: z.enum(PROFILE_SECTIONS),
        id: z.string(),
        action: z.enum(['confirm', 'reject']),
        patch: z.record(z.string(), z.unknown()).optional(),
      }),
    )
    .max(500)
    .default([]),
  confirmAllRemaining: z.boolean().default(false),
  permissions: z.partialRecord(z.enum(PERMISSION_SCOPES), z.boolean()).optional(),
});

export const ProfilePatch = z.object({
  personal: z
    .object({ fullName: fact, email: fact, summary: fact, nationality: fact, countryOfResidence: fact, dateOfBirth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable() })
    .partial()
    .optional(),
  goals: z
    .object({
      targetDegreeLevels: z.array(z.enum(['undergraduate', 'masters', 'phd', 'postdoc', 'researcher', 'faculty', 'professional'])).max(7),
      targetCountries: z.array(z.string().trim().max(100)).max(50),
      targetDisciplines: z.array(z.string().trim().max(200)).max(30),
      startYear: z.number().int().min(2020).max(2040).nullable(),
      estimatedAnnualCost: z.object({ amount: z.number().min(0), currency: z.string().length(3) }).nullable(),
    })
    .partial()
    .optional(),
  financial: z
    .object({ needsFinancialSupport: z.boolean().nullable(), annualBudget: z.object({ amount: z.number().min(0), currency: z.string().length(3) }).nullable() })
    .partial()
    .optional(),
  orcidId: z.string().regex(/^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/).nullable().optional(),
  externalProfiles: z
    .object({
      googleScholarUrl: z.url().refine((u) => /scholar\.google\./.test(u), 'Must be a Google Scholar URL').nullable(),
      researchGateUrl: z.url().refine((u) => /researchgate\.net/.test(u), 'Must be a ResearchGate URL').nullable(),
      websiteUrl: z.url().nullable(),
    })
    .partial()
    .optional(),
});

const userProvenance = () => ({
  source: 'user' as const,
  extractedAt: new Date(),
  extractionMethod: 'manual' as const,
  verificationStatus: 'user_confirmed' as const,
  confidence: 1,
  userConfirmed: true,
  confirmedAt: new Date(),
});

@Injectable()
export class ProfileService {
  constructor(
    private readonly db: Db,
    private readonly audit: AuditService,
    private readonly privacy: PrivacyService,
    private readonly orchestrator: OrchestratorService,
  ) {}

  private model(section: ProfileSection) {
    return this.db[SECTION_MODEL[section]] as unknown as Db['education'];
  }

  /** The user's own full view of their profile (not agent-scoped). */
  async getProfile(userId: string) {
    const uid = oid(userId);
    const profile = await this.db.academicProfiles.findOne({ userId: uid }).lean();
    const sections: Record<string, unknown[]> = {};
    for (const section of PROFILE_SECTIONS) {
      sections[section] = await this.model(section)
        .find({ userId: uid, status: { $in: ['confirmed', 'pending_review'] } })
        .sort({ status: 1, startDate: -1, createdAt: -1 })
        .lean();
    }
    return { profile, sections, completeness: await this.completeness(userId) };
  }

  async snapshot(userId: string): Promise<ProfileSnapshot> {
    const uid = oid(userId);
    const profile = await this.db.academicProfiles.findOne({ userId: uid }).lean();
    const snap: ProfileSnapshot = {
      personal: {
        fullName: profile?.fullName?.value ?? undefined,
        email: profile?.email?.value ?? undefined,
        nationality: profile?.nationality?.provenance?.userConfirmed ? (profile.nationality.value ?? undefined) : undefined,
        countryOfResidence: profile?.countryOfResidence?.provenance?.userConfirmed ? (profile.countryOfResidence.value ?? undefined) : undefined,
        summary: profile?.summary?.value ?? undefined,
      },
      goals: profile?.goals as ProfileSnapshot['goals'],
    };
    for (const section of PROFILE_SECTIONS) {
      (snap as Record<string, unknown>)[section] = await this.model(section).find({ userId: uid, status: 'confirmed' }).lean();
    }
    return snap;
  }

  async completeness(userId: string) {
    const result = computeCompleteness(await this.snapshot(userId));
    await this.db.academicProfiles.updateOne({ userId: oid(userId) }, { $set: { completeness: { score: result.score, computedAt: new Date() } } });
    return result;
  }

  private validatePatch(section: ProfileSection, patch: Record<string, unknown>) {
    const parsed = SECTION_PATCH_SCHEMAS[section].strict().safeParse(patch);
    if (!parsed.success) {
      throw new BadRequestException({ message: `Invalid ${section} correction`, issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) });
    }
    return parsed.data;
  }

  /** Apply the user's review decisions. Nothing becomes "confirmed" without this explicit action. */
  async confirm(userId: string, body: z.infer<typeof ConfirmBody>, ctx: RequestContext) {
    const uid = oid(userId);
    const now = new Date();
    let confirmed = 0;
    let rejected = 0;

    for (const r of body.records) {
      const model = this.model(r.section);
      const rec = await model.findOne({ _id: oid(r.id), userId: uid, status: { $in: ['pending_review', 'confirmed'] } });
      if (!rec) throw new NotFoundException(`Record ${r.id} not found in ${r.section}`);
      if (r.action === 'reject') {
        rec.set({ status: 'rejected' });
        await rec.save();
        rejected++;
        continue;
      }
      const patch = r.patch ? this.validatePatch(r.section, r.patch) : {};
      const corrected = Object.keys(patch).length > 0;
      rec.set({
        ...patch,
        status: 'confirmed',
        'provenance.userConfirmed': true,
        'provenance.confirmedAt': now,
        'provenance.verificationStatus': 'user_confirmed',
        ...(corrected ? { 'provenance.confidence': 1 } : {}),
      });
      await rec.save();
      if (rec.supersedesId) await model.updateOne({ _id: rec.supersedesId, userId: uid }, { $set: { status: 'superseded' } });
      confirmed++;
    }

    if (body.confirmAllRemaining) {
      for (const section of PROFILE_SECTIONS) {
        const model = this.model(section);
        const pending = await model.find({ userId: uid, status: 'pending_review' });
        for (const rec of pending) {
          rec.set({ status: 'confirmed', 'provenance.userConfirmed': true, 'provenance.confirmedAt': now, 'provenance.verificationStatus': 'user_confirmed' });
          await rec.save();
          if (rec.supersedesId) await model.updateOne({ _id: rec.supersedesId, userId: uid }, { $set: { status: 'superseded' } });
          confirmed++;
        }
      }
    }

    let personal: Record<string, string | null | undefined> | undefined = body.personal;
    if (body.confirmAllRemaining) {
      const job = await this.db.cvJobs.findOne({ userId: uid, status: 'awaiting_review' }).sort({ createdAt: -1 }).lean();
      const extracted = (job?.extraction as { personal?: Record<string, { value: string | null } | undefined> } | undefined)?.personal ?? {};
      const current = await this.db.academicProfiles.findOne({ userId: uid }).lean();
      const accepted: Record<string, string> = {};
      for (const key of ['fullName', 'email', 'summary', 'nationality', 'countryOfResidence'] as const) {
        const value = extracted[key]?.value;
        if (value && !current?.[key]?.value && personal?.[key] === undefined) accepted[key] = value;
      }
      personal = { ...accepted, ...personal };
    }
    if (personal && Object.keys(personal).length) await this.setPersonal(userId, personal, 'cv');

    await this.db.academicProfiles.updateOne(
      { userId: uid },
      { $set: { status: 'confirmed', confirmedAt: now }, $inc: { profileVersion: 1 } },
    );
    await this.db.cvJobs.updateMany({ userId: uid, status: 'awaiting_review' }, { $set: { status: 'confirmed' } });
    await this.db.users.updateOne({ _id: uid }, { $set: { 'onboarding.profileConfirmed': true } });
    if (body.permissions) await this.privacy.updatePermissions(userId, { scopes: body.permissions }, ctx);
    await this.audit.log({ userId, actor: 'user', action: 'profile.confirmed', metadata: { confirmed, rejected, personalFields: Object.keys(personal ?? {}) }, ctx });
    await this.afterProfileChange(userId);
    return { confirmed, rejected, completeness: await this.completeness(userId) };
  }

  private async setPersonal(userId: string, personal: Record<string, string | null | undefined>, origin: 'cv' | 'user') {
    const job = origin === 'cv' ? await this.db.cvJobs.findOne({ userId: oid(userId) }).sort({ createdAt: -1 }).lean() : null;
    const extracted = (job?.extraction as { personal?: Record<string, { value: string | null; sourceText: string; confidence: number }> } | undefined)?.personal;
    const set: Record<string, unknown> = {};
    const unset: Record<string, 1> = {};
    for (const [key, value] of Object.entries(personal)) {
      if (value === undefined) continue;
      if (value === null || value === '') {
        unset[key] = 1;
        continue;
      }
      const ex = extracted?.[key];
      const fromCv = ex?.value && ex.value === value;
      set[key] = {
        value,
        provenance: fromCv
          ? { source: 'cv', sourceRef: ex!.sourceText, cvDocumentId: job!.cvDocumentId, extractedAt: job!.completedAt, extractionMethod: job!.method, verificationStatus: 'user_confirmed', confidence: ex!.confidence, userConfirmed: true, confirmedAt: new Date() }
          : userProvenance(),
      };
    }
    await this.db.academicProfiles.updateOne({ userId: oid(userId) }, { ...(Object.keys(set).length ? { $set: set } : {}), ...(Object.keys(unset).length ? { $unset: unset } : {}) });
  }

  async patchProfile(userId: string, body: z.infer<typeof ProfilePatch>, ctx: RequestContext) {
    if (body.personal) await this.setPersonal(userId, body.personal, 'user');
    const set: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(body.goals ?? {})) set[`goals.${k}`] = v;
    for (const [k, v] of Object.entries(body.financial ?? {})) set[`financial.${k}`] = v;
    for (const [k, v] of Object.entries(body.externalProfiles ?? {})) set[`externalProfiles.${k}`] = v;
    if (body.orcidId !== undefined) set.orcidId = body.orcidId;
    if (Object.keys(set).length) await this.db.academicProfiles.updateOne({ userId: oid(userId) }, { $set: set, $inc: { profileVersion: 1 } });
    await this.audit.log({ userId, actor: 'user', action: 'profile.updated', metadata: { fields: Object.keys(body) }, ctx });
    await this.afterProfileChange(userId);
    return this.getProfile(userId);
  }

  async addRecord(userId: string, section: ProfileSection, data: Record<string, unknown>, ctx: RequestContext) {
    const fields = this.validatePatch(section, data);
    const rec = await this.model(section).create({ ...fields, userId: oid(userId), status: 'confirmed', provenance: userProvenance() });
    await this.db.academicProfiles.updateOne({ userId: oid(userId) }, { $inc: { profileVersion: 1 } });
    await this.audit.log({ userId, actor: 'user', action: 'profile.record_added', resource: section, resourceId: String(rec._id), ctx });
    await this.afterProfileChange(userId);
    return rec;
  }

  async updateRecord(userId: string, section: ProfileSection, id: string, data: Record<string, unknown>, ctx: RequestContext) {
    const fields = this.validatePatch(section, data);
    const rec = await this.model(section).findOneAndUpdate(
      { _id: oid(id), userId: oid(userId), status: { $in: ['confirmed', 'pending_review'] } },
      { $set: { ...fields, status: 'confirmed', 'provenance.userConfirmed': true, 'provenance.confirmedAt': new Date(), 'provenance.verificationStatus': 'user_confirmed', 'provenance.confidence': 1 } },
      { returnDocument: 'after' },
    );
    if (!rec) throw new NotFoundException('Record not found');
    await this.db.academicProfiles.updateOne({ userId: oid(userId) }, { $inc: { profileVersion: 1 } });
    await this.audit.log({ userId, actor: 'user', action: 'profile.record_updated', resource: section, resourceId: id, ctx });
    await this.afterProfileChange(userId);
    return rec;
  }

  async deleteRecord(userId: string, section: ProfileSection, id: string, ctx: RequestContext) {
    const res = await this.model(section).deleteOne({ _id: oid(id), userId: oid(userId) });
    if (!res.deletedCount) throw new NotFoundException('Record not found');
    await this.db.academicProfiles.updateOne({ userId: oid(userId) }, { $inc: { profileVersion: 1 } });
    await this.audit.log({ userId, actor: 'user', action: 'profile.record_deleted', resource: section, resourceId: id, ctx });
    return { deleted: true };
  }

  /** Returns the single most important unanswered question, if any (conversational onboarding). */
  async nextQuestion(userId: string) {
    const snap = await this.snapshot(userId);
    const profile = await this.db.academicProfiles.findOne({ userId: oid(userId) }, { pendingQuestions: 1 }).lean();
    const skipped = new Set((profile?.pendingQuestions ?? []).filter((q: { answeredAt?: Date }) => q.answeredAt).map((q: { key: string }) => q.key));
    const order: [string, boolean][] = [
      ['personal.nationality', !snap.personal?.nationality],
      ['personal.countryOfResidence', !snap.personal?.countryOfResidence],
      ['goals.targetDegreeLevels', !snap.goals?.targetDegreeLevels?.length],
      ['researchInterests', !snap.researchInterests?.length && !snap.goals?.targetDisciplines?.length],
    ];
    const next = order.find(([key, missing]) => missing && !skipped.has(key));
    const remaining = order.filter(([key, missing]) => missing && !skipped.has(key)).length;
    return next ? { question: ESSENTIAL_QUESTIONS[next[0]], remaining } : { question: null, remaining: 0 };
  }

  async answer(userId: string, key: string, answer: string | string[] | null, ctx: RequestContext) {
    const uid = oid(userId);
    const text = Array.isArray(answer) ? answer : answer?.trim();
    if (text && (typeof text === 'string' ? text : text.join('')).length) {
      switch (key) {
        case 'personal.nationality':
        case 'personal.countryOfResidence':
          await this.setPersonal(userId, { [key.split('.')[1]]: Array.isArray(text) ? text.join(', ') : text }, 'user');
          break;
        case 'goals.targetDegreeLevels': {
          const levels = (Array.isArray(text) ? text : text.split(/[,;]/)).map((l) => l.trim().toLowerCase());
          const valid = ProfilePatch.shape.goals.unwrap().shape.targetDegreeLevels.safeParse(levels);
          if (!valid.success) throw new BadRequestException('Choose from undergraduate, masters, phd, postdoc, researcher, faculty or professional');
          await this.db.academicProfiles.updateOne({ userId: uid }, { $set: { 'goals.targetDegreeLevels': valid.data } });
          break;
        }
        case 'researchInterests': {
          const topics = (Array.isArray(text) ? text : text.split(/[,;\n]/)).map((t) => t.trim()).filter((t) => t.length > 1).slice(0, 15);
          for (const topic of topics) {
            await this.model('researchInterests').create({ userId: uid, topic, keywords: [], status: 'confirmed', provenance: userProvenance() });
          }
          break;
        }
        default:
          throw new BadRequestException('Unknown question');
      }
    }
    await this.db.academicProfiles.updateOne(
      { userId: uid },
      { $pull: { pendingQuestions: { key } } },
    );
    await this.db.academicProfiles.updateOne(
      { userId: uid },
      { $push: { pendingQuestions: { key, question: ESSENTIAL_QUESTIONS[key]?.question, answeredAt: new Date(), reason: text ? 'answered' : 'skipped' } }, $inc: { profileVersion: 1 } },
    );
    await this.audit.log({ userId, actor: 'user', action: text ? 'profile.question_answered' : 'profile.question_skipped', metadata: { key }, ctx });
    await this.afterProfileChange(userId);
    return this.nextQuestion(userId);
  }

  private afterProfileChange(userId: string) {
    return this.requestReassessment(userId, 'profile');
  }

  /**
   * Re-match in the background when the profile or AI permissions change. Idempotent per profile
   * version and reason; skipped unless the profile is confirmed and automatic eligibility is enabled.
   */
  async requestReassessment(userId: string, reason: 'profile' | 'permissions') {
    const profile = await this.db.academicProfiles.findOne({ userId: oid(userId) }, { profileVersion: 1, status: 1, confirmedAt: 1 }).lean();
    if (!profile || (profile.status !== 'confirmed' && !profile.confirmedAt)) return;
    const perms = await this.db.aiPermissions.findOne({ userId: oid(userId) }, { automation: 1 }).lean();
    if (perms?.automation?.autoEligibility === false) return;
    await this.orchestrator
      .dispatch({
        agent: 'eligibility_intelligence',
        task: 'assess_all',
        userId,
        input: {},
        idempotencyKey: `eligibility:assess_all:${userId}:v${profile.profileVersion}${reason === 'permissions' ? ':perm' : ''}`,
        trigger: 'system',
      })
      .catch(() => undefined);
  }
}
