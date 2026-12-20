"use client";

import { ArrowRight, CheckCircle2, Circle, ExternalLink, FilePlus2, FileText, History, Lock, Pencil, Send, ShieldCheck, Sparkles, Trash2, TrendingUp, Wand2 } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { EligibilityMeter } from "@/components/eligibility-meter";
import { Markdown } from "@/components/markdown";
import { AppStatusBadge, DeadlineText } from "@/components/status";
import { Alert, Badge, Button, ButtonLink, Card, CardBody, CardHeader, Dialog, EmptyState, Field, Input, PageHeader, Progress, QueryState, Select, Tabs, Textarea } from "@/components/ui";
import { api } from "@/lib/api";
import { useAction, useApi } from "@/lib/hooks";
import { toast } from "@/lib/toast";
import { cn, formatDate, formatDateTime, humanize } from "@/lib/utils";

type Version = {
  _id: string;
  version: number;
  content: string;
  wordCount: number;
  createdBy: "agent" | "user";
  createdAt: string;
  changeSummary?: string;
  traceability?: { claim: string; evidenceCollection: string; evidenceId: string; evidenceText?: string }[];
  checks?: { unsupportedClaims?: string[]; inconsistencies?: string[]; grammarIssues?: string[]; formattingIssues?: string[]; withinWordLimit?: boolean; missingSections?: string[] };
};
type Doc = { _id: string; type: string; title?: string; wordLimit?: number; currentVersion: number; status: string; approvedVersion?: number; latest?: Version | null };
type Answer = { _id: string; question: string; wordLimit?: number; mandatory?: boolean; answer?: string; status: string; traceability?: { claim: string }[] };
type Submission = { _id: string; attempt: number; mode: "automated" | "guided"; status: string; portalUrl?: string; portalDomain?: string; blockers?: string[]; fields?: { label: string; type: string; required?: boolean; mappedFrom?: string; filled?: boolean; sensitive?: boolean }[]; screenshots?: { label: string; at: string }[]; guidedSteps?: string[]; confirmationRef?: string; error?: string; createdAt: string };
type CriterionItem = { rule?: string; requirement?: string; detail?: string };
type AppDetail = {
  _id: string;
  status: string;
  priority: string;
  notes?: string;
  portalUrl?: string;
  deadline?: string;
  readiness?: { score?: number; assessedAt?: string; blockers?: string[]; warnings?: string[]; aiReview?: { error?: string } | null };
  approvals?: { kind: string; statement: string; approvedAt: string; contentHash: string }[];
  submission?: { mode?: string; submittedAt?: string; reference?: string };
  opportunityId: { _id: string; title: string; organisationName?: string; deadline?: string; deadlineText?: string; sourceUrl: string; applicationUrl?: string; status?: string; verificationStatus?: string; lastVerifiedAt?: string; requiredDocuments?: string[]; applicationQuestions?: { question: string; wordLimit?: number }[]; selectionCriteria?: string[] };
  documents: Doc[];
  answers: Answer[];
  events: { _id: string; type: string; from?: string; to?: string; actor?: string; data?: Record<string, unknown>; createdAt: string }[];
  submissions: Submission[];
  decisions: { _id: string; decision: string; evidence: string; feedback?: string; reasons?: { category: string; detail: string }[]; createdAt: string }[];
  eligibility?: { score?: number | null; outcome?: string | null; reason?: string | null; met?: CriterionItem[]; notMet?: CriterionItem[]; missing?: CriterionItem[]; uncertain?: CriterionItem[]; cvGaps?: { area: string; action: string }[] } | null;
  suggestedDocuments: string[];
};

type TabId = "overview" | "documents" | "questions" | "review" | "submission" | "outcome" | "timeline";

const DOC_TYPES = ["academic_cv", "personal_statement", "statement_of_purpose", "motivation_letter", "scholarship_essay", "research_proposal", "cover_letter", "research_impact_statement", "leadership_statement", "funding_justification", "supervisor_enquiry_email"];
const PRE_SUBMISSION = ["discovered", "eligibility_assessed", "shortlisted", "preparation_in_progress", "awaiting_approval", "ready_for_submission"];

const DOC_INFO: Record<string, string> = {
  academic_cv: "Your education, research, publications and experience, built from your confirmed profile.",
  personal_statement: "Your story: motivation, background and goals, linked to what the funder looks for.",
  statement_of_purpose: "Your academic background, research interests, why this opportunity, and your career goals.",
  motivation_letter: "A formal letter to the selection committee explaining why you are applying.",
  scholarship_essay: "An essay answering the scholarship's prompt or selection criteria.",
  research_proposal: "Background, research questions, methods, timeline and expected impact.",
  cover_letter: "A short introduction letter to accompany your application.",
  research_impact_statement: "The academic, social and policy impact your research will have.",
  leadership_statement: "Evidence of your leadership from work, study and volunteering.",
  funding_justification: "Your budget and why each cost is needed.",
  supervisor_enquiry_email: "A short email introducing yourself to a potential supervisor.",
};

const hasPlaceholders = (content?: string) => (content?.match(/\[[^\]]{2,}\]/g) ?? []).length;

/** Turns internal quality-check messages into short, plain-language guidance. Returns null for messages shown elsewhere. */
export function friendlyIssue(raw: string): string | null {
  const s = raw.trim();
  let m: RegExpMatchArray | null;
  if (/^Eligibility is /i.test(s) || /^Eligibility assessment/i.test(s)) return null;
  if ((m = s.match(/^(.+?) is not approved$/i))) return `Review and approve your ${m[1]}`;
  if ((m = s.match(/^(.+?): Contains (\d+) placeholder/i))) return `Fill in ${m[2]} missing detail${m[2] === "1" ? "" : "s"} in your ${m[1]} (shown in [brackets])`;
  if ((m = s.match(/^Missing document: (.+)$/i))) return `Prepare your ${m[1]}`;
  if ((m = s.match(/^(.+?) has no content$/i))) return `Write your ${m[1]}`;
  if ((m = s.match(/^(.+?) exceeds the word limit \((\d+)\/(\d+)\)/i))) return `Shorten your ${m[1]} to ${m[3]} words (currently ${m[2]})`;
  if ((m = s.match(/^Unanswered question: "(.+)"$/i))) return `Answer the question: "${m[1]}"`;
  if ((m = s.match(/^Answer not approved: "(.+)"$/i))) return `Approve your answer to: "${m[1]}"`;
  if ((m = s.match(/^(\d+) grammar\/style issue/i))) return `Polish grammar and style (${m[1]} small fix${m[1] === "1" ? "" : "es"})`;
  if ((m = s.match(/^(.+?): (\d+) claim\(s\) without approved evidence/i))) return `Back up ${m[2]} statement${m[2] === "1" ? "" : "s"} in your ${m[1]} with records from your CV`;
  if ((m = s.match(/^(.+?): missing sections (.+)$/i))) return `Add these sections to your ${m[1]}: ${m[2]}`;
  if ((m = s.match(/^Deadline in (\d+) day/i))) return `The deadline is in ${m[1]} day${m[1] === "1" ? "" : "s"}`;
  if (/^Opportunity details are /i.test(s)) return "Double-check the details on the funder's official page";
  return s.replace(/^(Inconsistency|Criterion not addressed|Suggestion):\s*/i, "");
}

