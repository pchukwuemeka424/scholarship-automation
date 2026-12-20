"use client";

import { useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, FileUp, Loader2, Pencil, ShieldCheck, Trash2, Undo2, XCircle } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { RecordEditor, recordSubtitle, recordTitle, SECTION_LABELS, SECTIONS, type ProfileRecord, type Section } from "@/components/records";
import { Alert, Badge, Button, Card, CardBody, CardHeader, Field, Input, Progress, Spinner, Switch, Textarea } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { useAction, useApi } from "@/lib/hooks";
import { toast } from "@/lib/toast";
import { cn, humanize } from "@/lib/utils";

export type CvJob = { _id: string; status: string; steps?: { step: string; status: string; detail?: string }[]; error?: string; method?: string; cvDocument?: { originalFilename?: string } } | null;

export function UploadStep({ onUploaded, previousError }: { onUploaded: () => void; previousError?: string }) {
  const input = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [drag, setDrag] = useState(false);
  const upload = useAction(
    (f: File) => {
      const fd = new FormData();
      fd.append("file", f);
      return api.post("/cv/upload", fd);
    },
    { onSuccess: onUploaded },
  );

  const pick = (f?: File | null) => {
    if (!f) return;
    const ok = /\.(pdf|docx)$/i.test(f.name);
    if (!ok) return toast.error("Please upload a PDF or DOCX file.");
    if (f.size > 10 * 1024 * 1024) return toast.error("The file is larger than 10MB.");
    setFile(f);
  };

  return (
    <Card>
      <CardHeader title="Upload your CV" description="PDF or DOCX, up to 10MB. Files are malware-scanned, encrypted at rest and never shared without your permission." />
      <CardBody className="space-y-4">
        {previousError && <Alert tone="danger" title="Your last CV could not be processed">{previousError}</Alert>}
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDrag(true);
          }}
          onDragLeave={() => setDrag(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDrag(false);
            pick(e.dataTransfer.files[0]);
          }}
          onClick={() => input.current?.click()}
          className={cn("flex cursor-pointer flex-col items-center justify-center rounded-lg border-2 border-dashed px-6 py-12 text-center transition-colors", drag ? "border-brand-600 bg-brand-50" : "border-line hover:border-brand-500")}
        >
          <FileUp className="mb-3 h-8 w-8 text-brand-600" />
          <p className="text-sm font-medium text-navy-900">{file ? file.name : "Drop your CV here or click to browse"}</p>
          <p className="mt-1 text-xs text-muted">{file ? `${(file.size / 1024).toFixed(0)} KB` : "Accepted formats: .pdf, .docx"}</p>
          <input ref={input} type="file" accept=".pdf,.docx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document" className="hidden" onChange={(e) => pick(e.target.files?.[0])} />
        </div>
        <div className="flex justify-end">
          <Button disabled={!file} loading={upload.isPending} onClick={() => file && upload.mutate(file)}>
            Upload and analyse
          </Button>
        </div>
      </CardBody>
    </Card>
  );
}

const STEP_LABELS: Record<string, string> = {
  queued: "Waiting to start",
  scanning: "Security scan",
  extracting_text: "Reading your CV",
  ai_extraction: "Extracting your academic profile",
  normalising: "Validating and checking for duplicates",
};

export function ProcessingStep({ onDone }: { onDone: (status: string) => void }) {
  const { data: job } = useApi<CvJob>("/cv/status", { refetchInterval: 2000, staleTime: 0 });
  useEffect(() => {
    if (job && ["awaiting_review", "failed", "confirmed"].includes(job.status)) {
      if (job.status === "failed") toast.error(job.error ?? "CV processing failed");
      onDone(job.status);
    }
  }, [job, onDone]);
  const order = ["queued", "scanning", "extracting_text", "ai_extraction", "normalising"];
  const current = job ? order.indexOf(job.status) : 0;
  return (
    <Card>
      <CardHeader title="Analysing your CV" description={job?.cvDocument?.originalFilename} />
      <CardBody>
        <ul className="space-y-3">
          {order.map((s, i) => (
            <li key={s} className="flex items-center gap-3 text-sm">
              {i < current ? <CheckCircle2 className="h-4 w-4 text-success" /> : i === current ? <Loader2 className="h-4 w-4 animate-spin text-brand-600" /> : <span className="h-4 w-4 rounded-full border border-line" />}
              <span className={i <= current ? "text-ink" : "text-subtle"}>{STEP_LABELS[s]}</span>
            </li>
          ))}
        </ul>
        <p className="mt-6 text-xs text-muted">Nothing extracted is used until you review and confirm it.</p>
      </CardBody>
    </Card>
  );
}

