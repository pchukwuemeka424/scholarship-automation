import { Injectable, Logger } from '@nestjs/common';
import { Db } from '../../database/database.service';
import { CONSENT_TYPES, PERMISSION_SCOPES, PermissionScope, SCOPE_DESCRIPTIONS } from '../../database/permissions.schemas';
import { oid, RequestContext } from '../../common/http';
import { AuditService } from '../audit/audit.service';
import { StorageService } from '../storage/storage.service';

export type ConsentType = (typeof CONSENT_TYPES)[number];

const USER_SCOPED_MODELS = [
  'academicProfiles', 'education', 'employment', 'researchExperience', 'publications', 'certifications', 'awards',
  'skills', 'leadership', 'volunteering', 'researchInterests', 'cvJobs', 'aiPermissions', 'assessments', 'matches',
  'gapReports', 'cvImprovements', 'strategies', 'researchMatches', 'applications', 'applicationAnswers', 'applicationVersions',
  'applicationDocuments', 'submissions', 'applicationEvents', 'agentRuns', 'agentTasks', 'workflows', 'notifications',
  'emails', 'followups', 'decisions', 'fundingAwards', 'renewals', 'sessions',
] as const;

@Injectable()
export class PrivacyService {
  private readonly logger = new Logger('Privacy');
  constructor(
    private readonly db: Db,
    private readonly audit: AuditService,
    private readonly storage: StorageService,
  ) {}

  async getPermissions(userId: string) {
    const doc = await this.ensurePermissions(userId);
    return {
      scopes: PERMISSION_SCOPES.map((s) => ({
        scope: s,
        description: SCOPE_DESCRIPTIONS[s],
        granted: Boolean((doc.scopes as Record<string, boolean>)[s]),
      })),
      automation: doc.automation,
      revokedAt: doc.revokedAt,
    };
  }

  async ensurePermissions(userId: string) {
    return this.db.aiPermissions
      .findOneAndUpdate({ userId: oid(userId) }, { $setOnInsert: { userId: oid(userId) } }, { upsert: true, returnDocument: 'after' })
      .lean()
      .then((d) => d!);
  }

  async updatePermissions(
    userId: string,
    patch: { scopes?: Partial<Record<PermissionScope, boolean>>; automation?: Record<string, boolean> },
    ctx: RequestContext,
  ) {
    await this.ensurePermissions(userId);
    const set: Record<string, unknown> = { revokedAt: null };
    for (const [k, v] of Object.entries(patch.scopes ?? {})) set[`scopes.${k}`] = v;
    for (const [k, v] of Object.entries(patch.automation ?? {})) set[`automation.${k}`] = v;
    await this.db.aiPermissions.updateOne({ userId: oid(userId) }, { $set: set });
    if (Object.keys(patch.scopes ?? {}).length) {
      const granted = Object.values(patch.scopes!).some(Boolean);
      await this.recordConsent(userId, 'ai_processing', granted, granted ? 'AI permission scopes granted' : 'AI permission scopes withdrawn', ctx, patch);
    }
    if (patch.automation?.browserAutomation !== undefined) {
      await this.recordConsent(userId, 'browser_automation', patch.automation.browserAutomation, 'Browser automation preference', ctx);
    }
    if (patch.automation?.emailIntegration !== undefined) {
      await this.recordConsent(userId, 'email_integration', patch.automation.emailIntegration, 'Email integration preference', ctx);
    }
    await this.db.users.updateOne({ _id: oid(userId) }, { $set: { 'onboarding.permissionsReviewed': true } });
    await this.audit.log({ userId, actor: 'user', action: 'privacy.permissions_updated', metadata: patch, ctx });
    return this.getPermissions(userId);
  }

