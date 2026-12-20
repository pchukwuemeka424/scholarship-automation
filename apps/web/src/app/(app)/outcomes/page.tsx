"use client";

import { Award as AwardIcon, CheckCircle2, Plus, Trash2 } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { AppStatusBadge, DeadlineText } from "@/components/status";
import { Alert, Badge, Button, Card, CardBody, CardHeader, Dialog, EmptyState, Field, Input, PageHeader, QueryState, Select, Stat, Tabs, Textarea } from "@/components/ui";
import { api } from "@/lib/api";
import { useAction, useApi } from "@/lib/hooks";
import { formatDate, humanize } from "@/lib/utils";

type Money = { value?: number; currency?: string; period?: string };
type Obligation = { _id: string; type: string; title?: string; dueAt: string; status: string; notes?: string };
type Award = { _id: string; title: string; funder?: string; amount?: Money; stipend?: Money; tuitionCoverage?: string; startDate?: string; endDate?: string; acceptanceDeadline?: string; conditions?: string[]; status: string; applicationId?: string; obligations: Obligation[] };
type Decision = { _id: string; decision: string; evidence: string; evidenceSource: string; feedback?: string; reasons?: { category: string; detail: string }[]; createdAt: string; applicationId?: { _id: string; opportunityId?: { title: string; organisationName?: string } } };
type Insights = { note: string; submitted: number; offers: number; rejections: number; interviews: number; rejectionReasons: Record<string, number>; byFundingType: Record<string, Record<string, number>>; recommendations: string[] };

const fmtMoney = (m?: Money) => (m?.value != null ? `${m.currency ?? ""} ${m.value.toLocaleString()}${m.period && m.period !== "total" ? ` / ${m.period}` : ""}` : null);

export default function OutcomesPage() {
  const [tab, setTab] = useState<"awards" | "decisions" | "insights">("awards");
  const [adding, setAdding] = useState(false);
  return (
    <div>
      <PageHeader title="Outcomes & Awards" description="Funder decisions, offers you hold, and the obligations that come with them. Insights are counts of your own outcomes — never predictions." actions={<Button variant="outline" onClick={() => setAdding(true)}><Plus className="h-4 w-4" /> Add an award</Button>} />
      <Tabs value={tab} onChange={setTab} tabs={[{ value: "awards", label: "Awards" }, { value: "decisions", label: "Decisions" }, { value: "insights", label: "Insights" }]} />
      <div className="mt-6">
        {tab === "awards" && <Awards />}
        {tab === "decisions" && <Decisions />}
        {tab === "insights" && <InsightsTab />}
      </div>
      {adding && <AddAwardDialog onClose={() => setAdding(false)} />}
    </div>
  );
}

function Awards() {
  const { data, isPending, error } = useApi<Award[]>("/awards");
  return (
    <QueryState isPending={isPending} error={error}>
      {!data?.length ? (
        <Card><EmptyState icon={AwardIcon} title="No awards yet" description="When you record an offer on an application, it appears here with its acceptance deadline and obligations." /></Card>
      ) : (
        <div className="space-y-6">{data.map((a) => <AwardCard key={a._id} a={a} />)}</div>
      )}
    </QueryState>
  );
}