type Extracted = {
  jobId: string;
  method: string;
  confidence?: number;
  personal?: Record<string, { value: string | null; sourceText?: string; confidence?: number }>;
  currentPersonal?: Record<string, string | undefined> | null;
  sections: Record<Section, (ProfileRecord & { currentConfirmed?: ProfileRecord | null })[]>;
  validationIssues?: { path: string; issue: string; severity: string }[];
  duplicates?: { section: string; existingId: string; path: string }[];
  missingFields?: string[];
};

const PERSONAL: { key: string; label: string; multiline?: boolean }[] = [
  { key: "fullName", label: "Full name" },
  { key: "email", label: "Email" },
  { key: "nationality", label: "Nationality" },
  { key: "countryOfResidence", label: "Country of residence" },
  { key: "summary", label: "Profile summary", multiline: true },
];

type Decision = { action: "confirm" | "reject"; patch?: Record<string, unknown> };

export function ReviewStep({ onConfirmed, onReupload }: { onConfirmed: () => void; onReupload?: () => void }) {
  const { data, isPending, error } = useApi<Extracted>("/cv/extracted-profile", { staleTime: Infinity });
  const [personal, setPersonal] = useState<Record<string, string> | null>(null);
  const [decisions, setDecisions] = useState<Record<string, Decision>>({});
  const [editing, setEditing] = useState<{ section: Section; record: ProfileRecord } | null>(null);
  const qc = useQueryClient();

  if (data && personal === null) {
    const init: Record<string, string> = {};
    for (const p of PERSONAL) init[p.key] = data.currentPersonal?.[p.key] ?? data.personal?.[p.key]?.value ?? "";
    setPersonal(init);
  }

  const confirm = useAction(
    () => {
      const personalBody: Record<string, string | null> = {};
      for (const p of PERSONAL) {
        const v = personal?.[p.key]?.trim() ?? "";
        const before = data?.currentPersonal?.[p.key] ?? "";
        if (v && v !== before) personalBody[p.key] = v;
      }
      const records = Object.entries(decisions).map(([key, d]) => {
        const [section, id] = key.split(":");
        return { section, id, action: d.action, ...(d.patch && Object.keys(d.patch).length ? { patch: d.patch } : {}) };
      });
      return api.post<{ confirmed: number; rejected: number; completeness: { score: number } }>("/cv/confirm", { personal: personalBody, records, confirmAllRemaining: true });
    },
    {
      success: (r) => `Profile confirmed: ${r.confirmed} item${r.confirmed === 1 ? "" : "s"} saved. Completeness ${r.completeness.score}%.`,
      onSuccess: () => {
        void qc.invalidateQueries();
        onConfirmed();
      },
    },
  );

  if (isPending) return <Spinner label="Loading extracted profile" />;
  if (error) return <Alert tone="danger" title="Nothing to review">{errorMessage(error)}</Alert>;
  if (!data || !personal) return null;

  const total = SECTIONS.reduce((n, s) => n + (data.sections[s]?.length ?? 0), 0);
  const rejected = Object.values(decisions).filter((d) => d.action === "reject").length;

  return (
    <div className="space-y-6">
      <Alert tone="info" title="Please check everything carefully">
        Extracted using {data.method === "ai" ? "AI-assisted parsing" : "rule-based parsing"}. Edit anything that is wrong and remove anything that isn&apos;t yours. Nationality and residence are never guessed — they only appear if your CV states them explicitly.
      </Alert>
      {!!data.validationIssues?.length && (
        <Card>
          <CardHeader title="Things we noticed" description="Checks applied during extraction" />
          <CardBody>
            <ul className="space-y-1.5 text-sm">
              {data.validationIssues.map((v, i) => (
                <li key={i} className="flex gap-2">
                  <Badge tone={v.severity === "error" ? "danger" : v.severity === "warning" ? "warning" : "neutral"}>{v.severity}</Badge>
                  <span className="text-muted">{v.issue}</span>
                </li>
              ))}
            </ul>
          </CardBody>
        </Card>
      )}
      <Card>
        <CardHeader title="Personal details" />
        <CardBody className="grid gap-4 sm:grid-cols-2">
          {PERSONAL.map((p) => {
            const src = data.personal?.[p.key]?.sourceText;
            return (
              <div key={p.key} className={p.multiline ? "sm:col-span-2" : ""}>
                <Field label={p.label} hint={src ? `From CV: “${src.slice(0, 120)}”` : !personal[p.key] ? "Not found in your CV" : undefined}>
                  {p.multiline ? (
                    <Textarea rows={3} value={personal[p.key]} onChange={(e) => setPersonal({ ...personal, [p.key]: e.target.value })} />
                  ) : (
                    <Input value={personal[p.key]} onChange={(e) => setPersonal({ ...personal, [p.key]: e.target.value })} />
                  )}
                </Field>
              </div>
            );
          })}
        </CardBody>
      </Card>
      {SECTIONS.filter((s) => data.sections[s]?.length).map((section) => (
        <Card key={section}>
          <CardHeader title={SECTION_LABELS[section]} description={`${data.sections[section].length} item${data.sections[section].length === 1 ? "" : "s"} found`} />
          <ul className="divide-y divide-line">
            {data.sections[section].map((r) => {
              const key = `${section}:${r.id}`;
              const d = decisions[key];
              const merged = { ...r, ...(d?.patch ?? {}) };
              const confidence = r.provenance?.confidence;
              return (
                <li key={key} className={cn("flex items-start justify-between gap-4 px-5 py-3", d?.action === "reject" && "bg-surface opacity-60")}>
                  <div className="min-w-0">
                    <p className={cn("text-sm font-medium text-ink", d?.action === "reject" && "line-through")}>{recordTitle(section, merged)}</p>
                    <p className="mt-0.5 text-xs text-muted">{recordSubtitle(section, merged)}</p>
                    <div className="mt-1.5 flex flex-wrap gap-1.5">
                      {r.currentConfirmed && <Badge tone="brand">Updates an existing entry</Badge>}
                      {d?.patch && Object.keys(d.patch).length > 0 && <Badge tone="success">Edited</Badge>}
                      {confidence != null && confidence < 0.6 && <Badge tone="warning">Low confidence — please check</Badge>}
                    </div>
                  </div>
                  <div className="flex shrink-0 gap-1">
                    {d?.action === "reject" ? (
                      <Button size="sm" variant="ghost" onClick={() => setDecisions(({ [key]: _, ...rest }) => rest)}>
                        <Undo2 className="h-4 w-4" /> Undo
                      </Button>
                    ) : (
                      <>
                        <Button size="sm" variant="ghost" onClick={() => setEditing({ section, record: merged })} aria-label="Edit">
                          <Pencil className="h-4 w-4" />
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => setDecisions({ ...decisions, [key]: { action: "reject" } })} aria-label="Not mine — remove">
                          <Trash2 className="h-4 w-4" />
                        </Button>
                      </>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </Card>
      ))}
      {total === 0 && <Alert tone="warning" title="We couldn't find structured sections in your CV">You can still confirm your personal details and add education, publications and experience manually from your Profile page.</Alert>}
      {editing && (
        <RecordEditor
          open
          section={editing.section}
          record={editing.record}
          onClose={() => setEditing(null)}
          onSave={(patch) => {
            const key = `${editing.section}:${editing.record.id}`;
            setDecisions({ ...decisions, [key]: { action: "confirm", patch: { ...(decisions[key]?.patch ?? {}), ...patch } } });
            setEditing(null);
          }}
        />
      )}
      <div className="sticky bottom-0 flex flex-wrap items-center justify-between gap-3 border-t border-line bg-white py-4">
        <p className="text-sm text-muted">
          {total - rejected} of {total} items will be saved to your profile{rejected ? `, ${rejected} removed` : ""}.
        </p>
        <div className="flex gap-2">
          {onReupload && (
            <Button variant="outline" onClick={onReupload}>
              Upload a different CV
            </Button>
          )}
          <Button loading={confirm.isPending} onClick={() => confirm.mutate()}>
            <CheckCircle2 className="h-4 w-4" /> Confirm my profile
          </Button>
        </div>
      </div>
    </div>
  );
}

type Question = { question: { key: string; question: string; reason: string } | null; remaining: number };
const DEGREE_LEVELS = ["undergraduate", "masters", "phd", "postdoc", "researcher", "faculty", "professional"];

export function QuestionsStep({ onDone }: { onDone: () => void }) {
  const { data, isPending } = useApi<Question>("/profile/next-question", { staleTime: 0 });
  const { data: completeness } = useApi<{ score: number }>("/profile/completeness");
  const [text, setText] = useState("");
  const [levels, setLevels] = useState<string[]>([]);
  const answer = useAction((body: { key: string; answer: string | string[] | null }) => api.post<Question>("/profile/answer", body), {
    onSuccess: () => {
      setText("");
      setLevels([]);
    },
  });

  useEffect(() => {
    if (data && !data.question) onDone();
  }, [data, onDone]);

  if (isPending || !data) return <Spinner />;
  if (!data.question) return <Spinner label="Saving" />;
  const q = data.question;
  const isLevels = q.key === "goals.targetDegreeLevels";
  const value = isLevels ? levels : text.trim();

  return (
    <Card>
      <CardHeader title={`Question · ${data.remaining} remaining`} description="Only information that affects your funding eligibility." action={completeness && <span className="text-xs text-muted">Profile {completeness.score}% complete</span>} />
      <CardBody className="space-y-4">
        <p className="text-base font-medium text-navy-900">{q.question}</p>
        <p className="text-sm text-muted">{q.reason}</p>
        {isLevels ? (
          <div className="flex flex-wrap gap-2">
            {DEGREE_LEVELS.map((l) => (
              <button
                key={l}
                type="button"
                onClick={() => setLevels((s) => (s.includes(l) ? s.filter((x) => x !== l) : [...s, l]))}
                className={cn("rounded-full border px-3 py-1.5 text-sm", levels.includes(l) ? "border-brand-600 bg-brand-50 text-brand-700" : "border-line text-muted hover:border-brand-500")}
              >
                {humanize(l)}
              </button>
            ))}
          </div>
        ) : (
          <Input
            value={text}
            onChange={(e) => setText(e.target.value)}
            autoFocus
            placeholder={q.key === "researchInterests" ? "e.g. machine learning, public health, climate adaptation" : "Type your answer"}
            onKeyDown={(e) => e.key === "Enter" && text.trim() && answer.mutate({ key: q.key, answer: text.trim() })}
          />
        )}
        <div className="flex justify-between">
          <Button variant="ghost" disabled={answer.isPending} onClick={() => answer.mutate({ key: q.key, answer: null })}>
            Skip for now
          </Button>
          <Button disabled={!value.length} loading={answer.isPending} onClick={() => answer.mutate({ key: q.key, answer: value })}>
            Continue
          </Button>
        </div>
      </CardBody>
    </Card>
  );
}

type Permissions = { scopes: { scope: string; description: string; granted: boolean }[]; automation?: Record<string, boolean> };

export const AUTOMATION_LABELS: Record<string, { label: string; description: string }> = {
  backgroundDiscovery: { label: "Background discovery", description: "Search official funding sources for new opportunities on a schedule." },
  autoEligibility: { label: "Automatic eligibility checks", description: "Assess new opportunities against your confirmed profile." },
  browserAutomation: { label: "Browser automation for submissions", description: "Fill application portals on your behalf after you approve the final content. Logins, CAPTCHAs and declarations always stay with you." },
  emailIntegration: { label: "Send approved emails", description: "Send emails you have explicitly approved (e.g. to supervisors) via the configured mail server." },
};

export function PermissionsEditor({ compact }: { compact?: boolean }) {
  const { data } = useApi<Permissions>("/privacy/permissions");
  const update = useAction((body: { scopes?: Record<string, boolean>; automation?: Record<string, boolean> }) => api.patch("/privacy/permissions", body), { success: "Permissions updated" });
  if (!data) return <Spinner />;
  return (
    <div className={cn("grid gap-6", !compact && "lg:grid-cols-2")}>
      <div>
        <h3 className="mb-1 text-sm font-semibold text-navy-900">Information the AI may use</h3>
        <p className="mb-2 text-sm text-muted">Every AI request goes through a permission gateway; revoked categories are never sent.</p>
        <div className="divide-y divide-line">
          {data.scopes.map((s) => (
            <Switch key={s.scope} label={humanize(s.scope)} description={s.description} checked={s.granted} disabled={update.isPending} onChange={(v) => update.mutate({ scopes: { [s.scope]: v } })} />
          ))}
        </div>
      </div>
      <div>
        <h3 className="mb-1 text-sm font-semibold text-navy-900">Automation</h3>
        <p className="mb-2 text-sm text-muted">What ScholarPilot may do without asking each time. Final submissions and legal declarations always require your approval.</p>
        <div className="divide-y divide-line">
          {Object.entries(AUTOMATION_LABELS).map(([k, v]) => (
            <Switch key={k} label={v.label} description={v.description} checked={Boolean(data.automation?.[k])} disabled={update.isPending} onChange={(val) => update.mutate({ automation: { [k]: val } })} />
          ))}
        </div>
      </div>
    </div>
  );
}

export function PermissionsStep({ onDone }: { onDone: () => void }) {
  const done = useAction(() => api.patch("/privacy/permissions", {}), { onSuccess: onDone });
  return (
    <Card>
      <CardHeader title="Choose what the AI can access" description="You can change these at any time in Privacy & Settings." action={<ShieldCheck className="h-5 w-5 text-brand-600" />} />
      <CardBody className="space-y-6">
        <PermissionsEditor />
        <div className="flex justify-end">
          <Button loading={done.isPending} onClick={() => done.mutate()}>
            Save and finish
          </Button>
        </div>
      </CardBody>
    </Card>
  );
}

export function DoneStep({ onReupload }: { onReupload: () => void }) {
  const router = useRouter();
  const { data } = useApi<{ score: number; items: { key: string; label: string; achieved: number; hint?: string }[] }>("/profile/completeness");
  return (
    <Card>
      <CardBody className="space-y-5 py-8">
        <div className="flex items-center gap-3">
          <CheckCircle2 className="h-8 w-8 text-success" />
          <div>
            <p className="text-lg font-semibold text-navy-900">Your profile is ready</p>
            <p className="text-sm text-muted">ScholarPilot will now search official sources and assess your eligibility in the background.</p>
          </div>
        </div>
        {data && (
          <div>
            <div className="mb-1 flex justify-between text-sm">
              <span className="text-muted">Profile completeness</span>
              <span className="font-medium text-navy-900">{data.score}%</span>
            </div>
            <Progress value={data.score} />
            <ul className="mt-3 space-y-1 text-sm">
              {data.items
                .filter((i) => i.achieved < 1)
                .slice(0, 4)
                .map((i) => (
                  <li key={i.key} className="flex items-center gap-2 text-muted">
                    <XCircle className="h-3.5 w-3.5 text-subtle" /> {i.label}
                    {i.hint && <span className="text-xs text-subtle">— {i.hint}</span>}
                  </li>
                ))}
            </ul>
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          <Button onClick={() => router.push("/dashboard")}>Go to dashboard</Button>
          <Button variant="outline" onClick={() => router.push("/opportunities")}>
            Browse opportunities
          </Button>
          <Button variant="ghost" onClick={onReupload}>
            Upload an updated CV
          </Button>
        </div>
      </CardBody>
    </Card>
  );
}
