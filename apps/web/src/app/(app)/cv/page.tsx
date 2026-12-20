"use client";

import { Download, FileText, RefreshCw, Trash2, Wand2 } from "lucide-react";
import { useState } from "react";
import { Markdown } from "@/components/markdown";
import { ReviewStep, UploadStep, type CvJob } from "@/components/onboarding-steps";
import { LevelBadge } from "@/components/status";
import { Alert, Badge, Button, Card, CardBody, CardHeader, Dialog, EmptyState, Field, Input, PageHeader, Progress, QueryState, Select, Spinner, Tabs } from "@/components/ui";
import { api } from "@/lib/api";
import { useAction, useApi, useMe } from "@/lib/hooks";
import { toast } from "@/lib/toast";
import { formatDate, formatDateTime, humanize } from "@/lib/utils";

type Gap = { requirement: string; existingEvidence?: string; gap: string; severity: "critical" | "high" | "medium" | "low"; explanation?: string; recommendedAction?: string; needsClarification?: boolean; category?: string };
type GapReport = {
  _id: string;
  scope: string;
  opportunityId?: { _id: string; title: string } | null;
  scores: { completeness: number; academicStrength: { level: string; rationale: string }; researchReadiness: { level: string; rationale: string }; applicationReadiness: number };
  gaps: Gap[];
  strengths: string[];
  method: string;
  createdAt: string;
};
type Suggestion = { section?: string; recordId?: string; field?: string; type: string; original?: string; suggested?: string; rationale?: string; status: string };
type Improvement = { _id: string; mode: string; opportunityId?: string; tailoredCv?: string; suggestions: Suggestion[]; method: string; aiError?: string; createdAt: string; traceability?: { claim: string; evidenceCollection: string; evidenceId: string }[] };

export default function CvPage() {
  const [tab, setTab] = useState<"document" | "gaps" | "improve">("document");
  return (
    <div>
      <PageHeader title="CV Intelligence" description="Your stored CV, an honest gap analysis against funding expectations, and evidence-backed improvements you approve one by one." />
      <Tabs value={tab} onChange={setTab} tabs={[{ value: "document", label: "CV & extraction" }, { value: "gaps", label: "Gap analysis" }, { value: "improve", label: "Improve & tailor" }]} />
      <div className="mt-6">
        {tab === "document" && <DocumentTab />}
        {tab === "gaps" && <GapsTab />}
        {tab === "improve" && <ImproveTab />}
      </div>
    </div>
  );
}

