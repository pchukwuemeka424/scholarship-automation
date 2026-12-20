"use client";

import { Inbox, Mail, PenSquare, Send } from "lucide-react";
import { useState } from "react";
import { Alert, Badge, Button, Card, CardBody, CardHeader, Dialog, EmptyState, Field, Input, PageHeader, Pager, QueryState, Select, Tabs, Textarea } from "@/components/ui";
import { api, qs } from "@/lib/api";
import { useAction, useApi } from "@/lib/hooks";
import { formatDate, formatDateTime, humanize } from "@/lib/utils";

type Email = { _id: string; kind: string; direction: "outbound" | "inbound"; to?: string; from?: string; subject?: string; body?: string; status: string; approvedAt?: string; sentAt?: string; receivedAt?: string; error?: string; generatedBy?: string; createdAt: string; applicationId?: string };
type Followup = { _id: string; reason?: string; dueAt: string; status: string; draftEmailId?: string; applicationId?: { _id: string; status: string; opportunityId?: { title: string } } };
type AppLite = { _id: string; opportunityId: { title: string } | null };

const KINDS = ["university_enquiry", "supervisor_enquiry", "funding_clarification", "followup", "interview_response", "acceptance", "extension_request", "other"];

export default function CommunicationsPage() {
  const [tab, setTab] = useState<"outbox" | "inbox" | "followups">("outbox");
  const [compose, setCompose] = useState(false);
  const [logInbound, setLogInbound] = useState(false);
  const { data: followups } = useApi<Followup[]>("/followups");
  return (
    <div>
      <PageHeader
        title="Communications"
        description="Emails to universities, supervisors and funders. Drafts are never sent without your approval, and inbound messages are treated as untrusted."
        actions={<><Button variant="outline" onClick={() => setLogInbound(true)}><Inbox className="h-4 w-4" /> Log a received email</Button><Button onClick={() => setCompose(true)}><PenSquare className="h-4 w-4" /> New email</Button></>}
      />
      <Tabs value={tab} onChange={setTab} tabs={[{ value: "outbox", label: "Drafts & sent" }, { value: "inbox", label: "Received" }, { value: "followups", label: "Follow-ups", count: followups?.length ?? 0 }]} />
      <div className="mt-6">
        {tab === "outbox" && <EmailList direction="outbound" />}
        {tab === "inbox" && <EmailList direction="inbound" />}
        {tab === "followups" && <Followups items={followups} />}
      </div>
      {compose && <ComposeDialog onClose={() => setCompose(false)} />}
      {logInbound && <InboundDialog onClose={() => setLogInbound(false)} />}
    </div>
  );
}

function EmailList({ direction }: { direction: "outbound" | "inbound" }) {
  const [page, setPage] = useState(1);
  const { data, isPending, error } = useApi<{ items: Email[]; total: number }>(`/communications${qs({ page, pageSize: 50, status: direction === "inbound" ? "received" : undefined })}`);
  const [open, setOpen] = useState<Email | null>(null);
  const items = (data?.items ?? []).filter((e) => e.direction === direction);
  return (
    <QueryState isPending={isPending} error={error}>
      <Card>
        {!items.length ? (
          <EmptyState icon={Mail} title={direction === "inbound" ? "No received emails logged" : "No emails yet"} description={direction === "inbound" ? "Paste emails from funders here to detect decisions and response deadlines." : "Draft supervisor enquiries from Research & Supervisors, or write a new email."} />
        ) : (
          <ul className="divide-y divide-line">
            {items.map((e) => (
              <li key={e._id}>
                <button onClick={() => setOpen(e)} className="flex w-full items-start justify-between gap-4 px-5 py-3 text-left hover:bg-surface">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-ink">{e.subject || "(no subject)"}</p>
                    <p className="mt-0.5 truncate text-xs text-muted">{direction === "inbound" ? `From ${e.from}` : e.to ? `To ${e.to}` : "No recipient yet"} · {humanize(e.kind)}</p>
                  </div>
                  <div className="flex shrink-0 flex-col items-end gap-1">
                    <Badge tone={e.status === "sent" ? "success" : e.status === "failed" ? "danger" : e.status === "approved" ? "brand" : e.status === "received" ? "neutral" : "warning"}>{humanize(e.status)}</Badge>
                    <span className="text-xs text-subtle">{formatDate(e.sentAt ?? e.receivedAt ?? e.createdAt)}</span>
                  </div>
                </button>
              </li>
            ))}
          </ul>
        )}
      </Card>
      <div className="mt-4"><Pager page={page} total={data?.total ?? 0} pageSize={50} onPage={setPage} /></div>
      {open && <EmailDialog email={open} onClose={() => setOpen(null)} />}
    </QueryState>
  );
}

