"use client";

import { useState } from "react";
import { Button, Dialog, Field, Input, Select, Textarea } from "@/components/ui";

export const SECTIONS = [
  "education",
  "researchExperience",
  "researchInterests",
  "publications",
  "employment",
  "certifications",
  "awards",
  "skills",
  "leadership",
  "volunteering",
] as const;
export type Section = (typeof SECTIONS)[number];

export const SECTION_LABELS: Record<Section, string> = {
  education: "Education",
  researchExperience: "Research experience",
  researchInterests: "Research interests",
  publications: "Publications",
  employment: "Employment",
  certifications: "Certifications & memberships",
  awards: "Awards & scholarships",
  skills: "Skills & languages",
  leadership: "Leadership & teaching",
  volunteering: "Volunteering",
};

export type ProfileRecord = Record<string, any> & {
  _id?: string;
  id?: string;
  status?: string;
  provenance?: { source?: string; confidence?: number; userConfirmed?: boolean; extractionMethod?: string; sourceRef?: string; verificationStatus?: string };
};

const period = (r: ProfileRecord) => {
  if (!r.startDate && !r.endDate) return "";
  return `${r.startDate ?? "?"} – ${r.isOngoing ? "present" : (r.endDate ?? "?")}`;
};

export function recordTitle(section: Section, r: ProfileRecord): string {
  switch (section) {
    case "education":
      return [r.degreeName || r.degreeLevel, r.subject].filter(Boolean).join(" in ") || "Qualification";
    case "researchExperience":
      return r.title || r.role || "Research experience";
    case "researchInterests":
      return r.topic;
    case "publications":
      return r.title;
    case "employment":
      return [r.title, r.employer].filter(Boolean).join(" · ") || "Position";
    case "certifications":
      return r.name;
    case "awards":
      return r.title;
    case "skills":
      return r.name;
    case "leadership":
    case "volunteering":
      return [r.role, r.organisation].filter(Boolean).join(" · ") || "Activity";
  }
}

export function recordSubtitle(section: Section, r: ProfileRecord): string {
  switch (section) {
    case "education":
      return [r.institution, r.country, period(r), r.classification, r.gpa?.raw ?? (r.gpa?.value != null ? `GPA ${r.gpa.value}${r.gpa.scale ? `/${r.gpa.scale}` : ""}` : null)].filter(Boolean).join(" · ");
    case "researchExperience":
      return [r.role && r.title ? r.role : null, r.institution, period(r)].filter(Boolean).join(" · ");
    case "researchInterests":
      return (r.keywords ?? []).join(", ");
    case "publications":
      return [r.venue, r.publicationDate, r.publicationStatus?.replace(/_/g, " "), r.doi ? `DOI ${r.doi}` : null].filter(Boolean).join(" · ");
    case "employment":
      return [r.location, period(r)].filter(Boolean).join(" · ");
    case "certifications":
      return [r.kind, r.issuer, r.issuedDate].filter(Boolean).join(" · ");
    case "awards":
      return [r.kind, r.issuer, r.date, r.amount?.value != null ? `${r.amount.currency ?? ""} ${r.amount.value.toLocaleString()}` : null].filter(Boolean).join(" · ");
    case "skills":
      return [r.category, r.proficiency].filter(Boolean).join(" · ");
    case "leadership":
      return [r.kind, period(r)].filter(Boolean).join(" · ");
    case "volunteering":
      return period(r);
  }
}

type FieldDef = { key: string; label: string; type?: "text" | "textarea" | "date" | "list" | "bool" | "number" | "select"; options?: string[] };
const dates: FieldDef[] = [
  { key: "startDate", label: "Start (YYYY or YYYY-MM)", type: "date" },
  { key: "endDate", label: "End (YYYY or YYYY-MM)", type: "date" },
  { key: "isOngoing", label: "Ongoing", type: "bool" },
];