function DocumentTab() {
  const { data: job, isPending, error } = useApi<CvJob & { cvDocument?: { originalFilename?: string; sizeBytes?: number; createdAt?: string; retainUntil?: string; available?: boolean; scan?: { status: string } }; createdAt?: string; method?: string; confidence?: number }>("/cv/status", {
    refetchInterval: (q) => (q.state.data && !["awaiting_review", "confirmed", "failed"].includes((q.state.data as { status: string }).status) ? 2000 : false),
  });
  const { data: me } = useMe();
  const [uploading, setUploading] = useState(false);
  const [retention, setRetention] = useState<string>("");

  const download = useAction(() => api.get<{ url: string }>("/cv/download-url"), { onSuccess: (r) => window.location.assign(r.url) });
  const del = useAction(() => api.del("/cv"), { success: "Your stored CV file was deleted. Your confirmed profile is kept." });
  const saveRetention = useAction((days: number) => api.patch("/cv/retention", { cvRetentionDays: days }), { success: "Retention updated" });

  if (uploading) return <UploadStep onUploaded={() => setUploading(false)} />;

  return (
    <QueryState isPending={isPending} error={error}>
      {!job ? (
        <Card><EmptyState icon={FileText} title="No CV uploaded yet" action={<Button onClick={() => setUploading(true)}>Upload CV</Button>} /></Card>
      ) : (
        <div className="space-y-6">
          <Card>
            <CardHeader
              title={job.cvDocument?.originalFilename ?? "Your CV"}
              description={`Uploaded ${formatDateTime(job.createdAt)} · ${job.method === "ai" ? "AI-assisted extraction" : job.method === "heuristic" ? "Rule-based extraction" : "Processing"}`}
              action={
                <>
                  <Button size="sm" variant="outline" onClick={() => setUploading(true)}><RefreshCw className="h-4 w-4" /> Upload new version</Button>
                  {job.cvDocument?.available && <Button size="sm" variant="outline" loading={download.isPending} onClick={() => download.mutate()}><Download className="h-4 w-4" /> Download</Button>}
                  {job.cvDocument?.available && <Button size="sm" variant="ghost" onClick={() => confirm("Delete the stored CV file? Your confirmed profile data will be kept.") && del.mutate()}><Trash2 className="h-4 w-4" /></Button>}
                </>
              }
            />
            <CardBody className="grid gap-4 text-sm sm:grid-cols-4">
              <div><p className="text-xs uppercase text-subtle">Status</p><p className="mt-0.5"><Badge tone={job.status === "confirmed" ? "success" : job.status === "failed" ? "danger" : job.status === "awaiting_review" ? "warning" : "brand"}>{humanize(job.status)}</Badge></p></div>
              <div><p className="text-xs uppercase text-subtle">Security scan</p><p className="mt-0.5">{humanize(job.cvDocument?.scan?.status ?? "—")}</p></div>
              <div><p className="text-xs uppercase text-subtle">Stored file</p><p className="mt-0.5">{job.cvDocument?.available ? `Encrypted · until ${formatDate(job.cvDocument.retainUntil)}` : "Deleted"}</p></div>
              <div>
                <p className="text-xs uppercase text-subtle">Retention (days)</p>
                <div className="mt-1 flex gap-2">
                  <Input type="number" min={1} max={3650} className="h-8 w-24" placeholder={String((me?.dataRetention as { cvRetentionDays?: number } | undefined)?.cvRetentionDays ?? 365)} value={retention} onChange={(e) => setRetention(e.target.value)} />
                  <Button size="sm" variant="outline" disabled={!retention} loading={saveRetention.isPending} onClick={() => saveRetention.mutate(Number(retention))}>Set</Button>
                </div>
              </div>
            </CardBody>
            {job.status === "failed" && <CardBody><Alert tone="danger" title="Processing failed">{job.error}</Alert></CardBody>}
            {!["awaiting_review", "confirmed", "failed"].includes(job.status) && <CardBody><Spinner label={`Processing: ${humanize(job.status)}`} /></CardBody>}
          </Card>
          {job.status === "awaiting_review" && <ReviewStep onConfirmed={() => toast.success("Profile updated from your new CV")} />}
        </div>
      )}
    </QueryState>
  );
}

const SEVERITY_TONE = { critical: "danger", high: "warning", medium: "brand", low: "neutral" } as const;

