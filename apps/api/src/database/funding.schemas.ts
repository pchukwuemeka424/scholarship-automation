import { Schema } from 'mongoose';
import { baseOptions, SCHEMA_VERSION } from './schema-helpers';

export const DEGREE_LEVELS = ['undergraduate', 'masters', 'phd', 'postdoc', 'researcher', 'faculty', 'professional'] as const;
export type DegreeLevel = (typeof DEGREE_LEVELS)[number];

export const FUNDING_TYPES = [
  'scholarship',
  'studentship',
  'research_grant',
  'fellowship',
  'visiting_researcher',
  'bursary',
  'tuition_waiver',
  'government_scholarship',
  'foundation_scholarship',
  'research_assistantship',
  'teaching_assistantship',
  'travel_grant',
  'conference_grant',
  'institutional_funding',
  'research_position',
  'other',
] as const;

export const OPPORTUNITY_STATUSES = ['open', 'forecasted', 'closed', 'expired', 'withdrawn', 'unknown'] as const;
export const OPP_VERIFICATION_STATUSES = ['unverified', 'verified', 'source_changed', 'unreachable', 'failed'] as const;

export const FundingSourceSchema = new Schema(
  {
    key: { type: String, required: true },
    name: { type: String, required: true },
    kind: { type: String, enum: ['api', 'rss', 'official_page', 'licensed_api'], required: true },
    baseUrl: String,
    enabled: { type: Boolean, default: true },
    requiresCredentials: { type: Boolean, default: false },
    credentialsConfigured: { type: Boolean, default: false },
    config: { type: Schema.Types.Mixed },
    lastRunAt: Date,
    lastSuccessAt: Date,
    lastError: String,
    consecutiveFailures: { type: Number, default: 0 },
    stats: {
      runs: { type: Number, default: 0 },
      failures: { type: Number, default: 0 },
      opportunitiesFound: { type: Number, default: 0 },
      opportunitiesActive: { type: Number, default: 0 },
      reliability: { type: Number, default: 1 },
    },
    health: { type: String, enum: ['healthy', 'degraded', 'broken', 'inactive', 'not_configured'], default: 'healthy' },
  },
  baseOptions('funding_sources'),
);
FundingSourceSchema.index({ key: 1 }, { unique: true });

export const FundingOrganisationSchema = new Schema(
  {
    name: { type: String, required: true },
    normalizedName: { type: String, required: true },
    country: String,
    website: String,
    crossrefFunderId: String,
    crossrefUri: String,
    rorId: String,
    type: { type: String, enum: ['government', 'university', 'foundation', 'corporate', 'international', 'unknown'], default: 'unknown' },
    aliases: [String],
    verifiedViaCrossref: { type: Boolean, default: false },
    crossrefCheckedAt: Date,
    verifiedViaRor: { type: Boolean, default: false },
    rorCheckedAt: Date,
  },
  baseOptions('funding_organisations'),
);
FundingOrganisationSchema.index({ normalizedName: 1 }, { unique: true });

const MoneySchema = new Schema(
  {
    min: Number,
    max: Number,
    currency: String,
    period: { type: String, enum: ['one_off', 'annual', 'monthly', 'total', 'unknown'], default: 'unknown' },
    text: { type: String, maxlength: 500 },
  },
  { _id: false },
);

const RestrictionSchema = new Schema(
  {
    mode: { type: String, enum: ['any', 'include', 'exclude', 'unknown'], default: 'unknown' },
    countries: [String],
    text: { type: String, maxlength: 2000 },
  },
  { _id: false },
);

