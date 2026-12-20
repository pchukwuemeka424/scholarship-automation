import { z } from 'zod';
import type { Db } from '../../database/database.service';
import { parseGpa, squash } from './normaliser';

export const PROFILE_SECTIONS = [
  'education',
  'researchExperience',
  'researchInterests',
  'publications',
  'employment',
  'certifications',
  'awards',
  'skills',
  'leadership',
  'volunteering',
] as const;
export type ProfileSection = (typeof PROFILE_SECTIONS)[number];

export const SECTION_MODEL: Record<ProfileSection, keyof Db> = {
  education: 'education',
  researchExperience: 'researchExperience',
  researchInterests: 'researchInterests',
  publications: 'publications',
  employment: 'employment',
  certifications: 'certifications',
  awards: 'awards',
  skills: 'skills',
  leadership: 'leadership',
  volunteering: 'volunteering',
};

const partialDate = z.string().regex(/^\d{4}(-\d{2}(-\d{2})?)?$/, 'Use YYYY, YYYY-MM or YYYY-MM-DD').nullable();
const dateFields = { startDate: partialDate, endDate: partialDate, isOngoing: z.boolean() };
const s = (max = 300) => z.string().trim().max(max).nullable();
const list = z.array(z.string().trim().max(1000)).max(30);

/** User-editable fields per section. Anything else in a patch is rejected. */
export const SECTION_PATCH_SCHEMAS: Record<ProfileSection, z.ZodObject> = {
  education: z.object({
    degreeLevel: z.enum(['secondary', 'diploma', 'undergraduate', 'masters', 'phd', 'postdoc', 'other']).nullable(),
    degreeName: s(), subject: s(), institution: s(), country: s(100), ...dateFields,
    classification: s(120), gpa: z.object({ value: z.number().min(0).max(100), scale: z.number().min(1).max(100).nullable(), raw: s(50) }).nullable(),
    gradingSystem: s(120), thesisTitle: s(500),
  }).partial(),
  researchExperience: z.object({
    title: s(500), institution: s(), role: s(200), ...dateFields, topics: list, methodologies: list,
    responsibilities: list, achievements: list, supervisor: s(200),
  }).partial(),
  researchInterests: z.object({ topic: z.string().trim().min(2).max(300), keywords: list }).partial(),
  publications: z.object({
    title: z.string().trim().min(3).max(1000), authors: z.array(z.string().max(200)).max(100), authorPosition: z.number().int().min(1).nullable(),
    venue: s(500), venueType: z.enum(['journal', 'conference', 'book', 'chapter', 'preprint', 'thesis', 'report', 'other']).nullable(),
    publicationDate: partialDate, doi: z.string().regex(/^10\.\d{4,9}\/\S+$/i).nullable(), url: z.url().nullable(),
    publicationStatus: z.enum(['published', 'accepted', 'under_review', 'in_preparation']).nullable(),
  }).partial(),
  employment: z.object({
    employer: s(), title: s(), location: s(200), ...dateFields, responsibilities: list, achievements: list, isAcademic: z.boolean(),
  }).partial(),
  certifications: z.object({
    kind: z.enum(['certification', 'membership', 'license']), name: z.string().trim().min(2).max(300), issuer: s(), issuedDate: partialDate, expiryDate: partialDate,
  }).partial(),
  awards: z.object({
    kind: z.enum(['award', 'scholarship', 'grant', 'competition', 'recognition', 'fellowship']), title: z.string().trim().min(2).max(500),
    issuer: s(), date: partialDate, amount: z.object({ value: z.number().min(0), currency: z.string().max(3) }).nullable(), description: s(1500),
  }).partial(),
  skills: z.object({ name: z.string().trim().min(1).max(200), category: z.enum(['technical', 'research', 'language', 'soft', 'other']), proficiency: s(100) }).partial(),
  leadership: z.object({ kind: z.enum(['leadership', 'teaching', 'mentoring']), role: s(), organisation: s(), ...dateFields, description: s(2000) }).partial(),
  volunteering: z.object({ role: s(), organisation: s(), ...dateFields, description: s(2000) }).partial(),
};

/** Identity key used to detect the same real-world record across CV uploads. */
export function recordKey(section: ProfileSection, r: Record<string, unknown>): string {
  const k = (...vals: unknown[]) => squash(vals.map((v) => (v ?? '') as string).join(' '));
  switch (section) {
    case 'education':
      return k(r.degreeLevel, r.institution, r.subject);
    case 'publications':
      return (r.doi as string) || k(r.title);
    case 'employment':
      return k(r.employer, r.title);
    case 'researchExperience':
      return k(r.title, r.institution);
    case 'researchInterests':
      return k(r.topic);
    case 'skills':
      return k(r.name);
    case 'certifications':
      return k(r.name);
    case 'awards':
      return k(r.title);
    case 'leadership':
    case 'volunteering':
      return k(r.role, r.organisation);
  }
}

function parseAmount(raw: string | null | undefined) {
  if (!raw) return undefined;
  const sym: Record<string, string> = { $: 'USD', '£': 'GBP', '€': 'EUR', '₦': 'NGN' };
  const m = raw.match(/([$£€₦]|[A-Z]{3})\s?([\d,]+(?:\.\d+)?)/);
  if (!m) return undefined;
  return { value: Number(m[2].replace(/,/g, '')), currency: sym[m[1]] ?? m[1] };
}

/** Convert an extracted item to the DB field shape (without provenance). */
export function toRecordFields(section: ProfileSection, item: Record<string, unknown>): Record<string, unknown> {
  const { sourceText: _s, confidence: _c, gpaRaw, amountRaw, ...rest } = item as Record<string, unknown> & { gpaRaw?: string; amountRaw?: string };
  if (section === 'education') {
    const gpa = parseGpa(gpaRaw);
    return { ...rest, gpa: gpa ? { value: gpa.value, scale: gpa.scale, raw: gpa.raw } : undefined };
  }
  if (section === 'awards') return { ...rest, amount: parseAmount(amountRaw) };
  return rest;
}
