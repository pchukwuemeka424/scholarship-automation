import { Schema } from 'mongoose';
import { baseOptions } from './schema-helpers';

export const ELIGIBILITY_OUTCOMES = ['eligible', 'potentially_eligible', 'ineligible', 'requires_clarification'] as const;
export type EligibilityOutcome = (typeof ELIGIBILITY_OUTCOMES)[number];

const CriterionSchema = new Schema(
  {
    rule: String,
    requirement: String,
    detail: String,
    evidence: String,
    sourceText: String,
  },
  { _id: false },
);

export const EligibilityAssessmentSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    opportunityId: { type: Schema.Types.ObjectId, ref: 'FundingOpportunity', required: true },
    outcome: { type: String, enum: ELIGIBILITY_OUTCOMES, required: true },
    eligibilityScore: { type: Number, min: 0, max: 100 },
    met: [CriterionSchema],
    notMet: [CriterionSchema],
    missing: [CriterionSchema],
    uncertain: [CriterionSchema],
    officialEvidence: [{ _id: false, url: String, excerpt: String }],
    nextAction: String,
    semantic: {
      used: Boolean,
      relevance: Number,
      rationale: String,
      error: String,
    },
    profileVersion: Number,
    rulesVersion: Number,
  },
  baseOptions('eligibility_assessments'),
);
EligibilityAssessmentSchema.index({ userId: 1, opportunityId: 1 }, { unique: true });
EligibilityAssessmentSchema.index({ userId: 1, outcome: 1, updatedAt: -1 });

export const OpportunityMatchSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    opportunityId: { type: Schema.Types.ObjectId, ref: 'FundingOpportunity', required: true },
    relevance: { type: Number, min: 0, max: 100 },
    relevanceFactors: [{ _id: false, factor: String, weight: Number, score: Number, note: String }],
    eligibilityOutcome: String,
    eligibilityScore: { type: Number, min: 0, max: 100 },
    status: { type: String, enum: ['new', 'viewed', 'shortlisted', 'dismissed', 'applied'], default: 'new' },
    notifiedAt: Date,
  },
  baseOptions('opportunity_matches'),
);
OpportunityMatchSchema.index({ userId: 1, opportunityId: 1 }, { unique: true });
OpportunityMatchSchema.index({ userId: 1, status: 1, relevance: -1 });
OpportunityMatchSchema.index({ userId: 1, status: 1, eligibilityScore: -1 });

export const CvGapReportSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    opportunityId: { type: Schema.Types.ObjectId, ref: 'FundingOpportunity' },
    scope: { type: String, enum: ['general', 'opportunity'], required: true },
    scores: {
      completeness: Number,
      academicStrength: { level: String, rationale: String },
      researchReadiness: { level: String, rationale: String },
      applicationReadiness: Number,
    },
    gaps: [
      {
        _id: false,
        requirement: String,
        existingEvidence: String,
        gap: String,
        severity: { type: String, enum: ['critical', 'high', 'medium', 'low'] },
        explanation: String,
        recommendedAction: String,
        needsClarification: Boolean,
        category: String,
      },
    ],
    strengths: [String],
    method: { type: String, enum: ['rules', 'rules+ai'] },
    profileVersion: Number,
  },
  baseOptions('cv_gap_reports'),
);
CvGapReportSchema.index({ userId: 1, scope: 1, opportunityId: 1, createdAt: -1 });

export const CvImprovementSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    mode: { type: String, enum: ['general', 'scholarship', 'phd', 'research_grant'], required: true },
    opportunityId: { type: Schema.Types.ObjectId, ref: 'FundingOpportunity' },
    originalCv: String,
    tailoredCv: String,
    traceability: [{ _id: false, claim: String, evidenceCollection: String, evidenceId: String }],
    suggestions: [
      {
        _id: false,
        section: String,
        recordId: String,
        field: String,
        type: { type: String, enum: ['rewrite', 'missing_information', 'formatting', 'highlight', 'ordering'] },
        original: String,
        suggested: String,
        rationale: String,
        status: { type: String, enum: ['pending', 'accepted', 'rejected', 'informational'], default: 'pending' },
        decidedAt: Date,
      },
    ],
    method: { type: String, enum: ['rules', 'rules+ai'] },
    aiError: String,
    profileVersion: Number,
  },
  baseOptions('cv_improvements'),
);
CvImprovementSchema.index({ userId: 1, createdAt: -1 });

export const FundingStrategySchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    targetCost: { amount: Number, currency: String, years: Number },
    packages: [
      {
        _id: false,
        label: String,
        opportunityIds: [{ type: Schema.Types.ObjectId, ref: 'FundingOpportunity' }],
        coverage: { tuition: String, annualStipend: Number, total: Number, currency: String },
        remainingGap: Number,
        compatibility: { type: String, enum: ['compatible', 'verify_with_funders', 'conflicting'] },
        notes: [String],
      },
    ],
    conflicts: [{ _id: false, opportunityIds: [String], reason: String }],
    alternatives: [{ _id: false, opportunityId: String, title: String, reason: String }],
    assumptions: [String],
  },
  baseOptions('funding_strategies'),
);
FundingStrategySchema.index({ userId: 1, createdAt: -1 });

export const ResearchMatchSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    kind: { type: String, enum: ['supervisor', 'research_group', 'funded_project', 'position'], required: true },
    externalId: { type: String, required: true },
    source: { type: String, enum: ['openalex', 'gtr', 'euraxess', 'orcid'], required: true },
    name: String,
    institution: String,
    country: String,
    url: String,
    topics: [String],
    score: Number,
    rationale: String,
    metrics: { type: Schema.Types.Mixed },
    status: { type: String, enum: ['new', 'saved', 'dismissed', 'contacted'], default: 'new' },
  },
  baseOptions('research_matches'),
);
ResearchMatchSchema.index({ userId: 1, kind: 1, source: 1, externalId: 1 }, { unique: true });

export const CompetitivenessReportSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    opportunityId: { type: Schema.Types.ObjectId, ref: 'FundingOpportunity' },
    winProbability: { type: Number, min: 0, max: 100, required: true },
    tier: { type: String, enum: ['strong', 'competitive', 'stretch', 'unlikely'], required: true },
    dimensions: [
      {
        _id: false,
        key: String,
        label: String,
        score: Number,
        maxScore: Number,
        summary: String,
      },
    ],
    weaknesses: [
      {
        _id: false,
        area: String,
        severity: { type: String, enum: ['critical', 'high', 'medium', 'low'] },
        detail: String,
        impact: String,
      },
    ],
    roadmap: [
      {
        _id: false,
        horizon: { type: String, enum: ['30_days', '60_days', '90_days'] },
        action: String,
        expectedGain: String,
      },
    ],
    aiEnriched: { type: Boolean, default: false },
  },
  baseOptions('competitiveness_reports'),
);
CompetitivenessReportSchema.index({ userId: 1, opportunityId: 1, createdAt: -1 });