function EmailDialog({ email, onClose }: { email: Email; onClose: () => void }) {
  const [to, setTo] = useState(email.to ?? "");
  const [subject, setSubject] = useState(email.subject ?? "");
  const [body, setBody] = useState(email.body ?? "");
  const editable = email.direction === "outbound" && ["draft", "approved", "failed"].includes(email.status);
  const dirty = to !== (email.to ?? "") || subject !== (email.subject ?? "") || body !== (email.body ?? "");
  const save = useAction(() => api.patch(`/communications/${email._id}`, { ...(to ? { to } : {}), subject, body }), { success: "Draft saved — approve it again before sending", onSuccess: onClose });
  const approve = useAction(() => api.post(`/communications/${email._id}/approve`), { success: "Approved for sending", onSuccess: onClose });
  const send = useAction(() => api.post(`/communications/${email._id}/send`), { success: "Email sent", onSuccess: onClose });
  const placeholders = /\[[^\]]{2,}\]/.test(body);
  return (
    <Dialog
      open
      onClose={onClose}
      wide
      title={email.direction === "inbound" ? "Received email" : humanize(email.status) + " email"}
      description={email.direction === "inbound" ? `From ${email.from} · ${formatDateTime(email.receivedAt ?? email.createdAt)}` : email.sentAt ? `Sent ${formatDateTime(email.sentAt)}` : email.generatedBy === "agent" ? "Drafted by ScholarPilot — review carefully" : undefined}
      footer={
        editable ? (
          <>
            {dirty && <Button variant="outline" loading={save.isPending} onClick={() => save.mutate()}>Save changes</Button>}
            {!dirty && email.status === "draft" && <Button loading={approve.isPending} disabled={!to || placeholders} onClick={() => approve.mutate()}>Approve</Button>}
            {!dirty && email.status === "approved" && <Button loading={send.isPending} onClick={() => confirm(`Send this email to ${email.to}?`) && send.mutate()}><Send className="h-4 w-4" /> Send</Button>}
          </>
        ) : <Button variant="outline" onClick={onClose}>Close</Button>
      }
    >
      {email.error && <Alert tone="danger" className="mb-4">{email.error}</Alert>}
      {placeholders && editable && <Alert tone="warning" className="mb-4">Replace the [bracketed] placeholders before approving.</Alert>}
      {editable ? (
        <div className="space-y-4">
          <Field label="To"><Input type="email" value={to} onChange={(e) => setTo(e.target.value)} /></Field>
          <Field label="Subject"><Input value={subject} onChange={(e) => setSubject(e.target.value)} /></Field>
          <Field label="Message"><Textarea rows={14} value={body} onChange={(e) => setBody(e.target.value)} /></Field>
        </div>
      ) : (
        <div className="space-y-2 text-sm">
          <p><span className="text-muted">Subject:</span> {email.subject}</p>
          <pre className="whitespace-pre-wrap rounded-md border border-line bg-surface p-3 font-sans text-sm">{email.body}</pre>
        </div>
      )}
    </Dialog>
  );
}

function ComposeDialog({ onClose }: { onClose: () => void }) {
  const [mode, setMode] = useState<"ai" | "manual">("ai");
  const [kind, setKind] = useState("funding_clarification");
  const [to, setTo] = useState("");
  const [applicationId, setApplicationId] = useState("");
  const [instructions, setInstructions] = useState("");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const { data: apps } = useApi<{ items: AppLite[] }>("/applications?pageSize=100&active=true");
  const create = useAction(
    () =>
      mode === "ai"
        ? api.post("/communications/draft", { kind, ...(to ? { to } : {}), ...(applicationId ? { applicationId } : {}), ...(instructions ? { instructions } : {}) })
        : api.post("/communications", { kind, ...(to ? { to } : {}), subject, body, ...(applicationId ? { applicationId } : {}) }),
    { success: "Draft saved — open it to review and approve", onSuccess: onClose },
  );
  return (
    <Dialog open onClose={onClose} title="New email" wide footer={<><Button variant="outline" onClick={onClose}>Cancel</Button><Button loading={create.isPending} disabled={mode === "manual" && (!subject || !body)} onClick={() => create.mutate()}>{mode === "ai" ? "Draft with AI" : "Save draft"}</Button></>}>
      <div className="space-y-4">
        <div className="flex gap-2">
          <Button size="sm" variant={mode === "ai" ? "primary" : "outline"} onClick={() => setMode("ai")}>Draft from my profile</Button>
          <Button size="sm" variant={mode === "manual" ? "primary" : "outline"} onClick={() => setMode("manual")}>Write it myself</Button>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Type"><Select value={kind} onChange={(e) => setKind(e.target.value)}>{KINDS.map((k) => <option key={k} value={k}>{humanize(k)}</option>)}</Select></Field>
          <Field label="To (optional)"><Input type="email" value={to} onChange={(e) => setTo(e.target.value)} /></Field>
        </div>
        <Field label="Related application (optional)">
          <Select value={applicationId} onChange={(e) => setApplicationId(e.target.value)}>
            <option value="">None</option>
            {apps?.items.map((a) => <option key={a._id} value={a._id}>{a.opportunityId?.title ?? a._id}</option>)}
          </Select>
        </Field>
        {mode === "ai" ? (
          <Field label="What should the email ask or say?"><Textarea rows={4} value={instructions} onChange={(e) => setInstructions(e.target.value)} placeholder="e.g. Ask whether applicants with a three-year bachelor's degree are eligible" /></Field>
        ) : (
          <>
            <Field label="Subject"><Input value={subject} onChange={(e) => setSubject(e.target.value)} /></Field>
            <Field label="Message"><Textarea rows={10} value={body} onChange={(e) => setBody(e.target.value)} /></Field>
          </>
        )}
      </div>
    </Dialog>
  );
}