function AwardCard({ a }: { a: Award }) {
  const [deciding, setDeciding] = useState<"accept" | "decline" | null>(null);
  const [statement, setStatement] = useState("");
  const [obl, setObl] = useState(false);
  const decide = useAction(() => api.post(`/awards/${a._id}/decision`, { decision: deciding, statement }), { success: deciding === "accept" ? "Offer accepted and recorded" : "Offer declined and recorded", onSuccess: () => setDeciding(null) });
  const setStatus = useAction((status: string) => api.patch(`/awards/${a._id}`, { status }), { success: "Award updated" });
  const updateObl = useAction(({ id, status }: { id: string; status: string }) => api.patch(`/renewals/${id}`, { status }), { success: "Obligation updated" });
  const delObl = useAction((id: string) => api.del(`/renewals/${id}`), { success: "Obligation removed" });
  return (
    <Card>
      <CardHeader
        title={a.title}
        description={[a.funder, a.startDate && `${formatDate(a.startDate)} – ${formatDate(a.endDate)}`].filter(Boolean).join(" · ")}
        action={
          <>
            <Badge tone={a.status === "offered" ? "warning" : a.status === "accepted" || a.status === "active" ? "success" : "neutral"}>{humanize(a.status)}</Badge>
            {a.status === "accepted" && <Button size="sm" variant="outline" onClick={() => setStatus.mutate("active")}>Mark active</Button>}
            {a.status === "active" && <Button size="sm" variant="outline" onClick={() => setStatus.mutate("completed")}>Mark completed</Button>}
          </>
        }
      />
      <CardBody className="space-y-4 text-sm">
        <div className="grid gap-4 sm:grid-cols-4">
          <div><p className="text-xs uppercase text-subtle">Amount</p><p className="mt-0.5">{fmtMoney(a.amount) ?? "—"}</p></div>
          <div><p className="text-xs uppercase text-subtle">Stipend</p><p className="mt-0.5">{fmtMoney(a.stipend) ?? "—"}</p></div>
          <div><p className="text-xs uppercase text-subtle">Tuition</p><p className="mt-0.5">{humanize(a.tuitionCoverage ?? "unknown")}</p></div>
          <div><p className="text-xs uppercase text-subtle">Respond by</p><p className="mt-0.5"><DeadlineText date={a.acceptanceDeadline} text="—" /></p></div>
        </div>
        {!!a.conditions?.length && <div><p className="text-xs uppercase text-subtle">Conditions</p><ul className="mt-1 list-disc pl-5">{a.conditions.map((c, i) => <li key={i}>{c}</li>)}</ul></div>}
        {a.status === "offered" && (
          <Alert tone="info" title="Respond to this offer">
            <p>Accepting or declining is a formal decision. ScholarPilot records your statement as consent; you still need to respond to the funder through their official channel.</p>
            <div className="mt-3 flex gap-2"><Button size="sm" onClick={() => { setDeciding("accept"); setStatement("I accept this funding offer and agree to its terms and conditions."); }}>Accept</Button><Button size="sm" variant="outline" onClick={() => { setDeciding("decline"); setStatement("I decline this funding offer."); }}>Decline</Button></div>
          </Alert>
        )}
        <div>
          <div className="mb-2 flex items-center justify-between"><p className="text-xs uppercase text-subtle">Obligations</p><Button size="sm" variant="ghost" onClick={() => setObl(true)}><Plus className="h-4 w-4" /> Add</Button></div>
          {!a.obligations.length ? <p className="text-muted">No reports, renewals or milestones recorded.</p> : (
            <ul className="divide-y divide-line rounded-md border border-line">
              {a.obligations.map((o) => (
                <li key={o._id} className="flex items-center justify-between gap-3 px-3 py-2">
                  <div><p className="text-ink">{o.title ?? humanize(o.type)}</p><p className="text-xs text-muted">{humanize(o.type)} · <DeadlineText date={o.dueAt} /></p></div>
                  <div className="flex items-center gap-1">
                    {o.status === "upcoming" ? <Button size="sm" variant="ghost" onClick={() => updateObl.mutate({ id: o._id, status: "completed" })}><CheckCircle2 className="h-4 w-4" /> Done</Button> : <Badge tone={o.status === "completed" ? "success" : "danger"}>{humanize(o.status)}</Badge>}
                    <Button size="icon" variant="ghost" onClick={() => delObl.mutate(o._id)} aria-label="Remove"><Trash2 className="h-4 w-4" /></Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </CardBody>
      <Dialog open={deciding !== null} onClose={() => setDeciding(null)} title={deciding === "accept" ? "Accept offer" : "Decline offer"} footer={<><Button variant="outline" onClick={() => setDeciding(null)}>Cancel</Button><Button variant={deciding === "decline" ? "danger" : "primary"} disabled={statement.trim().length < 20} loading={decide.isPending} onClick={() => decide.mutate()}>Confirm</Button></>}>
        <Field label="Your statement" hint="Recorded with a timestamp as your consent"><Textarea rows={4} value={statement} onChange={(e) => setStatement(e.target.value)} /></Field>
      </Dialog>
      {obl && <ObligationDialog awardId={a._id} onClose={() => setObl(false)} />}
    </Card>
  );
}

function ObligationDialog({ awardId, onClose }: { awardId: string; onClose: () => void }) {
  const [type, setType] = useState("progress_report");
  const [title, setTitle] = useState("");
  const [dueAt, setDueAt] = useState("");
  const [notes, setNotes] = useState("");
  const add = useAction(() => api.post(`/awards/${awardId}/obligations`, { type, title, dueAt, ...(notes ? { notes } : {}) }), { success: "Obligation added — reminders scheduled", onSuccess: onClose });
  return (
    <Dialog open onClose={onClose} title="Add an obligation" footer={<><Button variant="outline" onClick={onClose}>Cancel</Button><Button disabled={title.length < 2 || !dueAt} loading={add.isPending} onClick={() => add.mutate()}>Add</Button></>}>
      <div className="space-y-4">
        <Field label="Type"><Select value={type} onChange={(e) => setType(e.target.value)}>{["renewal", "progress_report", "grant_report", "expenditure_milestone", "acceptance"].map((t) => <option key={t} value={t}>{humanize(t)}</option>)}</Select></Field>
        <Field label="Title"><Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Annual progress report" /></Field>
        <Field label="Due date"><Input type="date" value={dueAt} onChange={(e) => setDueAt(e.target.value)} /></Field>
        <Field label="Notes"><Textarea rows={3} value={notes} onChange={(e) => setNotes(e.target.value)} /></Field>
      </div>
    </Dialog>
  );
}

function AddAwardDialog({ onClose }: { onClose: () => void }) {
  const [v, setV] = useState({ title: "", funder: "", currency: "GBP", amount: "", tuitionCoverage: "unknown", startDate: "", endDate: "", acceptanceDeadline: "", status: "offered", conditions: "" });
  const set = (k: keyof typeof v) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setV({ ...v, [k]: e.target.value });
  const add = useAction(
    () =>
      api.post("/awards", {
        title: v.title,
        ...(v.funder ? { funder: v.funder } : {}),
        ...(v.amount ? { amount: { value: Number(v.amount), currency: v.currency.toUpperCase(), period: "total" } } : {}),
        tuitionCoverage: v.tuitionCoverage,
        ...(v.startDate ? { startDate: v.startDate } : {}),
        ...(v.endDate ? { endDate: v.endDate } : {}),
        ...(v.acceptanceDeadline ? { acceptanceDeadline: v.acceptanceDeadline } : {}),
        conditions: v.conditions.split("\n").map((s) => s.trim()).filter(Boolean),
        status: v.status,
      }),
    { success: "Award added", onSuccess: onClose },
  );
  return (
    <Dialog open onClose={onClose} title="Add an award" description="For funding you secured outside ScholarPilot" wide footer={<><Button variant="outline" onClick={onClose}>Cancel</Button><Button disabled={v.title.length < 2} loading={add.isPending} onClick={() => add.mutate()}>Add award</Button></>}>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Title"><Input value={v.title} onChange={set("title")} /></Field>
        <Field label="Funder"><Input value={v.funder} onChange={set("funder")} /></Field>
        <Field label="Currency"><Input maxLength={3} value={v.currency} onChange={set("currency")} /></Field>
        <Field label="Total amount"><Input type="number" value={v.amount} onChange={set("amount")} /></Field>
        <Field label="Tuition coverage"><Select value={v.tuitionCoverage} onChange={set("tuitionCoverage")}>{["full", "partial", "none", "unknown"].map((t) => <option key={t} value={t}>{humanize(t)}</option>)}</Select></Field>
        <Field label="Status"><Select value={v.status} onChange={set("status")}><option value="offered">Offered</option><option value="accepted">Accepted</option><option value="active">Active</option></Select></Field>
        <Field label="Start date"><Input type="date" value={v.startDate} onChange={set("startDate")} /></Field>
        <Field label="End date"><Input type="date" value={v.endDate} onChange={set("endDate")} /></Field>
        <Field label="Respond by"><Input type="date" value={v.acceptanceDeadline} onChange={set("acceptanceDeadline")} /></Field>
        <div className="sm:col-span-2"><Field label="Conditions (one per line)"><Textarea rows={3} value={v.conditions} onChange={set("conditions")} /></Field></div>
      </div>
    </Dialog>
  );
}

function Decisions() {
  const { data, isPending, error } = useApi<{ items: Decision[] }>("/outcomes?pageSize=100");
  return (
    <QueryState isPending={isPending} error={error}>
      <Card>
        {!data?.items.length ? <EmptyState title="No decisions recorded" description="Record funder decisions from each application's Outcome tab." /> : (
          <ul className="divide-y divide-line">
            {data.items.map((d) => (
              <li key={d._id} className="px-5 py-4 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  {d.applicationId ? <Link href={`/applications/${d.applicationId._id}`} className="font-medium text-navy-900 hover:underline">{d.applicationId.opportunityId?.title ?? "Application"}</Link> : <span>Application</span>}
                  <div className="flex items-center gap-2"><AppStatusBadge status={d.decision} /><span className="text-xs text-muted">{formatDate(d.createdAt)} · {humanize(d.evidenceSource)}</span></div>
                </div>
                <p className="mt-1.5 line-clamp-2 text-muted">{d.evidence}</p>
                {!!d.reasons?.length && <div className="mt-2 flex flex-wrap gap-1">{d.reasons.map((r, i) => <Badge key={i} tone="warning">{humanize(r.category)}</Badge>)}</div>}
              </li>
            ))}
          </ul>
        )}
      </Card>
    </QueryState>
  );
}

function InsightsTab() {
  const { data, isPending, error } = useApi<Insights>("/outcomes/insights");
  return (
    <QueryState isPending={isPending} error={error}>
      {data && (
        <div className="space-y-6">
          <p className="text-sm text-muted">{data.note}</p>
          <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
            <Stat label="Submitted" value={data.submitted} />
            <Stat label="Interviews" value={data.interviews} />
            <Stat label="Offers" value={data.offers} />
            <Stat label="Unsuccessful" value={data.rejections} />
          </div>
          <div className="grid gap-6 lg:grid-cols-2">
            <Card>
              <CardHeader title="Reasons given in feedback" />
              <CardBody>
                {!Object.keys(data.rejectionReasons).length ? <p className="text-sm text-muted">No feedback reasons recorded yet.</p> : (
                  <ul className="space-y-2 text-sm">{Object.entries(data.rejectionReasons).sort((a, b) => b[1] - a[1]).map(([k, n]) => <li key={k} className="flex justify-between"><span>{humanize(k)}</span><span className="font-medium">{n}</span></li>)}</ul>
                )}
                {!!data.recommendations.length && <div className="mt-4 border-t border-line pt-3"><p className="mb-1 text-xs uppercase text-subtle">Suggested focus</p><ul className="list-disc space-y-1 pl-5 text-sm">{data.recommendations.map((r, i) => <li key={i}>{r}</li>)}</ul></div>}
              </CardBody>
            </Card>
            <Card>
              <CardHeader title="Decisions by funding type" />
              <CardBody>
                {!Object.keys(data.byFundingType).length ? <p className="text-sm text-muted">No decided applications yet.</p> : (
                  <table className="w-full text-sm">
                    <thead className="text-xs uppercase text-subtle"><tr><th className="py-1 text-left">Type</th><th className="text-right">Offered</th><th className="text-right">Waitlisted</th><th className="text-right">Unsuccessful</th></tr></thead>
                    <tbody>{Object.entries(data.byFundingType).map(([t, c]) => <tr key={t} className="border-t border-line"><td className="py-1.5">{humanize(t)}</td><td className="text-right">{c.offered ?? 0}</td><td className="text-right">{c.waitlisted ?? 0}</td><td className="text-right">{c.rejected ?? 0}</td></tr>)}</tbody>
                  </table>
                )}
              </CardBody>
            </Card>
          </div>
        </div>
      )}
    </QueryState>
  );
}