  /** Revokes every AI scope and all automation in one step. */
  async revokeAll(userId: string, ctx: RequestContext) {
    const scopes = Object.fromEntries(PERMISSION_SCOPES.map((s) => [`scopes.${s}`, false]));
    await this.db.aiPermissions.updateOne(
      { userId: oid(userId) },
      {
        $set: {
          ...scopes,
          'automation.backgroundDiscovery': false,
          'automation.autoEligibility': false,
          'automation.browserAutomation': false,
          'automation.emailIntegration': false,
          revokedAt: new Date(),
        },
      },
      { upsert: true },
    );
    await this.db.users.updateOne({ _id: oid(userId) }, { $set: { automationPaused: true } });
    await this.db.agentTasks.updateMany(
      { userId: oid(userId), status: { $in: ['queued', 'awaiting_approval'] } },
      { $set: { status: 'cancelled', error: 'AI access revoked by user' } },
    );
    await this.recordConsent(userId, 'ai_processing', false, 'All AI access revoked', ctx);
    await this.audit.log({ userId, actor: 'user', action: 'privacy.revoke_all', ctx });
    return this.getPermissions(userId);
  }

  async recordConsent(
    userId: string,
    type: ConsentType,
    granted: boolean,
    statement: string,
    ctx?: RequestContext,
    context?: unknown,
  ) {
    return this.db.consents.create({
      userId: oid(userId),
      type,
      granted,
      statement,
      context,
      ip: ctx?.ip,
      userAgent: ctx?.userAgent,
    });
  }

  async listConsents(userId: string) {
    return this.db.consents.find({ userId: oid(userId) }).sort({ createdAt: -1 }).limit(200).lean();
  }

  async auditTrail(userId: string, skip: number, limit: number) {
    const [items, total] = await Promise.all([
      this.db.auditLogs.find({ userId: oid(userId) }).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      this.db.auditLogs.countDocuments({ userId: oid(userId) }),
    ]);
    return { items, total };
  }

  /** Full machine-readable export of everything held about the user (GDPR Art. 15/20). */
  async exportData(userId: string, ctx: RequestContext) {
    const uid = oid(userId);
    const user = await this.db.users.findById(uid).lean();
    const out: Record<string, unknown> = {
      exportedAt: new Date().toISOString(),
      user: user && { ...user, passwordHash: undefined, mfa: { enabled: user.mfa?.enabled } },
    };
    for (const key of USER_SCOPED_MODELS) {
      if (key === 'sessions') continue;
      out[key] = await (this.db[key] as unknown as typeof this.db.education).find({ userId: uid }).lean();
    }
    out.cvDocuments = await this.db.cvDocuments.find({ userId: uid }, { storageKey: 0 }).lean();
    out.consents = await this.db.consents.find({ userId: uid }).lean();
    out.auditLogs = await this.db.auditLogs.find({ userId: uid }).sort({ createdAt: -1 }).limit(5000).lean();
    await this.audit.log({ userId, actor: 'user', action: 'privacy.data_exported', ctx });
    return out;
  }

  /** Permanently deletes the account and all personal data. Audit entries are anonymised, not kept with PII. */
  async deleteAccount(userId: string, ctx: RequestContext) {
    const uid = oid(userId);
    const cvs = await this.db.cvDocuments.find({ userId: uid }).lean();
    for (const cv of cvs) {
      await this.storage.delete(cv.storageKey, cv.storageDriver).catch((e) => this.logger.error(`CV delete failed: ${e.message}`));
    }
    const subs = await this.db.submissions.find({ userId: uid }).lean();
    for (const s of subs) {
      for (const shot of s.screenshots ?? []) {
        if (shot.storageKey) await this.storage.delete(shot.storageKey).catch(() => undefined);
      }
    }
    await this.db.cvDocuments.deleteMany({ userId: uid });
    for (const key of USER_SCOPED_MODELS) {
      await (this.db[key] as unknown as typeof this.db.education).deleteMany({ userId: uid });
    }
    await this.db.consents.deleteMany({ userId: uid });
    await this.db.auditLogs.updateMany({ userId: uid }, { $unset: { userId: 1, ip: 1, userAgent: 1, metadata: 1 } });
    await this.db.users.deleteOne({ _id: uid });
    await this.audit.log({ actor: 'system', action: 'privacy.account_deleted', metadata: { reason: 'user_request' }, ctx: {} });
    return { deleted: true };
  }
}