function InboundDialog({ onClose }: { onClose: () => void }) {
  const [from, setFrom] = useState("");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [applicationId, setApplicationId] = useState("");
  const [result, setResult] = useState<{ suggestion?: { decision: string; note: string; evidence?: string } | null; responseDeadline?: string | null; injectionWarning?: boolean } | null>(null);
  const { data: apps } = useApi<{ items: AppLite[] }>("/applications?pageSize=100");
  const log = useAction(() => api.post<NonNullable<typeof result>>("/communications/inbound", { from, subject, body, ...(applicationId ? { applicationId } : {}) }), { success: "Email logged", onSuccess: (r) => setResult(r) });
  const record = useAction(() => api.post(`/applications/${applicationId}/outcome`, { decision: result!.suggestion!.decision, evidence: `${subject}\n\n${body}`.slice(0, 4000), evidenceSource: "email" }), { success: "Outcome recorded", onSuccess: onClose });
  return (
    <Dialog open onClose={onClose} title="Log a received email" description="Paste an email from a funder or university. It is stored as untrusted content and analysed for decisions and deadlines." wide footer={result ? <Button variant="outline" onClick={onClose}>Done</Button> : <><Button variant="outline" onClick={onClose}>Cancel</Button><Button disabled={!from || !body} loading={log.isPending} onClick={() => log.mutate()}>Log email</Button></>}>
      {result ? (
        <div className="space-y-4">
          {result.injectionWarning && <Alert tone="warning" title="Suspicious content">This email contained text that looked like instructions to an AI. It was stored but not acted on.</Alert>}
          {result.responseDeadline && <Alert tone="info" title="Response deadline detected">{formatDate(result.responseDeadline)}</Alert>}
          {result.suggestion ? (
            <Alert tone="success" title={`This looks like: ${humanize(result.suggestion.decision)}`}>
              <p>{result.suggestion.note}</p>
              {applicationId ? <Button className="mt-3" size="sm" loading={record.isPending} onClick={() => record.mutate()}>Confirm and record outcome</Button> : <p className="mt-2 text-xs">Link the email to an application to record the outcome.</p>}
            </Alert>
          ) : <p className="text-sm text-muted">No decision detected in this email.</p>}
        </div>
      ) : (
        <div className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="From"><Input value={from} onChange={(e) => setFrom(e.target.value)} /></Field>
            <Field label="Related application">
              <Select value={applicationId} onChange={(e) => setApplicationId(e.target.value)}>
                <option value="">None</option>
                {apps?.items.map((a) => <option key={a._id} value={a._id}>{a.opportunityId?.title ?? a._id}</option>)}
              </Select>
            </Field>
          </div>
          <Field label="Subject"><Input value={subject} onChange={(e) => setSubject(e.target.value)} /></Field>
          <Field label="Message"><Textarea rows={10} value={body} onChange={(e) => setBody(e.target.value)} /></Field>
        </div>
      )}
    </Dialog>
  );
}

function Followups({ items }: { items?: Followup[] }) {
  if (!items?.length) return <Card><EmptyState title="No follow-ups due" description="ScholarPilot suggests a follow-up when a submitted application has had no update for six weeks." /></Card>;
  return (
    <Card>
      <ul className="divide-y divide-line">{items.map((f) => <FollowupRow key={f._id} f={f} />)}</ul>
    </Card>
  );
}

function FollowupRow({ f }: { f: Followup }) {
  const draft = useAction(() => api.post(`/followups/${f._id}/draft`), { success: "Follow-up drafted — review it under Drafts & sent" });
  const update = useAction((status: string) => api.patch(`/followups/${f._id}`, { status }), { success: "Updated" });
  const overdue = new Date(f.dueAt).getTime() < Date.now();
  return (
    <li className="flex flex-wrap items-center justify-between gap-3 px-5 py-3">
      <div className="min-w-0">
        <p className="text-sm font-medium text-ink">{f.applicationId?.opportunityId?.title ?? "Follow-up"}</p>
        <p className="text-xs text-muted">{f.reason} · due {formatDate(f.dueAt)} {overdue && <Badge tone="warning">Due</Badge>}</p>
      </div>
      <div className="flex gap-2">
        {f.status === "pending" && <Button size="sm" variant="outline" loading={draft.isPending} onClick={() => draft.mutate()}>Draft email</Button>}
        <Button size="sm" variant="ghost" onClick={() => update.mutate("done")}>Mark done</Button>
        <Button size="sm" variant="ghost" onClick={() => update.mutate("cancelled")}>Dismiss</Button>
      </div>
    </li>
  );
}