const friendlyList = (xs?: string[]) => [...new Set((xs ?? []).map(friendlyIssue).filter((x): x is string => Boolean(x)).map((x) => x.replace(/\bcv\b/gi, "CV")))];

export function ApplicationDetail({ id }: { id: string }) {
  const { data: app, isPending, error } = useApi<AppDetail>(`/applications/${id}`);
  const [tab, setTab] = useState<TabId>("overview");
  const [docId, setDocId] = useState<string | null>(null);
  const openDoc = (d?: string) => { setDocId(d ?? null); setTab("documents"); };
  const submitted = app ? !PRE_SUBMISSION.includes(app.status) : false;

  return (
    <QueryState isPending={isPending} error={error}>
      {app && (
        <>
          <PageHeader
            title={app.opportunityId?.title ?? "Application"}
            description={<span className="flex flex-wrap items-center gap-2">{app.opportunityId?.organisationName}<AppStatusBadge status={app.status} /></span>}
            actions={
              <>
                {app.opportunityId && <Link href={`/opportunities/${app.opportunityId._id}`} className="inline-flex h-9 items-center rounded-md border border-line px-4 text-sm font-medium hover:bg-surface">Scholarship details</Link>}
                {app.opportunityId && <a href={app.opportunityId.sourceUrl} target="_blank" rel="noopener noreferrer" className="inline-flex h-9 items-center gap-2 rounded-md border border-line px-4 text-sm font-medium hover:bg-surface"><ExternalLink className="h-4 w-4" /> Official page</a>}
              </>
            }
          />
          <Tabs
            value={tab}
            onChange={setTab}
            tabs={[
              { value: "overview", label: "Plan" },
              { value: "documents", label: "Documents", count: app.documents.filter((d) => d.status !== "archived").length },
              ...(app.answers.length || app.opportunityId?.applicationQuestions?.length ? [{ value: "questions" as const, label: "Questions", count: app.answers.length }] : []),
              { value: "review", label: "Review & approve" },
              { value: "submission", label: "Submit" },
              ...(submitted ? [{ value: "outcome" as const, label: "Outcome" }] : []),
              { value: "timeline", label: "History" },
            ]}
          />
          <div className="mt-6">
            {tab === "overview" && <Overview app={app} goto={setTab} openDoc={openDoc} />}
            {tab === "documents" && <Documents key={docId ?? "first"} app={app} initialDocId={docId} />}
            {tab === "questions" && <Questions app={app} />}
            {tab === "review" && <Review app={app} />}
            {tab === "submission" && <SubmissionTab app={app} />}
            {tab === "outcome" && <OutcomeTab app={app} />}
            {tab === "timeline" && <Timeline app={app} />}
          </div>
        </>
      )}
    </QueryState>
  );
}

type DocRow = { type: string; doc?: Doc; state: "missing" | "gaps" | "review" | "approved"; placeholders: number };