function GapsTab() {
  const [oppId, setOppId] = useState("");
  const { data, isPending, error } = useApi<{ report: GapReport | null; stale: boolean }>(`/cv/gap-analysis${oppId ? `?opportunityId=${oppId}` : ""}`);
  const { data: shortlist } = useApi<{ items: { opportunityId: { _id: string; title: string } }[] }>("/matches?status=shortlisted&pageSize=50");
  const run = useAction(() => api.post("/cv/gap-analysis", oppId ? { opportunityId: oppId } : {}), { success: "Gap analysis updated" });
  const r = data?.report;

  return (
    <div className="space-y-6">
      <Card>
        <CardBody className="flex flex-wrap items-end justify-between gap-4">
          <Field label="Analyse against">
            <Select value={oppId} onChange={(e) => setOppId(e.target.value)} className="w-96 max-w-full">
              <option value="">General funding expectations</option>
              {shortlist?.items?.map((m) => m.opportunityId && <option key={m.opportunityId._id} value={m.opportunityId._id}>{m.opportunityId.title}</option>)}
            </Select>
          </Field>
          <div className="flex items-center gap-3">
            {data?.stale && r && <Badge tone="warning">Profile changed since last analysis</Badge>}
            <Button loading={run.isPending} onClick={() => run.mutate()}><RefreshCw className="h-4 w-4" /> {r ? "Re-run analysis" : "Run analysis"}</Button>
          </div>
        </CardBody>
      </Card>
      <QueryState isPending={isPending} error={error}>
        {!r ? (
          <Card><EmptyState title="No analysis yet" description="Run an analysis to see how your confirmed profile compares with what funders typically require." /></Card>
        ) : (
          <>
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              <Card><CardBody><p className="text-xs uppercase text-subtle">Completeness</p><p className="mt-1 text-2xl font-semibold text-navy-900">{r.scores.completeness}%</p><Progress className="mt-2" value={r.scores.completeness} /></CardBody></Card>
              <Card><CardBody><p className="text-xs uppercase text-subtle">Academic strength</p><div className="mt-2"><LevelBadge level={r.scores.academicStrength.level} /></div><p className="mt-2 text-xs text-muted">{r.scores.academicStrength.rationale}</p></CardBody></Card>
              <Card><CardBody><p className="text-xs uppercase text-subtle">Research readiness</p><div className="mt-2"><LevelBadge level={r.scores.researchReadiness.level} /></div><p className="mt-2 text-xs text-muted">{r.scores.researchReadiness.rationale}</p></CardBody></Card>
              <Card><CardBody><p className="text-xs uppercase text-subtle">Application readiness</p><p className="mt-1 text-2xl font-semibold text-navy-900">{r.scores.applicationReadiness}%</p><Progress className="mt-2" value={r.scores.applicationReadiness} /></CardBody></Card>
            </div>
            <p className="text-xs text-muted">Generated {formatDateTime(r.createdAt)} using {r.method === "rules+ai" ? "rules plus AI review" : "transparent rules"}. These are readiness indicators, not predictions of success.</p>
            {r.strengths.length > 0 && (
              <Card>
                <CardHeader title="Strengths" />
                <CardBody><ul className="list-disc space-y-1 pl-5 text-sm">{r.strengths.map((s, i) => <li key={i}>{s}</li>)}</ul></CardBody>
              </Card>
            )}
            <Card>
              <CardHeader title={`Gaps (${r.gaps.length})`} description="Each gap shows the requirement, what evidence you have, and a concrete next step." />
              {r.gaps.length === 0 ? <EmptyState title="No gaps identified" /> : (
                <ul className="divide-y divide-line">
                  {r.gaps.map((g, i) => (
                    <li key={i} className="px-5 py-4">
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge tone={SEVERITY_TONE[g.severity]}>{g.severity}</Badge>
                        <p className="text-sm font-medium text-ink">{g.requirement}</p>
                        {g.needsClarification && <Badge tone="warning">Needs your clarification</Badge>}
                      </div>
                      <p className="mt-1.5 text-sm text-ink">{g.gap}</p>
                      {g.existingEvidence && <p className="mt-1 text-xs text-muted">Current evidence: {g.existingEvidence}</p>}
                      {g.explanation && <p className="mt-1 text-xs text-muted">{g.explanation}</p>}
                      {g.recommendedAction && <p className="mt-1.5 text-sm text-brand-700">→ {g.recommendedAction}</p>}
                    </li>
                  ))}
                </ul>
              )}
            </Card>
          </>
        )}
      </QueryState>
    </div>
  );
}

function ImproveTab() {
  const { data: list, isPending, error } = useApi<Improvement[]>("/cv/improvements");
  const [selected, setSelected] = useState<string | null>(null);
  const [mode, setMode] = useState("general");
  const create = useAction(() => api.post<Improvement>("/cv/improvement", { mode }), { success: "Tailored CV generated", onSuccess: (d) => setSelected(d._id) });
  const current = selected ?? list?.[0]?._id ?? null;

  return (
    <div className="space-y-6">
      <Card>
        <CardBody className="flex flex-wrap items-end justify-between gap-4">
          <Field label="Tailor for">
            <Select value={mode} onChange={(e) => setMode(e.target.value)} className="w-72">
              <option value="general">General academic CV</option>
              <option value="scholarship">Scholarship applications</option>
              <option value="phd">PhD applications</option>
              <option value="research_grant">Research grants</option>
            </Select>
          </Field>
          <Button loading={create.isPending} onClick={() => create.mutate()}><Wand2 className="h-4 w-4" /> Generate improved CV</Button>
        </CardBody>
      </Card>
      <QueryState isPending={isPending} error={error}>
        {!list?.length ? (
          <Card><EmptyState title="No improved CVs yet" description="ScholarPilot restructures your confirmed records into an academic CV. Every line traces back to your profile; suggested rewording is applied only if you accept it." /></Card>
        ) : (
          <div className="grid gap-6 lg:grid-cols-[220px_1fr]">
            <ul className="space-y-1">
              {list.map((i) => (
                <li key={i._id}>
                  <button onClick={() => setSelected(i._id)} className={`w-full rounded-md px-3 py-2 text-left text-sm ${current === i._id ? "bg-brand-50 text-brand-700" : "text-muted hover:bg-surface"}`}>
                    <span className="block font-medium">{humanize(i.mode)}</span>
                    <span className="text-xs">{formatDateTime(i.createdAt)}</span>
                  </button>
                </li>
              ))}
            </ul>
            {current && <ImprovementView id={current} />}
          </div>
        )}
      </QueryState>
    </div>
  );
}

