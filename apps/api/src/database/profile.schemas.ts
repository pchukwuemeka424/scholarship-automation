import { Schema } from 'mongoose';
import { baseOptions, profileRecordSchema, SCHEMA_VERSION } from './schema-helpers';

const dateRange = {
  startDate: String, // ISO partial date: YYYY or YYYY-MM or YYYY-MM-DD
  endDate: String,
  isOngoing: { type: Boolean, default: false },
};

export const EducationSchema = profileRecordSchema('education_history', {
  degreeLevel: { type: String, enum: ['secondary', 'diploma', 'undergraduate', 'masters', 'phd', 'postdoc', 'other', null] },
  degreeName: { type: String, maxlength: 300 },
  subject: { type: String, maxlength: 300 },
  institution: { type: String, maxlength: 300 },
  country: { type: String, maxlength: 100 },
  ...dateRange,
  classification: { type: String, maxlength: 120 },
  gpa: { value: Number, scale: Number, raw: String },
  gradingSystem: { type: String, maxlength: 120 },
  thesisTitle: { type: String, maxlength: 500 },
});

export const EmploymentSchema = profileRecordSchema('employment_history', {
  employer: { type: String, maxlength: 300 },
  title: { type: String, maxlength: 300 },
  location: { type: String, maxlength: 200 },
  ...dateRange,
  responsibilities: [{ type: String, maxlength: 1000 }],
  achievements: [{ type: String, maxlength: 1000 }],
  isAcademic: Boolean,
});

export const ResearchExperienceSchema = profileRecordSchema('research_experience', {
  title: { type: String, maxlength: 500 },
  institution: { type: String, maxlength: 300 },
  role: { type: String, maxlength: 200 },
  ...dateRange,
  topics: [String],
  methodologies: [String],
  responsibilities: [{ type: String, maxlength: 1000 }],
  achievements: [{ type: String, maxlength: 1000 }],
  supervisor: { type: String, maxlength: 200 },
});

export const PublicationSchema = profileRecordSchema('publications', {
  title: { type: String, required: true, maxlength: 1000 },
  authors: [String],
  authorPosition: Number,
  venue: { type: String, maxlength: 500 },
  venueType: { type: String, enum: ['journal', 'conference', 'book', 'chapter', 'preprint', 'thesis', 'report', 'other', null] },
  publicationDate: String,
  doi: { type: String, match: /^10\.\d{4,9}\/\S+$/ },
  doiVerified: { type: Boolean, default: false },
  url: String,
  citationCount: Number,
  citationSource: String,
  citationCheckedAt: Date,
  publicationStatus: { type: String, enum: ['published', 'accepted', 'under_review', 'in_preparation', null] },
});
PublicationSchema.index({ userId: 1, doi: 1 }, { sparse: true });

export const CertificationSchema = profileRecordSchema('certifications', {
  kind: { type: String, enum: ['certification', 'membership', 'license'], default: 'certification' },
  name: { type: String, maxlength: 300 },
  issuer: { type: String, maxlength: 300 },
  issuedDate: String,
  expiryDate: String,
});

export const AwardSchema = profileRecordSchema('awards', {
  kind: { type: String, enum: ['award', 'scholarship', 'grant', 'competition', 'recognition', 'fellowship'], default: 'award' },
  title: { type: String, maxlength: 500 },
  issuer: { type: String, maxlength: 300 },
  date: String,
  amount: { value: Number, currency: String },
  description: { type: String, maxlength: 1500 },
});

export const SkillSchema = profileRecordSchema('skills', {
  name: { type: String, maxlength: 200 },
  category: { type: String, enum: ['technical', 'research', 'language', 'soft', 'other'], default: 'technical' },
  proficiency: { type: String, maxlength: 100 },
});
SkillSchema.index({ userId: 1, name: 1 });

export const LeadershipSchema = profileRecordSchema('leadership_experience', {
  kind: { type: String, enum: ['leadership', 'teaching', 'mentoring'], default: 'leadership' },
  role: { type: String, maxlength: 300 },
  organisation: { type: String, maxlength: 300 },
  ...dateRange,
  description: { type: String, maxlength: 2000 },
});

export const VolunteeringSchema = profileRecordSchema('volunteering_experience', {
  role: { type: String, maxlength: 300 },
  organisation: { type: String, maxlength: 300 },
  ...dateRange,
  description: { type: String, maxlength: 2000 },
});

export const ResearchInterestSchema = profileRecordSchema('research_interests', {
  topic: { type: String, required: true, maxlength: 300 },
  keywords: [String],
  embedding: { type: [Number], select: false },
});

export const CvDocumentSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    storageKey: { type: String, required: true },
    storageDriver: { type: String, enum: ['local', 'r2'], required: true },
    originalFilename: { type: String, maxlength: 255 },
    mimeType: { type: String, enum: ['application/pdf', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'] },
    sizeBytes: Number,
    sha256: String,
    scan: {
      status: { type: String, enum: ['clean', 'structural_only', 'rejected'] },
      engine: String,
      findings: [String],
      scannedAt: Date,
    },
    retainUntil: Date,
    deletedAt: Date,
    isCurrent: { type: Boolean, default: true },
    schemaVersion: { type: Number, default: SCHEMA_VERSION },
  },
  baseOptions('cv_documents'),
);
CvDocumentSchema.index({ userId: 1, isCurrent: 1 });
CvDocumentSchema.index({ retainUntil: 1, deletedAt: 1 });

export const CV_JOB_STATUSES = [
  'queued',
  'scanning',
  'extracting_text',
  'ai_extraction',
  'normalising',
  'awaiting_review',
  'confirmed',
  'failed',
] as const;

export const CvProcessingJobSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    cvDocumentId: { type: Schema.Types.ObjectId, ref: 'CvDocument', required: true },
    status: { type: String, enum: CV_JOB_STATUSES, default: 'queued' },
    steps: [{ _id: false, step: String, status: String, at: Date, detail: String }],
    textStats: { characters: Number, pages: Number, usedOcr: Boolean, sections: [String] },
    method: { type: String, enum: ['ai', 'heuristic'] },
    extraction: { type: Schema.Types.Mixed },
    validationIssues: [{ _id: false, path: String, issue: String, severity: String }],
    duplicates: [{ _id: false, section: String, existingId: String, path: String }],
    missingFields: [String],
    questions: [{ _id: false, key: String, question: String, reason: String }],
    confidence: Number,
    injectionFlags: [String],
    error: String,
    completedAt: Date,
  },
  baseOptions('cv_processing_jobs'),
);
CvProcessingJobSchema.index({ userId: 1, createdAt: -1 });
