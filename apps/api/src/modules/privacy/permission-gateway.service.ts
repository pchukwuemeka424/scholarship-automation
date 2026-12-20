import { ForbiddenException, Injectable } from '@nestjs/common';
import { Db } from '../../database/database.service';
import { PERMISSION_SCOPES, PermissionScope } from '../../database/permissions.schemas';
import { oid } from '../../common/http';
import { AuditService } from '../audit/audit.service';

export class PermissionDeniedError extends ForbiddenException {
  constructor(
    readonly agent: string,
    readonly missingScopes: PermissionScope[],
  ) {
    super({
      code: 'AI_PERMISSION_DENIED',
      message: `Agent "${agent}" requires permission for: ${missingScopes.join(', ')}`,
      missingScopes,
    });
  }
}

/** Approved (user-confirmed) profile data, shaped per permission scope. */
export interface ScopedProfile {
  userId: string;
  grantedScopes: PermissionScope[];
  personal?: {
    fullName?: string;
    email?: string;
    nationality?: string;
    countryOfResidence?: string;
    dateOfBirth?: string;
    summary?: string;
  };
  goals?: any;
  education?: any[];
  publications?: any[];
  researchExperience?: any[];
  researchInterests?: any[];
  employment?: any[];
  skills?: any[];
  certifications?: any[];
  awards?: any[];
  leadership?: any[];
  volunteering?: any[];
  financial?: any;
  orcidId?: string;
  profileVersion?: number;
}

const STRIP = { userId: 0, provenance: 0, supersedesId: 0, schemaVersion: 0, embedding: 0 } as const;

/**
 * The only path by which agents may read profile data. Enforces the user's AI
 * permission scopes server-side, returns only confirmed records, and audits every access.
 */
@Injectable()
export class PermissionGateway {
  constructor(
    private readonly db: Db,
    private readonly audit: AuditService,
  ) {}

  async grantedScopes(userId: string): Promise<PermissionScope[]> {
    const perms = await this.db.aiPermissions.findOne({ userId: oid(userId) }).lean();
    if (!perms || perms.revokedAt) return [];
    const scopes = (perms.scopes ?? {}) as Record<string, boolean>;
    return PERMISSION_SCOPES.filter((s) => scopes[s] === true);
  }

  async assert(userId: string, agent: string, required: PermissionScope[]): Promise<PermissionScope[]> {
    const granted = await this.grantedScopes(userId);
    const missing = required.filter((s) => !granted.includes(s));
    if (missing.length) {
      await this.audit.log({
        userId,
        actor: `agent:${agent}`,
        action: 'ai_permission.denied',
        outcome: 'denied',
        metadata: { required, missing },
      });
      throw new PermissionDeniedError(agent, missing);
    }
    return granted;
  }

  /**
   * Fetch confirmed profile data for an agent.
   * `required` scopes must be granted (else throws); `optional` scopes are included only if granted.
   */
  async getProfile(
    userId: string,
    agent: string,
    required: PermissionScope[],
    optional: PermissionScope[] = [],
  ): Promise<ScopedProfile> {
    const granted = await this.assert(userId, agent, required);
    const scopes = [...new Set([...required, ...optional.filter((s) => granted.includes(s))])];
    const uid = oid(userId);
    const confirmed = { userId: uid, status: 'confirmed' };
    const profile = await this.db.academicProfiles.findOne({ userId: uid }).lean();
    const out: ScopedProfile = { userId, grantedScopes: scopes, profileVersion: profile?.profileVersion };

    const confirmedValue = (field?: { value?: string | null; provenance?: { userConfirmed?: boolean | null } | null } | null) =>
      field?.provenance?.userConfirmed ? (field.value ?? undefined) : undefined;

    out.goals = profile?.goals ? JSON.parse(JSON.stringify(profile.goals)) : undefined;

    const loads: Promise<void>[] = [];
    const load = (key: keyof ScopedProfile, model: keyof Db, sort: Record<string, 1 | -1> = { startDate: -1 }) =>
      loads.push(
        (this.db[model] as unknown as typeof this.db.education)
          .find(confirmed, STRIP)
          .sort(sort)
          .limit(200)
          .lean()
          .then((rows) => {
            (out as unknown as Record<string, unknown>)[key] = rows.map((r) => ({ ...r, _id: String(r._id) }));
          }),
      );

    if (scopes.includes('personal_information') && profile) {
      out.personal = {
        fullName: confirmedValue(profile.fullName),
        email: confirmedValue(profile.email),
        nationality: confirmedValue(profile.nationality),
        countryOfResidence: confirmedValue(profile.countryOfResidence),
        dateOfBirth: confirmedValue(profile.dateOfBirth),
        summary: confirmedValue(profile.summary),
      };
    }
    if (scopes.includes('academic_qualifications')) load('education', 'education');
    if (scopes.includes('research_publications')) {
      load('publications', 'publications', { publicationDate: -1 });
      out.orcidId = profile?.orcidId ?? undefined;
    }
    if (scopes.includes('research_interests')) {
      load('researchInterests', 'researchInterests', { createdAt: 1 });
      load('researchExperience', 'researchExperience');
    }
    if (scopes.includes('employment_history')) load('employment', 'employment');
    if (scopes.includes('skills_achievements')) {
      load('skills', 'skills', { createdAt: 1 });
      load('certifications', 'certifications', { issuedDate: -1 });
      load('awards', 'awards', { date: -1 });
      load('leadership', 'leadership');
      load('volunteering', 'volunteering');
    }
    if (scopes.includes('financial_information') && profile?.financial) {
      out.financial = JSON.parse(JSON.stringify(profile.financial));
    }
    await Promise.all(loads);

    await this.audit.log({
      userId,
      actor: `agent:${agent}`,
      action: 'ai_permission.profile_access',
      metadata: { scopes },
    });
    return out;
  }
}
