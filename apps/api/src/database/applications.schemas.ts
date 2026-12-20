import { Schema } from 'mongoose';
import { baseOptions, SCHEMA_VERSION } from './schema-helpers';

export const APPLICATION_STATUSES = [
  'discovered',
  'eligibility_assessed',
  'shortlisted',
  'preparation_in_progress',
  'awaiting_approval',
  'ready_for_submission',
  'submitted',
  'under_review',
  'additional_information_requested',
  'interview_invited',
  'offered',
  'rejected',
  'waitlisted',
  'withdrawn',
  'closed',
] as const;
export type ApplicationStatus = (typeof APPLICATION_STATUSES)[number];

export const ApplicationSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    opportunityId: { type: Schema.Types.ObjectId, ref: 'FundingOpportunity', required: true },
    status: { type: String, enum: APPLICATION_STATUSES, default: 'discovered' },
    priority: { type: String, enum: ['high', 'medium', 'low'], default: 'medium' },
    notes: { type: String, maxlength: 5000 },
    portalUrl: String,
    deadline: Date,
    readiness: { score: Number, assessedAt: Date, blockers: [String], warnings: [String], aiReview: { type: Schema.Types.Mixed } },
    approvals: [
      {
        _id: false,
        kind: { type: String, enum: ['final_submission', 'declaration', 'attestation', 'referee_details', 'financial_declaration', 'data_disclosure', 'documents'] },
        statement: String,
        approvedAt: Date,
        consentRecordId: { type: Schema.Types.ObjectId, ref: 'ConsentRecord' },
        contentHash: String,
      },
    ],
    submission: {
      mode: { type: String, enum: ['automated', 'guided', 'manual'] },
      submittedAt: Date,
      reference: String,
      confirmationEvidence: String,
    },
    schemaVersion: { type: Number, default: SCHEMA_VERSION },
  },
  baseOptions('applications'),
);
ApplicationSchema.index({ userId: 1, opportunityId: 1 }, { unique: true });
ApplicationSchema.index({ userId: 1, status: 1, deadline: 1 });

export const DOCUMENT_TYPES = [
  'academic_cv',
  'personal_statement',
  'statement_of_purpose',
  'motivation_letter',
  'scholarship_essay',
  'research_proposal',
  'cover_letter',
  'research_impact_statement',
  'leadership_statement',
  'funding_justification',
  'supervisor_enquiry_email',
] as const;

export const ApplicationDocumentSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    applicationId: { type: Schema.Types.ObjectId, ref: 'Application', required: true },
    type: { type: String, enum: DOCUMENT_TYPES, required: true },
    title: String,
    wordLimit: Number,
    currentVersion: { type: Number, default: 0 },
    status: { type: String, enum: ['draft', 'awaiting_approval', 'approved', 'archived'], default: 'draft' },
    approvedVersion: Number,
  },
  baseOptions('application_documents'),
);
ApplicationDocumentSchema.index({ applicationId: 1, type: 1 });

export const ApplicationVersionSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    applicationId: { type: Schema.Types.ObjectId, ref: 'Application', required: true },
    documentId: { type: Schema.Types.ObjectId, ref: 'ApplicationDocument', required: true },
    version: { type: Number, required: true },
    content: { type: String, maxlength: 60000 },
    wordCount: Number,
    createdBy: { type: String, enum: ['agent', 'user'], required: true },
    traceability: [
      {
        _id: false,
        claim: String,
        evidenceCollection: String,
        evidenceId: String,
        evidenceText: String,
      },
    ],
    checks: {
      unsupportedClaims: [String],
      inconsistencies: [String],
      grammarIssues: [String],
      formattingIssues: [String],
      withinWordLimit: Boolean,
      missingSections: [String],
    },
    changeSummary: String,
  },
  baseOptions('application_versions'),
);
ApplicationVersionSchema.index({ documentId: 1, version: -1 }, { unique: true });

export const ApplicationAnswerSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    applicationId: { type: Schema.Types.ObjectId, ref: 'Application', required: true },
    question: { type: String, required: true, maxlength: 2000 },
    wordLimit: Number,
    mandatory: Boolean,
    answer: { type: String, maxlength: 20000 },
    version: { type: Number, default: 1 },
    status: { type: String, enum: ['draft', 'approved'], default: 'draft' },
    traceability: [{ _id: false, claim: String, evidenceCollection: String, evidenceId: String }],
  },
  baseOptions('application_answers'),
);
ApplicationAnswerSchema.index({ applicationId: 1 });

export const SubmissionRecordSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    applicationId: { type: Schema.Types.ObjectId, ref: 'Application', required: true },
    attempt: { type: Number, default: 1 },
    mode: { type: String, enum: ['automated', 'guided'], required: true },
    status: {
      type: String,
      enum: ['analysing', 'prepared', 'awaiting_approval', 'submitting', 'submitted', 'guided', 'blocked', 'failed'],
      default: 'analysing',
    },
    portalUrl: String,
    portalDomain: String,
    blockers: [String],
    fields: [
      {
        _id: false,
        selector: String,
        label: String,
        type: { type: String },
        required: Boolean,
        mappedFrom: String,
        value: String,
        filled: Boolean,
        sensitive: Boolean,
      },
    ],
    screenshots: [{ _id: false, storageKey: String, label: String, at: Date }],
    guidedSteps: [String],
    confirmationRef: String,
    error: String,
    approvedAt: Date,
    idempotencyKey: String,
  },
  baseOptions('submission_records'),
);
SubmissionRecordSchema.index({ applicationId: 1, attempt: -1 });
SubmissionRecordSchema.index({ idempotencyKey: 1 }, { unique: true, sparse: true });

export const ApplicationEventSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    applicationId: { type: Schema.Types.ObjectId, ref: 'Application', required: true },
    type: { type: String, required: true },
    from: String,
    to: String,
    actor: String,
    data: { type: Schema.Types.Mixed },
  },
  { ...baseOptions('application_events'), timestamps: { createdAt: true, updatedAt: false } },
);
ApplicationEventSchema.index({ applicationId: 1, createdAt: -1 });