function Overview({ app, goto, openDoc }: { app: AppDetail; goto: (t: TabId) => void; openDoc: (docId?: string) => void }) {
  const [notes, setNotes] = useState(app.notes ?? "");
  const [portal, setPortal] = useState(app.portalUrl ?? "");
  const [generating, setGenerating] = useState<string | null>(null);
  const patch = useAction((body: Record<string, unknown>) => api.patch(`/applications/${app._id}`, body), { success: "Saved" });
  const withdraw = useAction(() => api.post(`/applications/${app._id}/status`, { to: "withdrawn", note: "Withdrawn by applicant" }), { success: "Application withdrawn" });
  const generate = useAction((type: string) => api.post<{ summary?: string }>(`/applications/${app._id}/documents`, { type }), {
    success: (r) => r.summary ?? "Draft ready for your review",
    onSuccess: () => setGenerating(null),
    onError: () => setGenerating(null),
  });

  const activeDocs = app.documents.filter((d) => d.status !== "archived");
  const types = [...new Set([...app.suggestedDocuments, ...activeDocs.map((d) => d.type)])];
  const docRows: DocRow[] = types.map((type) => {
    const doc = activeDocs.find((d) => d.type === type);
    const placeholders = hasPlaceholders(doc?.latest?.content);
    const approved = doc && doc.status === "approved" && doc.approvedVersion === doc.currentVersion;
    return { type, doc, placeholders, state: !doc ? "missing" : approved ? "approved" : placeholders ? "gaps" : "review" };
  });
  const answersDone = app.answers.every((a) => !a.mandatory || (a.answer && a.status === "approved"));
  const steps: { label: string; done: boolean; tab: TabId }[] = [
    { label: "Prepare every required document", done: docRows.length > 0 && docRows.every((d) => d.state !== "missing"), tab: "documents" },
    { label: "Complete and approve each document", done: docRows.length > 0 && docRows.every((d) => d.state === "approved"), tab: "documents" },
    ...(app.answers.length ? [{ label: "Answer the application questions", done: answersDone, tab: "questions" as TabId }] : []),
    { label: "Give final approval", done: !PRE_SUBMISSION.slice(0, 5).includes(app.status), tab: "review" },
    { label: "Submit to the funder", done: !PRE_SUBMISSION.includes(app.status), tab: "submission" },
  ];
  const progress = Math.round((steps.filter((s) => s.done).length / steps.length) * 100);
  const nextStep = steps.find((s) => !s.done);

  const e = app.eligibility;
  const ineligible = e?.outcome === "ineligible" || e?.score === 0;
  const improve: { title: string; detail?: string; where: "cv" | "profile" | "doc" }[] = [
    ...(e?.notMet ?? []).filter((c) => c.rule !== "deadline" && c.rule !== "domain_mismatch").map((c) => ({ title: c.requirement || "Requirement", detail: c.detail, where: "profile" as const })),
    ...(e?.missing ?? []).map((c) => ({ title: c.requirement || "Missing detail", detail: c.detail, where: "profile" as const })),
    ...(e?.cvGaps ?? []).map((g) => ({ title: g.area, detail: g.action, where: "cv" as const })),
    ...friendlyList(app.readiness?.warnings).filter((w) => !/^Polish grammar|^The deadline|^Double-check/.test(w)).map((w) => ({ title: w, where: "doc" as const })),
  ].slice(0, 6);

  return (
    <div className="grid gap-6 lg:grid-cols-[1fr_320px]">
      <div className="space-y-6">
        <Card>
          <CardBody className="grid gap-6 sm:grid-cols-2">
            <div>
              <p className="mb-2 text-xs font-medium uppercase tracking-wide text-subtle">Your CV vs this scholarship</p>
              <EligibilityMeter score={e?.score ?? null} size="lg" />
              <p className="mt-2 text-xs text-muted">
                {ineligible ? e?.reason || "Your CV background does not match this scholarship's field." : (e?.score ?? 0) >= 75 ? "Strong match with the funder's criteria." : "Work through the areas below to raise this score."}
              </p>
            </div>
            <div>
              <p className="mb-2 text-xs font-medium uppercase tracking-wide text-subtle">Application progress</p>
              <div className="flex items-baseline justify-between">
                <span className="text-3xl font-semibold text-navy-900">{progress}%</span>
                <span className="text-sm text-muted">{steps.filter((s) => s.done).length} of {steps.length} steps</span>
              </div>
              <Progress value={progress} tone={progress === 100 ? "success" : "brand"} className="mt-2" />
              {nextStep && (
                <button onClick={() => goto(nextStep.tab)} className="mt-2 inline-flex items-center gap-1 text-xs font-medium text-brand-700 hover:underline">
                  Next: {nextStep.label} <ArrowRight className="h-3 w-3" />
                </button>
              )}
            </div>
          </CardBody>
        </Card>

        <Card>
          <CardHeader title="Documents needed for this scholarship" description={app.opportunityId?.requiredDocuments?.length ? "Based on the funder's official requirements" : "Typical documents for this type of opportunity"} />
          {!docRows.length ? (
            <EmptyState icon={FileText} title="No documents listed" description="Check the official page for what to submit, then add documents here." action={<Button onClick={() => openDoc()}>Add a document</Button>} />
          ) : (
            <ul className="divide-y divide-line">
              {docRows.map((r) => (
                <li key={r.type} className="flex flex-wrap items-center justify-between gap-3 px-5 py-4">
                  <div className="flex min-w-0 flex-1 gap-3">
                    {r.state === "approved" ? <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-success" /> : <Circle className="mt-0.5 h-5 w-5 shrink-0 text-slate-300" />}
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-ink">{humanize(r.type).replace(/\bcv\b/i, "CV")}</p>
                      <p className="mt-0.5 text-xs text-muted">{DOC_INFO[r.type] ?? "Required by the funder."}</p>
                      <p className="mt-1 text-xs">
                        {r.state === "missing" && <span className="text-subtle">Not started</span>}
                        {r.state === "gaps" && <span className="text-brand-700">Fill in {r.placeholders} detail{r.placeholders === 1 ? "" : "s"} marked in [brackets], then approve</span>}
                        {r.state === "review" && <span className="text-brand-700">Draft ready — read it through and approve</span>}
                        {r.state === "approved" && <span className="text-success">Approved</span>}
                      </p>
                    </div>
                  </div>
                  {r.state === "missing" ? (
                    <Button size="sm" loading={generating === r.type && generate.isPending} onClick={() => { setGenerating(r.type); generate.mutate(r.type); }}><Wand2 className="h-4 w-4" /> Create draft</Button>
                  ) : r.state === "approved" ? (
                    <Button size="sm" variant="ghost" onClick={() => openDoc(r.doc!._id)}>View</Button>
                  ) : (
                    <Button size="sm" variant="outline" onClick={() => openDoc(r.doc!._id)}>{r.state === "gaps" ? "Complete" : "Review"} <ArrowRight className="h-4 w-4" /></Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card>
          <CardHeader title="Areas to improve" description="What would make your application stronger for this scholarship" />
          {!improve.length ? (
            <CardBody><p className="flex items-center gap-2 text-sm text-muted"><CheckCircle2 className="h-4 w-4 text-success" /> Nothing to improve right now. Your CV covers what this funder asks for.</p></CardBody>
          ) : (
            <ul className="divide-y divide-line">
              {improve.map((item, i) => (
                <li key={i} className="flex gap-3 px-5 py-3">
                  <TrendingUp className="mt-0.5 h-4 w-4 shrink-0 text-brand-600" />
                  <div className="min-w-0 flex-1">
                    <p className="text-sm text-ink">{item.title}</p>
                    {item.detail && <p className="mt-0.5 text-xs text-muted">{item.detail}</p>}
                  </div>
                  <Link href={item.where === "cv" ? "/cv" : item.where === "profile" ? "/profile" : "#"} onClick={(ev) => { if (item.where === "doc") { ev.preventDefault(); openDoc(); } }} className="shrink-0 self-center text-xs font-medium text-brand-700 hover:underline">
                    {item.where === "cv" ? "Update CV" : item.where === "profile" ? "Edit profile" : "Edit documents"}
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card>
          <CardHeader title="Steps to submit" />
          <ul className="divide-y divide-line">
            {steps.map((s) => (
              <li key={s.label}>
                <button onClick={() => goto(s.tab)} className="flex w-full items-center gap-3 px-5 py-3 text-left text-sm hover:bg-surface">
                  <CheckCircle2 className={cn("h-4 w-4", s.done ? "text-success" : "text-slate-300")} />
                  <span className={s.done ? "text-muted line-through" : "text-ink"}>{s.label}</span>
                </button>
              </li>
            ))}
          </ul>
        </Card>
      </div>

      <aside className="space-y-6">
        <Card>
          <CardHeader title="Details" />
          <CardBody className="space-y-3 text-sm">
            <div className="flex justify-between"><span className="text-muted">Deadline</span><DeadlineText date={app.deadline ?? app.opportunityId?.deadline} text={app.opportunityId?.deadlineText} /></div>
            <div className="flex items-center justify-between">
              <span className="text-muted">Priority</span>
              <Select className="h-8 w-28" value={app.priority} onChange={(ev) => patch.mutate({ priority: ev.target.value })}>
                <option value="high">High</option><option value="medium">Medium</option><option value="low">Low</option>
              </Select>
            </div>
            <Field label="Application portal link" hint="Where you will submit this application">
              <div className="flex gap-2">
                <Input value={portal} onChange={(ev) => setPortal(ev.target.value)} placeholder={app.opportunityId?.applicationUrl ?? "https://"} />
                <Button size="sm" variant="outline" disabled={!portal || portal === app.portalUrl} onClick={() => patch.mutate({ portalUrl: portal })}>Save</Button>
              </div>
            </Field>
            {app.submission?.submittedAt && <p className="text-xs text-success">Submitted {formatDateTime(app.submission.submittedAt)}{app.submission.reference ? ` · ref ${app.submission.reference}` : ""}</p>}
          </CardBody>
        </Card>
        <Card>
          <CardHeader title="Quick links" />
          <CardBody className="flex flex-col gap-2">
            <ButtonLink href="/cv" variant="outline" size="sm">Update my CV</ButtonLink>
            <ButtonLink href="/profile" variant="outline" size="sm">Edit my profile</ButtonLink>
          </CardBody>
        </Card>
        <Card>
          <CardHeader title="Notes" />
          <CardBody className="space-y-3">
            <Textarea rows={4} value={notes} onChange={(ev) => setNotes(ev.target.value)} placeholder="Private notes about this application" />
            <div className="flex justify-end"><Button size="sm" variant="outline" disabled={notes === (app.notes ?? "")} loading={patch.isPending} onClick={() => patch.mutate({ notes })}>Save notes</Button></div>
          </CardBody>
        </Card>
        {!["withdrawn", "rejected", "closed"].includes(app.status) && (
          <Button variant="ghost" className="w-full text-muted" loading={withdraw.isPending} onClick={() => confirm("Withdraw this application? This cannot be undone.") && withdraw.mutate()}>Withdraw application</Button>
        )}
      </aside>
    </div>
  );
}

function Issues({ blockers, warnings }: { blockers?: string[]; warnings?: string[] }) {
  const todo = friendlyList(blockers);
  const tips = friendlyList(warnings);
  return (
    <div className="space-y-4 text-sm">
      {todo.length > 0 && (
        <div>
          <p className="mb-1.5 text-xs font-medium uppercase tracking-wide text-subtle">To do</p>
          <ul className="space-y-1.5">{todo.map((t, i) => <li key={i} className="flex gap-2 text-ink"><Circle className="mt-0.5 h-4 w-4 shrink-0 text-slate-300" />{t}</li>)}</ul>
        </div>
      )}
      {tips.length > 0 && (
        <div>
          <p className="mb-1.5 text-xs font-medium uppercase tracking-wide text-subtle">Suggestions</p>
          <ul className="space-y-1.5">{tips.map((t, i) => <li key={i} className="flex gap-2 text-muted"><Sparkles className="mt-0.5 h-4 w-4 shrink-0 text-brand-600" />{t}</li>)}</ul>
        </div>
      )}
      {!todo.length && !tips.length && <p className="flex gap-2 text-success"><CheckCircle2 className="mt-0.5 h-4 w-4" />Everything looks good</p>}
    </div>
  );
}

function Documents({ app, initialDocId }: { app: AppDetail; initialDocId?: string | null }) {
  const docs = app.documents.filter((d) => d.status !== "archived");
  const [selected, setSelected] = useState<string | null>(initialDocId ?? docs[0]?._id ?? null);
  const [adding, setAdding] = useState(false);
  const current = docs.find((d) => d._id === selected) ?? docs[0];
  const missing = app.suggestedDocuments.filter((t) => !docs.some((d) => d.type === t));
  return (
    <div className="space-y-6">
      {missing.length > 0 && (
        <Alert tone="info" title="Still needed for this scholarship">
          <div className="mt-1 flex flex-wrap gap-2">{missing.map((t) => <Badge key={t} tone="brand">{humanize(t)}</Badge>)}</div>
        </Alert>
      )}
      <div className="grid gap-6 lg:grid-cols-[240px_1fr]">
        <div className="space-y-2">
          {docs.map((d) => (
            <button key={d._id} onClick={() => setSelected(d._id)} className={cn("w-full rounded-md border px-3 py-2 text-left text-sm", current?._id === d._id ? "border-brand-600 bg-brand-50" : "border-line hover:bg-surface")}>
              <span className="block font-medium text-ink">{d.title ?? humanize(d.type)}</span>
              <span className="mt-1 flex items-center gap-2 text-xs text-muted">
                v{d.currentVersion}
                {d.status === "approved" && d.approvedVersion === d.currentVersion ? <Badge tone="success">Approved</Badge> : <Badge tone="brand">Ready to review</Badge>}
              </span>
            </button>
          ))}
          <Button variant="outline" className="w-full" onClick={() => setAdding(true)}><FilePlus2 className="h-4 w-4" /> Add document</Button>
        </div>
        {current ? <DocumentEditor key={current._id} app={app} doc={current} /> : <Card><EmptyState title="No documents yet" description="Generate evidence-backed drafts from your confirmed profile, or add your own." action={<Button onClick={() => setAdding(true)}>Add document</Button>} /></Card>}
      </div>
      <AddDocumentDialog app={app} open={adding} onClose={() => setAdding(false)} suggested={missing} onCreated={(docId) => docId && setSelected(docId)} />
    </div>
  );
}

function AddDocumentDialog({ app, open, onClose, suggested, onCreated }: { app: AppDetail; open: boolean; onClose: () => void; suggested: string[]; onCreated: (docId?: string) => void }) {
  const [type, setType] = useState(suggested[0] ?? "statement_of_purpose");
  const [mode, setMode] = useState<"generate" | "manual">("generate");
  const [wordLimit, setWordLimit] = useState("");
  const [instructions, setInstructions] = useState("");
  const [content, setContent] = useState("");
  const create = useAction(
    () => api.post<{ documentId?: string; _id?: string; summary?: string }>(`/applications/${app._id}/documents`, { type, ...(wordLimit ? { wordLimit: Number(wordLimit) } : {}), ...(mode === "manual" ? { content } : instructions ? { instructions } : {}) }),
    {
      success: (r) => r.summary ?? "Document added",
      onSuccess: (r) => {
        onCreated(r.documentId ?? r._id);
        setContent("");
        setInstructions("");
        onClose();
      },
    },
  );
  return (
    <Dialog open={open} onClose={onClose} title="Add a document" wide footer={<><Button variant="outline" onClick={onClose}>Cancel</Button><Button loading={create.isPending} disabled={mode === "manual" && !content.trim()} onClick={() => create.mutate()}>{mode === "generate" ? <><Wand2 className="h-4 w-4" /> Generate draft</> : "Save document"}</Button></>}>
      <div className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Document type">
            <Select value={type} onChange={(e) => setType(e.target.value)}>{DOC_TYPES.map((t) => <option key={t} value={t}>{humanize(t)}</option>)}</Select>
          </Field>
          <Field label="Word limit (optional)"><Input type="number" min={1} value={wordLimit} onChange={(e) => setWordLimit(e.target.value)} /></Field>
        </div>
        <div className="flex gap-2">
          <button onClick={() => setMode("generate")} className={cn("flex-1 rounded-md border px-3 py-2 text-left text-sm", mode === "generate" ? "border-brand-600 bg-brand-50" : "border-line")}><span className="font-medium">Generate from my profile</span><span className="block text-xs text-muted">{type === "academic_cv" ? "Rendered deterministically from your confirmed records" : "AI draft that only uses evidence from your confirmed profile"}</span></button>
          <button onClick={() => setMode("manual")} className={cn("flex-1 rounded-md border px-3 py-2 text-left text-sm", mode === "manual" ? "border-brand-600 bg-brand-50" : "border-line")}><span className="font-medium">Write or paste my own</span><span className="block text-xs text-muted">Checked for word limits and unsupported claims</span></button>
        </div>
        {mode === "generate" ? (
          <Field label="Extra instructions (optional)" hint="e.g. emphasise fieldwork experience; keep a formal tone"><Textarea rows={3} value={instructions} onChange={(e) => setInstructions(e.target.value)} /></Field>
        ) : (
          <Field label="Content (Markdown supported)"><Textarea rows={14} value={content} onChange={(e) => setContent(e.target.value)} /></Field>
        )}
      </div>
    </Dialog>
  );
}

function DocumentEditor({ app, doc }: { app: AppDetail; doc: Doc }) {
  const v = doc.latest;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(v?.content ?? "");
  const [summary, setSummary] = useState("");
  const [showTrace, setShowTrace] = useState(false);
  const [history, setHistory] = useState(false);
  const save = useAction(() => api.put(`/applications/${app._id}/documents/${doc._id}`, { content: draft, ...(summary ? { changeSummary: summary } : {}) }), { success: "New version saved", onSuccess: () => { setEditing(false); setSummary(""); } });
  const approve = useAction(() => api.post(`/applications/${app._id}/documents/${doc._id}/approve/${doc.currentVersion}`), { success: `Version ${doc.currentVersion} approved` });
  const regenerate = useAction(() => api.post(`/applications/${app._id}/documents`, { type: doc.type, ...(doc.wordLimit ? { wordLimit: doc.wordLimit } : {}) }), { success: "New draft generated" });
  const archive = useAction(() => api.del(`/applications/${app._id}/documents/${doc._id}`), { success: "Document removed" });
  const approved = doc.status === "approved" && doc.approvedVersion === doc.currentVersion;
  const c = v?.checks;
  const words = draft.trim() ? draft.trim().split(/\s+/).length : 0;
  const placeholders = hasPlaceholders(v?.content);

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader
          title={doc.title ?? humanize(doc.type)}
          description={v ? `Version ${v.version} · ${v.wordCount} words${doc.wordLimit ? ` / ${doc.wordLimit} limit` : ""} · ${v.createdBy === "agent" ? "Generated" : "Your edit"} · ${formatDateTime(v.createdAt)}` : "No content"}
          action={
            <>
              <Button size="sm" variant="ghost" onClick={() => setHistory(true)}><History className="h-4 w-4" /></Button>
              {!editing && <Button size="sm" variant="outline" onClick={() => { setDraft(v?.content ?? ""); setEditing(true); }}><Pencil className="h-4 w-4" /> Edit</Button>}
              {!editing && <Button size="sm" variant="outline" loading={regenerate.isPending} onClick={() => regenerate.mutate()}><Sparkles className="h-4 w-4" /> Regenerate</Button>}
              {!editing && !approved && v && <Button size="sm" loading={approve.isPending} onClick={() => approve.mutate()}><CheckCircle2 className="h-4 w-4" /> Approve v{doc.currentVersion}</Button>}
              {approved && <Badge tone="success"><Lock className="h-3 w-3" /> Approved</Badge>}
              <Button size="sm" variant="ghost" onClick={() => confirm("Remove this document from the application?") && archive.mutate()}><Trash2 className="h-4 w-4" /></Button>
            </>
          }
        />
        {c && (c.unsupportedClaims?.length || c.missingSections?.length || c.withinWordLimit === false || c.inconsistencies?.length || placeholders) ? (
          <CardBody className="space-y-2 border-b border-line bg-brand-50/40 text-sm">
            <p className="text-xs font-medium uppercase tracking-wide text-subtle">Before you approve</p>
            <ul className="space-y-1.5 text-ink">
              {placeholders > 0 && <li className="flex gap-2"><Circle className="mt-0.5 h-4 w-4 shrink-0 text-slate-300" />Click Edit and fill in the {placeholders} detail{placeholders === 1 ? "" : "s"} shown in [brackets].</li>}
              {c.withinWordLimit === false && <li className="flex gap-2"><Circle className="mt-0.5 h-4 w-4 shrink-0 text-slate-300" />Shorten it to {doc.wordLimit} words (currently {v?.wordCount}).</li>}
              {c.missingSections?.length ? <li className="flex gap-2"><Circle className="mt-0.5 h-4 w-4 shrink-0 text-slate-300" />Add these sections: {c.missingSections.join(", ")}.</li> : null}
              {c.unsupportedClaims?.length ? <li className="flex gap-2"><Sparkles className="mt-0.5 h-4 w-4 shrink-0 text-brand-600" />Check {c.unsupportedClaims.length} statement{c.unsupportedClaims.length === 1 ? "" : "s"} not backed by your CV records.</li> : null}
              {c.inconsistencies?.map((x, i) => <li key={`i${i}`} className="flex gap-2 text-muted"><Sparkles className="mt-0.5 h-4 w-4 shrink-0 text-brand-600" />{x}</li>)}
            </ul>
          </CardBody>
        ) : null}
        <CardBody>
          {editing ? (
            <div className="space-y-3">
              <Textarea rows={22} value={draft} onChange={(e) => setDraft(e.target.value)} className="font-mono text-[13px]" />
              <div className="flex flex-wrap items-center justify-between gap-3">
                <span className={cn("text-xs", doc.wordLimit && words > doc.wordLimit ? "text-danger" : "text-muted")}>{words} words{doc.wordLimit ? ` / ${doc.wordLimit}` : ""}</span>
                <div className="flex gap-2">
                  <Input className="w-64" placeholder="What changed? (optional)" value={summary} onChange={(e) => setSummary(e.target.value)} />
                  <Button variant="outline" onClick={() => setEditing(false)}>Cancel</Button>
                  <Button loading={save.isPending} disabled={!draft.trim() || draft === v?.content} onClick={() => save.mutate()}>Save as v{doc.currentVersion + 1}</Button>
                </div>
              </div>
            </div>
          ) : v ? (
            <Markdown source={v.content} />
          ) : (
            <p className="text-sm text-muted">No content yet.</p>
          )}
        </CardBody>
      </Card>
      {!!v?.traceability?.length && (
        <Card>
          <CardHeader title={`Evidence used (${v.traceability.length})`} description="Each claim in this document is linked to a record in your confirmed profile." action={<Button size="sm" variant="ghost" onClick={() => setShowTrace((s) => !s)}>{showTrace ? "Hide" : "Show"}</Button>} />
          {showTrace && (
            <ul className="divide-y divide-line text-sm">
              {v.traceability.map((t, i) => <li key={i} className="px-5 py-2.5"><p className="text-ink">{t.claim}</p><p className="text-xs text-subtle">{humanize(t.evidenceCollection)}{t.evidenceText ? ` — ${t.evidenceText}` : ""}</p></li>)}
            </ul>
          )}
        </Card>
      )}
      {history && <VersionHistory appId={app._id} docId={doc._id} onClose={() => setHistory(false)} approvedVersion={doc.approvedVersion} />}
    </div>
  );
}

function VersionHistory({ appId, docId, onClose, approvedVersion }: { appId: string; docId: string; onClose: () => void; approvedVersion?: number }) {
  const { data } = useApi<Version[]>(`/applications/${appId}/documents/${docId}/versions`);
  const [open, setOpen] = useState<number | null>(null);
  return (
    <Dialog open onClose={onClose} title="Version history" wide>
      <ul className="divide-y divide-line">
        {data?.map((v) => (
          <li key={v._id} className="py-3">
            <button className="flex w-full items-center justify-between text-left text-sm" onClick={() => setOpen(open === v.version ? null : v.version)}>
              <span><span className="font-medium">v{v.version}</span> · {v.createdBy === "agent" ? "Generated" : "Your edit"} · {v.wordCount} words · {formatDateTime(v.createdAt)}{v.changeSummary ? ` — ${v.changeSummary}` : ""}</span>
              {approvedVersion === v.version && <Badge tone="success">Approved</Badge>}
            </button>
            {open === v.version && <div className="mt-3 rounded-md border border-line p-3"><Markdown source={v.content} /></div>}
          </li>
        ))}
      </ul>
    </Dialog>
  );
}

function Questions({ app }: { app: AppDetail }) {
  const [q, setQ] = useState("");
  const [limit, setLimit] = useState("");
  const add = useAction(() => api.post(`/applications/${app._id}/answers`, { question: q.trim(), ...(limit ? { wordLimit: Number(limit) } : {}), mandatory: true }), { success: "Question added", onSuccess: () => { setQ(""); setLimit(""); } });
  const fromFunder = (app.opportunityId?.applicationQuestions ?? []).filter((fq) => !app.answers.some((a) => a.question === fq.question));
  return (
    <div className="space-y-6">
      {fromFunder.length > 0 && (
        <Alert tone="info" title="Questions listed by the funder">
          <ul className="mt-1 space-y-1">{fromFunder.map((fq, i) => <li key={i} className="flex items-center justify-between gap-2"><span>{fq.question}{fq.wordLimit ? ` (${fq.wordLimit} words)` : ""}</span><Button size="sm" variant="outline" onClick={() => api.post(`/applications/${app._id}/answers`, { question: fq.question, ...(fq.wordLimit ? { wordLimit: fq.wordLimit } : {}), mandatory: true }).then(() => toast.success("Added")).catch(() => toast.error("Could not add"))}>Add</Button></li>)}</ul>
        </Alert>
      )}
      {app.answers.map((a) => <AnswerCard key={`${a._id}:${a.answer ?? ""}:${a.status}`} app={app} a={a} />)}
      <Card>
        <CardHeader title="Add a question from the application form" />
        <CardBody className="flex flex-wrap items-end gap-3">
          <div className="min-w-72 flex-1"><Field label="Question"><Input value={q} onChange={(e) => setQ(e.target.value)} /></Field></div>
          <div className="w-32"><Field label="Word limit"><Input type="number" value={limit} onChange={(e) => setLimit(e.target.value)} /></Field></div>
          <Button disabled={q.trim().length < 3} loading={add.isPending} onClick={() => add.mutate()}>Add question</Button>
        </CardBody>
      </Card>
    </div>
  );
}

function AnswerCard({ app, a }: { app: AppDetail; a: Answer }) {
  const [text, setText] = useState(a.answer ?? "");
  const save = useAction((body: { answer?: string; status?: string }) => api.patch(`/applications/${app._id}/answers/${a._id}`, body), { success: "Saved" });
  const draft = useAction(() => api.post<{ summary?: string }>(`/applications/${app._id}/answers/${a._id}/draft`), { success: (r) => r.summary ?? "Draft written" });
  const words = text.trim() ? text.trim().split(/\s+/).length : 0;
  const dirty = text !== (a.answer ?? "");
  return (
    <Card>
      <CardHeader title={a.question} description={a.wordLimit ? `${a.wordLimit} word limit` : undefined} action={a.status === "approved" ? <Badge tone="success">Approved</Badge> : <Badge tone="warning">Draft</Badge>} />
      <CardBody className="space-y-3">
        <Textarea rows={6} value={text} onChange={(e) => setText(e.target.value)} placeholder="Write your answer, or draft one from your profile" />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className={cn("text-xs", a.wordLimit && words > a.wordLimit ? "text-danger" : "text-muted")}>{words} words{a.wordLimit ? ` / ${a.wordLimit}` : ""}</span>
          <div className="flex gap-2">
            <Button size="sm" variant="outline" loading={draft.isPending} onClick={() => draft.mutate()}><Wand2 className="h-4 w-4" /> Draft from profile</Button>
            <Button size="sm" variant="outline" disabled={!dirty} loading={save.isPending} onClick={() => save.mutate({ answer: text })}>Save</Button>
            {a.status !== "approved" && <Button size="sm" disabled={!text.trim() || (a.wordLimit ? words > a.wordLimit : false)} loading={save.isPending} onClick={() => save.mutate({ answer: text, status: "approved" })}>Approve answer</Button>}
          </div>
        </div>
      </CardBody>
    </Card>
  );
}

function Review({ app }: { app: AppDetail }) {
  const [statement, setStatement] = useState("I confirm that the information in this application is accurate and complete, and I authorise its submission.");
  const [agree, setAgree] = useState(false);
  const check = useAction(() => api.post<{ summary?: string }>(`/applications/${app._id}/quality-check`), { success: (r) => r.summary ?? "Quality check complete" });
  const approve = useAction(
    async () => {
      const { contentHash } = await api.get<{ contentHash: string }>(`/applications/${app._id}/content-hash`);
      return api.post(`/applications/${app._id}/approve`, { kind: "final_submission", statement, contentHash });
    },
    { success: "Final approval recorded. The application is ready for submission." },
  );
  const r = app.readiness;
  const finalApproval = app.approvals?.filter((a) => a.kind === "final_submission").at(-1);
  const canApprove = app.status === "awaiting_approval" && !r?.blockers?.length;

  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <Card>
        <CardHeader title="Final check" description="Makes sure every document is complete, approved and within limits." action={<Button size="sm" loading={check.isPending} onClick={() => check.mutate()}><ShieldCheck className="h-4 w-4" /> Check again</Button>} />
        <CardBody className="space-y-3">
          {r?.assessedAt ? (
            <>
              <div className="flex items-center justify-between text-sm"><span className="text-muted">Last checked {formatDateTime(r.assessedAt)}</span><span className="font-semibold text-navy-900">{r.score}% ready</span></div>
              <Progress value={r.score ?? 0} tone={r.blockers?.length ? "warning" : "success"} />
              <Issues blockers={r.blockers} warnings={r.warnings} />
              {r.aiReview?.error && <p className="text-xs text-muted">AI review skipped: {r.aiReview.error}</p>}
            </>
          ) : (
            <p className="text-sm text-muted">Run a quality check once your documents and answers are approved.</p>
          )}
        </CardBody>
      </Card>
      <Card>
        <CardHeader title="Final approval" description="Binds your approval to the exact approved content. Any later change requires re-approval." />
        <CardBody className="space-y-4">
          {finalApproval && app.status !== "awaiting_approval" && (
            <Alert tone="success" title={`Approved ${formatDateTime(finalApproval.approvedAt)}`}>“{finalApproval.statement}”<span className="mt-1 block font-mono text-[11px] text-subtle">content {finalApproval.contentHash.slice(0, 16)}…</span></Alert>
          )}
          {app.status === "awaiting_approval" ? (
            <>
              {r?.blockers?.length ? <Alert tone="info">Finish the to-do items in the check on the left, then give final approval.</Alert> : null}
              <Field label="Your declaration"><Textarea rows={4} value={statement} onChange={(e) => setStatement(e.target.value)} /></Field>
              <label className="flex items-start gap-2 text-sm"><input type="checkbox" className="mt-0.5 accent-brand-600" checked={agree} onChange={(e) => setAgree(e.target.checked)} /> I have reviewed every document and answer in this application.</label>
              <Button disabled={!canApprove || !agree || statement.trim().length < 20} loading={approve.isPending} onClick={() => approve.mutate()}><CheckCircle2 className="h-4 w-4" /> Give final approval</Button>
            </>
          ) : !finalApproval ? (
            <p className="text-sm text-muted">{PRE_SUBMISSION.slice(0, 4).includes(app.status) ? "Final approval becomes available once the quality check passes." : `Not applicable at status "${humanize(app.status)}".`}</p>
          ) : null}
        </CardBody>
      </Card>
    </div>
  );
}

function SubmissionTab({ app }: { app: AppDetail }) {
  const prepare = useAction(() => api.post<{ summary?: string }>(`/applications/${app._id}/submission/prepare`), { success: (r) => r.summary ?? "Portal analysed" });
  const submit = useAction((submissionId: string) => api.post<{ summary?: string }>(`/applications/${app._id}/submit`, { submissionId }), { success: (r) => r.summary ?? "Submitted" });
  const [manual, setManual] = useState(false);
  const latest = app.submissions[0];
  const canPrepare = ["preparation_in_progress", "awaiting_approval", "ready_for_submission"].includes(app.status);

  return (
    <div className="space-y-6">
      {!app.portalUrl && <Alert tone="warning" title="No portal URL">Add the official application portal URL on the Overview tab to analyse the portal.</Alert>}
      <Card>
        <CardHeader
          title="Submission"
          description="ScholarPilot can analyse the official portal and pre-fill non-sensitive fields. Logins, CAPTCHAs, payments, declarations and identity details always stay with you."
          action={
            <>
              <Button size="sm" variant="outline" disabled={!canPrepare || !app.portalUrl} loading={prepare.isPending} onClick={() => prepare.mutate()}>Analyse portal</Button>
              {app.status === "ready_for_submission" && <Button size="sm" variant="outline" onClick={() => setManual(true)}>I submitted it myself</Button>}
            </>
          }
        />
        {!latest ? (
          <EmptyState title="No submission attempts yet" description={app.status === "ready_for_submission" ? "Analyse the portal, or submit it yourself and record it here." : "Submission becomes available after final approval."} />
        ) : (
          <CardBody className="space-y-4 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={latest.mode === "automated" ? "brand" : "neutral"}>{latest.mode === "automated" ? "Automated filling" : "Guided submission"}</Badge>
              <Badge tone={latest.status === "submitted" ? "success" : latest.status === "failed" || latest.status === "blocked" ? "danger" : "warning"}>{humanize(latest.status)}</Badge>
              <span className="text-xs text-muted">Attempt {latest.attempt} · {latest.portalDomain} · {formatDateTime(latest.createdAt)}</span>
            </div>
            {latest.error && <Alert tone="danger">{latest.error}</Alert>}
            {!!latest.blockers?.length && <Alert tone="warning" title="Why this needs you">{latest.blockers.join("; ")}</Alert>}
            {!!latest.guidedSteps?.length && (
              <div>
                <p className="mb-1 font-medium">Steps to complete on the portal</p>
                <ol className="list-decimal space-y-1 pl-5 text-muted">{latest.guidedSteps.map((s, i) => <li key={i}>{s}</li>)}</ol>
              </div>
            )}
            {!!latest.fields?.length && (
              <div>
                <p className="mb-1 font-medium">Field mapping</p>
                <div className="overflow-x-auto rounded-md border border-line">
                  <table className="w-full text-xs">
                    <thead className="bg-surface text-subtle"><tr><th className="px-3 py-2 text-left">Portal field</th><th className="px-3 py-2 text-left">Filled from</th><th className="px-3 py-2 text-left">State</th></tr></thead>
                    <tbody className="divide-y divide-line">
                      {latest.fields.map((f, i) => (
                        <tr key={i}>
                          <td className="px-3 py-1.5">{f.label}{f.required && <span className="text-danger"> *</span>}</td>
                          <td className="px-3 py-1.5 text-muted">{f.mappedFrom ? humanize(f.mappedFrom.replace(/\./g, " ")) : "—"}</td>
                          <td className="px-3 py-1.5">{f.sensitive ? <Badge tone="warning">You complete</Badge> : f.filled ? <Badge tone="success">Filled</Badge> : <Badge>Unmapped</Badge>}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
            {!!latest.screenshots?.length && (
              <div>
                <p className="mb-2 font-medium">Screenshots</p>
                <div className="grid gap-3 sm:grid-cols-2">
                  {latest.screenshots.map((s, i) => (
                    <a key={i} href={`/api/v1/applications/${app._id}/submissions/${latest._id}/screenshots/${i}`} target="_blank" rel="noopener noreferrer" className="block rounded-md border border-line p-2 hover:border-brand-500">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={`/api/v1/applications/${app._id}/submissions/${latest._id}/screenshots/${i}`} alt={s.label} className="max-h-64 w-full object-cover object-top" />
                      <p className="mt-1 text-xs text-muted">{humanize(s.label)} · {formatDateTime(s.at)}</p>
                    </a>
                  ))}
                </div>
              </div>
            )}
            {latest.status === "awaiting_approval" && latest.mode === "automated" && (
              <Alert tone="info" title="Ready to submit">
                <p>Review the screenshots and field mapping above. Submitting is final and is never retried automatically.</p>
                <Button className="mt-3" disabled={app.status !== "ready_for_submission"} loading={submit.isPending} onClick={() => confirm("Submit this application through the portal now? This cannot be undone.") && submit.mutate(latest._id)}><Send className="h-4 w-4" /> Approve and submit</Button>
                {app.status !== "ready_for_submission" && <p className="mt-2 text-xs">Give final approval on the Review tab first.</p>}
              </Alert>
            )}
            {latest.confirmationRef && <p className="text-success">Portal reference: {latest.confirmationRef}</p>}
          </CardBody>
        )}
      </Card>
      {app.submissions.length > 1 && (
        <Card>
          <CardHeader title="Earlier attempts" />
          <ul className="divide-y divide-line text-sm">{app.submissions.slice(1).map((s) => <li key={s._id} className="flex justify-between px-5 py-2"><span>Attempt {s.attempt} · {humanize(s.mode)}</span><span className="text-muted">{humanize(s.status)} · {formatDateTime(s.createdAt)}</span></li>)}</ul>
        </Card>
      )}
      <ManualSubmitDialog app={app} open={manual} onClose={() => setManual(false)} />
    </div>
  );
}

function ManualSubmitDialog({ app, open, onClose }: { app: AppDetail; open: boolean; onClose: () => void }) {
  const [reference, setReference] = useState("");
  const [evidence, setEvidence] = useState("");
  const mark = useAction(() => api.post(`/applications/${app._id}/mark-submitted`, { ...(reference ? { reference } : {}), evidence }), { success: "Recorded as submitted", onSuccess: onClose });
  return (
    <Dialog open={open} onClose={onClose} title="Record a submission you made yourself" footer={<><Button variant="outline" onClick={onClose}>Cancel</Button><Button disabled={evidence.trim().length < 5} loading={mark.isPending} onClick={() => mark.mutate()}>Record submission</Button></>}>
      <div className="space-y-4">
        <Field label="Reference number (optional)"><Input value={reference} onChange={(e) => setReference(e.target.value)} /></Field>
        <Field label="Evidence" hint="Paste the confirmation email or portal message"><Textarea rows={6} value={evidence} onChange={(e) => setEvidence(e.target.value)} /></Field>
      </div>
    </Dialog>
  );
}

const DECISIONS = ["under_review", "additional_information_requested", "interview_invited", "offered", "waitlisted", "rejected"];

function OutcomeTab({ app }: { app: AppDetail }) {
  const [decision, setDecision] = useState("under_review");
  const [evidence, setEvidence] = useState("");
  const [source, setSource] = useState("email");
  const [feedback, setFeedback] = useState("");
  const [amount, setAmount] = useState("");
  const [currency, setCurrency] = useState("GBP");
  const [acceptBy, setAcceptBy] = useState("");
  const record = useAction(
    () =>
      api.post(`/applications/${app._id}/outcome`, {
        decision,
        evidence,
        evidenceSource: source,
        ...(feedback ? { feedback } : {}),
        ...(decision === "offered" ? { award: { ...(amount ? { amount: { value: Number(amount), currency: currency.toUpperCase(), period: "total" } } : {}), ...(acceptBy ? { acceptanceDeadline: acceptBy } : {}) } } : {}),
      }),
    { success: "Outcome recorded", onSuccess: () => { setEvidence(""); setFeedback(""); } },
  );
  const submittedLike = !PRE_SUBMISSION.includes(app.status) && !["withdrawn", "closed"].includes(app.status);
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <Card>
        <CardHeader title="Record a funder decision" description="Outcomes require evidence — paste the email or portal message." />
        <CardBody className="space-y-4">
          {!submittedLike ? (
            <p className="text-sm text-muted">Decisions can be recorded once the application is submitted.</p>
          ) : (
            <>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Decision"><Select value={decision} onChange={(e) => setDecision(e.target.value)}>{DECISIONS.map((d) => <option key={d} value={d}>{humanize(d)}</option>)}</Select></Field>
                <Field label="Where it came from"><Select value={source} onChange={(e) => setSource(e.target.value)}><option value="email">Email</option><option value="portal">Portal</option><option value="user_reported">Other</option></Select></Field>
              </div>
              <Field label="Evidence"><Textarea rows={5} value={evidence} onChange={(e) => setEvidence(e.target.value)} placeholder="Paste the funder's message" /></Field>
              {decision === "rejected" && <Field label="Feedback (optional)" hint="If the funder gave reasons, ScholarPilot extracts them to guide future applications"><Textarea rows={3} value={feedback} onChange={(e) => setFeedback(e.target.value)} /></Field>}
              {decision === "offered" && (
                <div className="grid gap-4 sm:grid-cols-3">
                  <Field label="Currency"><Input maxLength={3} value={currency} onChange={(e) => setCurrency(e.target.value)} /></Field>
                  <Field label="Award amount"><Input type="number" value={amount} onChange={(e) => setAmount(e.target.value)} /></Field>
                  <Field label="Respond by"><Input type="date" value={acceptBy} onChange={(e) => setAcceptBy(e.target.value)} /></Field>
                </div>
              )}
              <Button disabled={evidence.trim().length < 10} loading={record.isPending} onClick={() => record.mutate()}>Record outcome</Button>
            </>
          )}
        </CardBody>
      </Card>
      <Card>
        <CardHeader title="Recorded decisions" />
        {!app.decisions.length ? <EmptyState title="No decisions recorded" /> : (
          <ul className="divide-y divide-line text-sm">
            {app.decisions.map((d) => (
              <li key={d._id} className="px-5 py-3">
                <div className="flex items-center justify-between"><AppStatusBadge status={d.decision} /><span className="text-xs text-muted">{formatDate(d.createdAt)}</span></div>
                <p className="mt-1.5 line-clamp-3 text-muted">{d.evidence}</p>
                {!!d.reasons?.length && <div className="mt-1.5 flex flex-wrap gap-1">{d.reasons.map((r, i) => <Badge key={i} tone="warning">{humanize(r.category)}</Badge>)}</div>}
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}

function Timeline({ app }: { app: AppDetail }) {
  return (
    <Card>
      <CardHeader title="Timeline" description="Every change to this application, with who made it" />
      {!app.events.length ? <EmptyState title="No events" /> : (
        <ol className="divide-y divide-line">
          {app.events.map((e) => (
            <li key={e._id} className="flex items-start justify-between gap-4 px-5 py-3 text-sm">
              <div>
                <p className="text-ink">{e.type === "status_change" || (e.from && e.to) ? <>Status: {humanize(e.from)} → <strong>{humanize(e.to)}</strong></> : humanize(e.type)}</p>
                {e.data && Object.keys(e.data).length > 0 && <p className="mt-0.5 text-xs text-muted">{Object.entries(e.data).filter(([, v]) => v != null && typeof v !== "object").map(([k, v]) => `${humanize(k)}: ${String(v).slice(0, 80)}`).join(" · ")}</p>}
              </div>
              <div className="shrink-0 text-right text-xs text-muted">
                <p>{formatDateTime(e.createdAt)}</p>
                <p>{e.actor === "user" ? "You" : humanize(e.actor?.replace("agent:", ""))}</p>
              </div>
            </li>
          ))}
        </ol>
      )}
    </Card>
  );
}