export const FundingOpportunitySchema = new Schema(
  {
    title: { type: String, required: true, maxlength: 500 },
    organisationId: { type: Schema.Types.ObjectId, ref: 'FundingOrganisation' },
    organisationName: { type: String, maxlength: 300 },
    university: { type: String, maxlength: 300 },
    country: { type: String, maxlength: 100 },
    hostCountries: [String],
    degreeLevels: [{ type: String, enum: DEGREE_LEVELS }],
    disciplines: [String],
    fundingTypes: [{ type: String, enum: FUNDING_TYPES }],
    amount: MoneySchema,
    tuitionCoverage: { type: String, enum: ['full', 'partial', 'none', 'unknown'], default: 'unknown' },
    livingStipend: MoneySchema,
    travelAllowance: MoneySchema,
    duration: { type: String, maxlength: 200 },
    description: { type: String, maxlength: 20000 },
    eligibilityText: { type: String, maxlength: 10000 },
    nationalityRestrictions: RestrictionSchema,
    residencyRestrictions: RestrictionSchema,
    academicRequirements: { type: String, maxlength: 4000 },
    researchRequirements: { type: String, maxlength: 4000 },
    languageRequirements: { type: String, maxlength: 2000 },
    selectionCriteria: [String],
    requiredDocuments: [String],
    applicationProcedure: { type: String, maxlength: 4000 },
    applicationQuestions: [{ _id: false, question: String, wordLimit: Number, mandatory: Boolean }],
    stacking: {
      policy: { type: String, enum: ['unknown', 'allowed', 'not_allowed', 'conditional'], default: 'unknown' },
      text: String,
    },
    deadline: Date,
    deadlineText: String,
    openingDate: Date,
    applicationUrl: String,
    sourceUrl: { type: String, required: true },
    sourceKey: { type: String, required: true },
    externalId: String,
    status: { type: String, enum: OPPORTUNITY_STATUSES, default: 'unknown' },
    verificationStatus: { type: String, enum: OPP_VERIFICATION_STATUSES, default: 'unverified' },
    lastCheckedAt: Date,
    lastVerifiedAt: Date,
    confidence: { type: Number, min: 0, max: 1, default: 0.5 },
    enrichment: {
      status: { type: String, enum: ['none', 'pending', 'done', 'failed'], default: 'none' },
      method: String,
      at: Date,
      error: String,
    },
    fingerprint: { type: String, required: true },
    duplicateOf: { type: Schema.Types.ObjectId, ref: 'FundingOpportunity' },
    contentHash: String,
    verificationHash: String,
    injectionFlags: [String],
    embedding: { type: [Number], select: false },
    version: { type: Number, default: 1 },
    firstSeenAt: { type: Date, default: () => new Date() },
    schemaVersion: { type: Number, default: SCHEMA_VERSION },
  },
  baseOptions('funding_opportunities'),
);
FundingOpportunitySchema.index({ fingerprint: 1 }, { unique: true });
FundingOpportunitySchema.index({ sourceKey: 1, externalId: 1 });
FundingOpportunitySchema.index({ status: 1, deadline: 1 });
FundingOpportunitySchema.index({ country: 1, status: 1 });
FundingOpportunitySchema.index({ degreeLevels: 1, status: 1 });
FundingOpportunitySchema.index({ title: 'text', description: 'text', disciplines: 'text', organisationName: 'text' });

export const OpportunityVersionSchema = new Schema(
  {
    opportunityId: { type: Schema.Types.ObjectId, ref: 'FundingOpportunity', required: true },
    version: { type: Number, required: true },
    changes: [{ _id: false, field: String, from: Schema.Types.Mixed, to: Schema.Types.Mixed }],
    snapshot: { type: Schema.Types.Mixed },
    detectedBy: String,
  },
  baseOptions('opportunity_versions'),
);
OpportunityVersionSchema.index({ opportunityId: 1, version: -1 }, { unique: true });

export const RULE_TYPES = [
  'nationality_include',
  'nationality_exclude',
  'residence_include',
  'residence_exclude',
  'degree_level',
  'prior_degree_required',
  'min_classification',
  'min_gpa',
  'subject_area',
  'min_work_experience_years',
  'min_research_experience',
  'min_publications',
  'max_years_since_degree',
  'max_age',
  'language',
  'financial_need',
  'no_prior_award',
  'other',
] as const;

export const EligibilityRuleSchema = new Schema(
  {
    opportunityId: { type: Schema.Types.ObjectId, ref: 'FundingOpportunity', required: true },
    rules: [
      {
        _id: false,
        type: { type: String, enum: RULE_TYPES, required: true },
        params: { type: Schema.Types.Mixed },
        mandatory: { type: Boolean, default: true },
        sourceText: { type: String, maxlength: 2000 },
        confidence: { type: Number, default: 0.7 },
      },
    ],
    extractedBy: { type: String, enum: ['connector', 'ai', 'heuristic', 'manual'], required: true },
    rulesVersion: { type: Number, default: 1 },
  },
  baseOptions('eligibility_rules'),
);
EligibilityRuleSchema.index({ opportunityId: 1 }, { unique: true });

export const OpportunityVerificationSchema = new Schema(
  {
    opportunityId: { type: Schema.Types.ObjectId, ref: 'FundingOpportunity', required: true },
    checkedUrl: String,
    finalUrl: String,
    httpStatus: Number,
    officialDomain: Boolean,
    contentHash: String,
    outcome: { type: String, enum: ['verified', 'changed', 'unreachable', 'expired', 'withdrawn', 'blocked'], required: true },
    notes: String,
    trigger: { type: String, enum: ['scheduled', 'user', 'ingest'], default: 'scheduled' },
  },
  baseOptions('opportunity_verifications'),
);
OpportunityVerificationSchema.index({ opportunityId: 1, createdAt: -1 });
