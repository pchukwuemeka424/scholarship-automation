import { Schema, SchemaDefinition } from 'mongoose';

export const SCHEMA_VERSION = 1;

export const VERIFICATION_STATUSES = ['unverified', 'user_confirmed', 'externally_verified', 'disputed'] as const;
export const RECORD_SOURCES = ['cv', 'user', 'orcid', 'openalex', 'crossref', 'google_scholar', 'researchgate', 'ai_inferred'] as const;
export const RECORD_STATUSES = ['pending_review', 'confirmed', 'rejected', 'superseded'] as const;

export const ProvenanceSchema = new Schema(
  {
    source: { type: String, enum: RECORD_SOURCES, required: true },
    sourceRef: { type: String, maxlength: 2000 },
    cvDocumentId: { type: Schema.Types.ObjectId, ref: 'CvDocument' },
    extractedAt: { type: Date, default: () => new Date() },
    extractionMethod: { type: String, enum: ['ai', 'heuristic', 'manual', 'api'], default: 'manual' },
    verificationStatus: { type: String, enum: VERIFICATION_STATUSES, default: 'unverified' },
    confidence: { type: Number, min: 0, max: 1, default: 1 },
    userConfirmed: { type: Boolean, default: false },
    confirmedAt: Date,
  },
  { _id: false },
);

export function baseOptions(collection: string) {
  return {
    collection,
    timestamps: true,
    versionKey: false as const,
    minimize: false,
    toJSON: {
      virtuals: true,
      transform: (_doc: unknown, ret: Record<string, unknown>) => {
        ret.id = String(ret._id);
        delete ret._id;
        return ret;
      },
    },
  };
}

/** Schema for a per-user academic profile record extracted from a CV or entered by the user. */
export function profileRecordSchema(collection: string, fields: SchemaDefinition): Schema {
  const schema = new Schema(
    {
      userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
      status: { type: String, enum: RECORD_STATUSES, default: 'pending_review', index: true },
      supersedesId: { type: Schema.Types.ObjectId },
      provenance: { type: ProvenanceSchema, required: true },
      schemaVersion: { type: Number, default: SCHEMA_VERSION },
      ...fields,
    },
    baseOptions(collection),
  );
  schema.index({ userId: 1, status: 1, updatedAt: -1 });
  return schema;
}