export const SECTION_FIELDS: Record<Section, FieldDef[]> = {
  education: [
    { key: "degreeLevel", label: "Level", type: "select", options: ["secondary", "diploma", "undergraduate", "masters", "phd", "postdoc", "other"] },
    { key: "degreeName", label: "Degree name" },
    { key: "subject", label: "Subject" },
    { key: "institution", label: "Institution" },
    { key: "country", label: "Country" },
    ...dates,
    { key: "classification", label: "Classification / result" },
    { key: "thesisTitle", label: "Thesis title" },
  ],
  researchExperience: [
    { key: "title", label: "Project / title" },
    { key: "role", label: "Role" },
    { key: "institution", label: "Institution" },
    { key: "supervisor", label: "Supervisor" },
    ...dates,
    { key: "topics", label: "Topics (one per line)", type: "list" },
    { key: "methodologies", label: "Methods (one per line)", type: "list" },
    { key: "responsibilities", label: "Responsibilities (one per line)", type: "list" },
    { key: "achievements", label: "Achievements (one per line)", type: "list" },
  ],
  researchInterests: [
    { key: "topic", label: "Topic" },
    { key: "keywords", label: "Keywords (one per line)", type: "list" },
  ],
  publications: [
    { key: "title", label: "Title", type: "textarea" },
    { key: "authors", label: "Authors (one per line)", type: "list" },
    { key: "venue", label: "Venue" },
    { key: "venueType", label: "Venue type", type: "select", options: ["journal", "conference", "book", "chapter", "preprint", "thesis", "report", "other"] },
    { key: "publicationDate", label: "Date (YYYY or YYYY-MM)", type: "date" },
    { key: "publicationStatus", label: "Status", type: "select", options: ["published", "accepted", "under_review", "in_preparation"] },
    { key: "doi", label: "DOI (10.xxxx/...)" },
    { key: "url", label: "URL" },
  ],
  employment: [
    { key: "title", label: "Job title" },
    { key: "employer", label: "Employer" },
    { key: "location", label: "Location" },
    ...dates,
    { key: "isAcademic", label: "Academic position", type: "bool" },
    { key: "responsibilities", label: "Responsibilities (one per line)", type: "list" },
    { key: "achievements", label: "Achievements (one per line)", type: "list" },
  ],
  certifications: [
    { key: "kind", label: "Type", type: "select", options: ["certification", "membership", "license"] },
    { key: "name", label: "Name" },
    { key: "issuer", label: "Issuer" },
    { key: "issuedDate", label: "Issued (YYYY or YYYY-MM)", type: "date" },
    { key: "expiryDate", label: "Expires (YYYY or YYYY-MM)", type: "date" },
  ],
  awards: [
    { key: "kind", label: "Type", type: "select", options: ["award", "scholarship", "grant", "competition", "recognition", "fellowship"] },
    { key: "title", label: "Title" },
    { key: "issuer", label: "Issuer" },
    { key: "date", label: "Date (YYYY or YYYY-MM)", type: "date" },
    { key: "description", label: "Description", type: "textarea" },
  ],
  skills: [
    { key: "name", label: "Skill" },
    { key: "category", label: "Category", type: "select", options: ["technical", "research", "language", "soft", "other"] },
    { key: "proficiency", label: "Proficiency" },
  ],
  leadership: [
    { key: "kind", label: "Type", type: "select", options: ["leadership", "teaching", "mentoring"] },
    { key: "role", label: "Role" },
    { key: "organisation", label: "Organisation" },
    ...dates,
    { key: "description", label: "Description", type: "textarea" },
  ],
  volunteering: [
    { key: "role", label: "Role" },
    { key: "organisation", label: "Organisation" },
    ...dates,
    { key: "description", label: "Description", type: "textarea" },
  ],
};

/** Builds a patch containing only fields the user changed, in the shape the API validates. */
function diff(fields: FieldDef[], original: ProfileRecord, values: Record<string, unknown>) {
  const patch: Record<string, unknown> = {};
  for (const f of fields) {
    const v = values[f.key];
    const o = original[f.key];
    let next: unknown;
    if (f.type === "list") next = String(v ?? "").split("\n").map((s) => s.trim()).filter(Boolean);
    else if (f.type === "bool") next = Boolean(v);
    else next = String(v ?? "").trim() || null;
    const same = JSON.stringify(next ?? null) === JSON.stringify(o ?? (f.type === "list" ? [] : f.type === "bool" ? false : null));
    if (!same) patch[f.key] = next;
  }
  return patch;
}

export function RecordEditor({ section, record, open, onClose, onSave, saving, title }: { section: Section; record: ProfileRecord | null; open: boolean; onClose: () => void; onSave: (patch: Record<string, unknown>) => void; saving?: boolean; title?: string }) {
  const fields = SECTION_FIELDS[section];
  const [values, setValues] = useState<Record<string, unknown>>({});
  const [key, setKey] = useState<string | null>(null);
  const recKey = record ? String(record._id ?? record.id ?? "new") : "new";
  if (open && key !== recKey) {
    const init: Record<string, unknown> = {};
    for (const f of fields) {
      const v = record?.[f.key];
      init[f.key] = f.type === "list" ? (v ?? []).join("\n") : f.type === "bool" ? Boolean(v) : (v ?? "");
    }
    setValues(init);
    setKey(recKey);
  }
  if (!open && key !== null) setKey(null);

  const set = (k: string, v: unknown) => setValues((s) => ({ ...s, [k]: v }));

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={title ?? `${record ? "Edit" : "Add"} ${SECTION_LABELS[section].toLowerCase()}`}
      wide
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={saving} onClick={() => onSave(record ? diff(fields, record, values) : diff(fields, {}, values))}>
            Save
          </Button>
        </>
      }
    >
      {record?.provenance?.source === "cv" && record.provenance.sourceRef && (
        <div className="mb-4 rounded-md border border-line bg-surface px-3 py-2 text-xs text-muted">
          <span className="font-medium text-ink">From your CV: </span>“{record.provenance.sourceRef}”
        </div>
      )}
      <div className="grid gap-4 sm:grid-cols-2">
        {fields.map((f) => (
          <div key={f.key} className={f.type === "textarea" || f.type === "list" ? "sm:col-span-2" : ""}>
            {f.type === "bool" ? (
              <label className="flex items-center gap-2 pt-6 text-sm">
                <input type="checkbox" className="accent-brand-600" checked={Boolean(values[f.key])} onChange={(e) => set(f.key, e.target.checked)} />
                {f.label}
              </label>
            ) : (
              <Field label={f.label}>
                {f.type === "select" ? (
                  <Select value={String(values[f.key] ?? "")} onChange={(e) => set(f.key, e.target.value)}>
                    <option value="">—</option>
                    {f.options!.map((o) => (
                      <option key={o} value={o}>
                        {o.replace(/_/g, " ")}
                      </option>
                    ))}
                  </Select>
                ) : f.type === "textarea" || f.type === "list" ? (
                  <Textarea rows={f.type === "list" ? 4 : 3} value={String(values[f.key] ?? "")} onChange={(e) => set(f.key, e.target.value)} />
                ) : (
                  <Input value={String(values[f.key] ?? "")} onChange={(e) => set(f.key, e.target.value)} placeholder={f.type === "date" ? "YYYY-MM" : undefined} />
                )}
              </Field>
            )}
          </div>
        ))}
      </div>
    </Dialog>
  );
}
