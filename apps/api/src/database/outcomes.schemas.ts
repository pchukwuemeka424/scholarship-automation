import { Schema } from 'mongoose';
import { baseOptions } from './schema-helpers';

export const EmailRecordSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    applicationId: { type: Schema.Types.ObjectId, ref: 'Application' },
    kind: {
      type: String,
      enum: ['university_enquiry', 'supervisor_enquiry', 'funding_clarification', 'followup', 'interview_response', 'acceptance', 'extension_request', 'other'],
      required: true,
    },
    direction: { type: String, enum: ['outbound', 'inbound'], default: 'outbound' },
    to: String,
    from: String,
    subject: { type: String, maxlength: 500 },
    body: { type: String, maxlength: 20000 },
    status: { type: String, enum: ['draft', 'approved', 'sending', 'sent', 'failed', 'received'], default: 'draft' },
    approvedAt: Date,
    sentAt: Date,
    receivedAt: Date,
    inReplyTo: { type: Schema.Types.ObjectId, ref: 'EmailRecord' },
    providerMessageId: String,
    error: String,
    generatedBy: { type: String, enum: ['agent', 'user'] },
  },
  baseOptions('email_records'),
);
EmailRecordSchema.index({ userId: 1, createdAt: -1 });

export const FollowupSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    emailRecordId: { type: Schema.Types.ObjectId, ref: 'EmailRecord' },
    applicationId: { type: Schema.Types.ObjectId, ref: 'Application' },
    reason: String,
    dueAt: { type: Date, required: true },
    status: { type: String, enum: ['pending', 'drafted', 'done', 'cancelled'], default: 'pending' },
    draftEmailId: { type: Schema.Types.ObjectId, ref: 'EmailRecord' },
  },
  baseOptions('followups'),
);
FollowupSchema.index({ userId: 1, status: 1, dueAt: 1 });

export const ApplicationDecisionSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    applicationId: { type: Schema.Types.ObjectId, ref: 'Application', required: true },
    decision: { type: String, enum: ['offered', 'rejected', 'waitlisted', 'interview_invited', 'additional_information_requested', 'under_review'], required: true },
    evidence: { type: String, required: true, maxlength: 4000 },
    evidenceSource: { type: String, enum: ['user_reported', 'email', 'portal'], default: 'user_reported' },
    feedback: { type: String, maxlength: 10000 },
    reasons: [{ _id: false, category: String, detail: String }],
    decidedAt: Date,
  },
  baseOptions('application_decisions'),
);
ApplicationDecisionSchema.index({ userId: 1, createdAt: -1 });

export const FundingAwardSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    applicationId: { type: Schema.Types.ObjectId, ref: 'Application' },
    opportunityId: { type: Schema.Types.ObjectId, ref: 'FundingOpportunity' },
    title: { type: String, required: true },
    funder: String,
    amount: { value: Number, currency: String, period: String },
    tuitionCoverage: { type: String, enum: ['full', 'partial', 'none', 'unknown'], default: 'unknown' },
    stipend: { value: Number, currency: String, period: String },
    startDate: Date,
    endDate: Date,
    acceptanceDeadline: Date,
    conditions: [String],
    status: { type: String, enum: ['offered', 'accepted', 'declined', 'active', 'completed', 'terminated'], default: 'offered' },
  },
  baseOptions('funding_awards'),
);
FundingAwardSchema.index({ userId: 1, status: 1 });

export const FundingRenewalSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    awardId: { type: Schema.Types.ObjectId, ref: 'FundingAward', required: true },
    type: { type: String, enum: ['renewal', 'progress_report', 'grant_report', 'expenditure_milestone', 'acceptance'], required: true },
    title: String,
    dueAt: { type: Date, required: true },
    status: { type: String, enum: ['upcoming', 'completed', 'missed'], default: 'upcoming' },
    notes: String,
    lastNotifiedAt: Date,
  },
  baseOptions('funding_renewals'),
);
FundingRenewalSchema.index({ userId: 1, status: 1, dueAt: 1 });
