import { Schema } from 'mongoose';
import { baseOptions, ProvenanceSchema, SCHEMA_VERSION } from './schema-helpers';

export const UserSchema = new Schema(
  {
    email: { type: String, required: true, lowercase: true, trim: true, maxlength: 254 },
    passwordHash: { type: String, required: true, select: false },
    name: { type: String, trim: true, maxlength: 200 },
    roles: { type: [String], enum: ['user', 'admin'], default: ['user'] },
    status: { type: String, enum: ['active', 'locked', 'deleted'], default: 'active' },
    mfa: {
      enabled: { type: Boolean, default: false },
      secretEnc: { type: String, select: false },
      pendingSecretEnc: { type: String, select: false },
    },
    failedLogins: { type: Number, default: 0 },
    lockedUntil: Date,
    lastLoginAt: Date,
    automationPaused: { type: Boolean, default: false },
    onboarding: {
      cvUploaded: { type: Boolean, default: false },
      profileConfirmed: { type: Boolean, default: false },
      permissionsReviewed: { type: Boolean, default: false },
    },
    notificationPrefs: {
      email: { type: Boolean, default: true },
      inApp: { type: Boolean, default: true },
      newMatches: { type: Boolean, default: true },
      deadlines: { type: Boolean, default: true },
      deadlineLeadDays: { type: [Number], default: [30, 14, 7, 2] },
      applicationUpdates: { type: Boolean, default: true },
      minRelevance: { type: Number, default: 55, min: 0, max: 100 },
      digest: { type: String, enum: ['immediate', 'daily', 'weekly'], default: 'daily' },
    },
    dataRetention: {
      cvRetentionDays: { type: Number, default: 365, min: 1, max: 3650 },
    },
    schemaVersion: { type: Number, default: SCHEMA_VERSION },
  },
  baseOptions('users'),
);
UserSchema.index({ email: 1 }, { unique: true });

export const SessionSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    jti: { type: String, required: true },
    userAgent: String,
    ip: String,
    expiresAt: { type: Date, required: true },
    revokedAt: Date,
    mfaVerified: { type: Boolean, default: false },
  },
  baseOptions('sessions'),
);
SessionSchema.index({ jti: 1 }, { unique: true });
SessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const ProvenancedString = new Schema(
  { value: { type: String, maxlength: 4000 }, provenance: ProvenanceSchema },
  { _id: false },
);

export const AcademicProfileSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    fullName: ProvenancedString,
    email: ProvenancedString,
    summary: ProvenancedString,
    nationality: ProvenancedString,
    countryOfResidence: ProvenancedString,
    dateOfBirth: ProvenancedString,
    orcidId: { type: String, match: /^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/ },
    externalProfiles: {
      googleScholarUrl: String,
      researchGateUrl: String,
      websiteUrl: String,
    },
    goals: {
      targetDegreeLevels: [{ type: String, enum: ['undergraduate', 'masters', 'phd', 'postdoc', 'researcher', 'faculty', 'professional'] }],
      targetCountries: [String],
      targetDisciplines: [String],
      startYear: Number,
      estimatedAnnualCost: { amount: Number, currency: String },
    },
    financial: {
      needsFinancialSupport: Boolean,
      annualBudget: { amount: Number, currency: String },
    },
    status: { type: String, enum: ['draft', 'awaiting_confirmation', 'confirmed'], default: 'draft' },
    confirmedAt: Date,
    profileVersion: { type: Number, default: 1 },
    completeness: {
      score: Number,
      computedAt: Date,
    },
    pendingQuestions: [
      {
        _id: false,
        key: String,
        question: String,
        reason: String,
        askedAt: Date,
        answeredAt: Date,
      },
    ],
    schemaVersion: { type: Number, default: SCHEMA_VERSION },
  },
  baseOptions('academic_profiles'),
);
AcademicProfileSchema.index({ userId: 1 }, { unique: true });