function ImprovementView({ id }: { id: string }) {
  const { data, isPending, error } = useApi<Improvement>(`/cv/improvements/${id}`);
  const [trace, setTrace] = useState(false);
  const decide = useAction(({ index, decision }: { index: number; decision: "accept" | "reject" }) => api.post(`/cv/improvements/${id}/suggestions/${index}/${decision}`), {
    success: "Decision recorded",
  });
  return (
    <QueryState isPending={isPending} error={error}>
      {data && (
        <div className="space-y-6">
          {data.aiError && <Alert tone="warning" title="AI suggestions unavailable">{data.aiError}. The CV below was produced deterministically from your confirmed records.</Alert>}
          <Card>
            <CardHeader title="Suggestions" description="Accepted rewrites update your profile record; nothing changes without your decision." />
            {data.suggestions.length === 0 ? <EmptyState title="No suggestions" /> : (
              <ul className="divide-y divide-line">
                {data.suggestions.map((s, i) => (
                  <li key={i} className="px-5 py-3 text-sm">
                    <div className="flex items-center justify-between gap-3">
                      <div className="flex items-center gap-2"><Badge tone="brand">{humanize(s.type)}</Badge>{s.section && <span className="text-xs text-muted">{humanize(s.section)}{s.field ? ` · ${s.field}` : ""}</span>}</div>
                      {s.status === "pending" && s.recordId ? (
                        <div className="flex gap-1">
                          <Button size="sm" variant="outline" loading={decide.isPending} onClick={() => decide.mutate({ index: i, decision: "reject" })}>Reject</Button>
                          <Button size="sm" loading={decide.isPending} onClick={() => decide.mutate({ index: i, decision: "accept" })}>Accept</Button>
                        </div>
                      ) : (
                        <Badge tone={s.status === "accepted" ? "success" : s.status === "rejected" ? "danger" : "neutral"}>{humanize(s.status)}</Badge>
                      )}
                    </div>
                    {s.original && <p className="mt-2 text-xs text-muted line-through">{s.original}</p>}
                    {s.suggested && <p className="mt-1 text-ink">{s.suggested}</p>}
                    {s.rationale && <p className="mt-1 text-xs text-muted">{s.rationale}</p>}
                  </li>
                ))}
              </ul>
            )}
          </Card>
          <Card>
            <CardHeader title="Improved CV" description={data.method === "rules+ai" ? "Structured from your records with AI suggestions" : "Structured from your confirmed records"} action={<><Button size="sm" variant="ghost" onClick={() => setTrace(true)}>Traceability ({data.traceability?.length ?? 0})</Button><Button size="sm" variant="outline" onClick={() => navigator.clipboard.writeText(data.tailoredCv ?? "").then(() => toast.success("Copied"))}>Copy</Button></>} />
            <CardBody>{data.tailoredCv ? <Markdown source={data.tailoredCv} /> : <p className="text-sm text-muted">No content.</p>}</CardBody>
          </Card>
          <Dialog open={trace} onClose={() => setTrace(false)} title="Traceability" description="Every line in the CV links to a record in your confirmed profile." wide>
            <ul className="divide-y divide-line text-sm">
              {data.traceability?.map((t, i) => (
                <li key={i} className="py-2"><p className="text-ink">{t.claim}</p><p className="text-xs text-subtle">{humanize(t.evidenceCollection)} · {t.evidenceId}</p></li>
              ))}
            </ul>
          </Dialog>
        </div>
      )}
    </QueryState>
  );
}
