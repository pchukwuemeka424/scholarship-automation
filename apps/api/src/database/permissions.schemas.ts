import { Schema } from 'mongoose';
import { baseOptions } from './schema-helpers';

export const PERMISSION_SCOPES = [
  'personal_information',
  'academic_qualifications',
  'research_publications',
  'research_interests',
  'employment_history',
  'skills_achievements',
  'financial_information',
  'applications',
  'communications',
] as const;
export type PermissionScope = (typeof PERMISSION_SCOPES)[number];

export const SCOPE_DESCRIPTIONS: Record<PermissionScope, string> = {
  personal_information: 'Name, contact email, nationality, country of residence and date of birth',
  academic_qualifications: 'Degrees, institutions, classifications and GPA',
  research_publications: 'Publications, DOIs and citation information',
  research_interests: 'Research interests, topics and methodologies',
  employment_history: 'Employers, roles and responsibilities',
  skills_achievements: 'Skills, certifications, awards, leadership and volunteering',
  financial_information: 'Funding needs and budget you have chosen to share',
  applications: 'Application drafts, answers and submission records',
  communications: 'Email drafts and correspondence records',
};

const scopeFields = Object.fromEntries(PERMISSION_SCOPES.map((s) => [s, { type: Boolean, default: false }]));

export const AiPermissionSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    scopes: scopeFields,
    automation: {
      backgroundDiscovery: { type: Boolean, default: true },
      autoEligibility: { type: Boolean, default: true },
      browserAutomation: { type: Boolean, default: false },
      emailIntegration: { type: Boolean, default: false },
    },
    revokedAt: Date,
  },
  baseOptions('ai_permissions'),
);
AiPermissionSchema.index({ userId: 1 }, { unique: true });

export const CONSENT_TYPES = [
  'terms_of_service',
  'privacy_policy',
  'cv_processing',
  'ai_processing',
  'model_training',
  'email_integration',
  'browser_automation',
  'submission_authorisation',
  'declaration',
  'third_party_disclosure',
  'referee_consent',
  'financial_declaration',
] as const;

export const ConsentRecordSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    type: { type: String, enum: CONSENT_TYPES, required: true },
    granted: { type: Boolean, required: true },
    version: { type: String, default: '1.0' },
    statement: { type: String, maxlength: 4000 },
    context: { type: Schema.Types.Mixed },
    ip: String,
    userAgent: String,
  },
  baseOptions('consent_records'),
);
ConsentRecordSchema.index({ userId: 1, type: 1, createdAt: -1 });

export const AuditLogSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', index: true },
    actor: { type: String, required: true },
    action: { type: String, required: true },
    resource: String,
    resourceId: String,
    outcome: { type: String, enum: ['success', 'denied', 'failure'], default: 'success' },
    metadata: { type: Schema.Types.Mixed },
    ip: String,
    userAgent: String,
  },
  { ...baseOptions('audit_logs'), timestamps: { createdAt: true, updatedAt: false } },
);
AuditLogSchema.index({ userId: 1, createdAt: -1 });
AuditLogSchema.index({ action: 1, createdAt: -1 });
