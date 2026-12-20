"use client";

import { Pause, Play, RotateCcw, Zap } from "lucide-react";
import { useState } from "react";
import { RunStatusBadge } from "@/components/status";
import { Alert, Badge, Button, Card, CardBody, CardHeader, EmptyState, PageHeader, Pager, QueryState, Select, Stat, Table, Tabs } from "@/components/ui";
import { api, qs } from "@/lib/api";
import { useAction, useApi, useMe } from "@/lib/hooks";
import { useActivityStream, type ActivityEvent } from "@/lib/sse";
import { formatDateTime, humanize, timeAgo } from "@/lib/utils";

type Status = { paused: boolean; automation?: Record<string, boolean>; tasks: { running: number; queued: number; awaitingApproval: number; failedLast24h: number }; schedules: { _id: string; name: string; cadence: string; lastRunAt?: string; lastStatus?: string; enabled: boolean }[] };
type Run = { _id: string; agent: string; label?: string; task: string; status: string; result?: string; error?: string; scopesUsed?: string[]; durationMs?: number; attempt?: number; createdAt: string; opportunityId?: { title: string } | null };
type Task = { _id: string; agent: string; status: string; attempts: number; maxAttempts: number; error?: string; trigger: string; payload?: { task: string }; createdAt: string; finishedAt?: string };
type AgentDef = { agent: string; label: string; task: string; description: string; scopes: string[]; optionalScopes: string[]; background: boolean; maxAttempts: number; failureHandling?: string };

export default function ActivityPage() {
  const [tab, setTab] = useState<"runs" | "tasks" | "agents" | "schedules">("runs");
  const [live, setLive] = useState<ActivityEvent[]>([]);
  const { data: status } = useApi<Status>("/automation/status", { refetchInterval: 10_000 });
  const connected = useActivityStream((e) => {
    if (e.type === "agent_run" || e.type === "cv_job") setLive((l) => [e, ...l].slice(0, 30));
  });
  const [runSummary, setRunSummary] = useState<string | null>(null);
  const pause = useAction(() => api.post("/automation/pause"), { success: "AI automation paused" });
  const resume = useAction(() => api.post("/automation/resume"), { success: "AI automation resumed" });
  const runAll = useAction(() => api.post<{ summary?: string }>("/automation/run-all"), {
    onSuccess: (r) => setRunSummary(r.summary ?? "Full automation pipeline queued"),
    success: "Full automation pipeline queued",
  });

  return (
    <div>
      <PageHeader
        title="AI Activity Centre"
        description="Continuous 6-hour autopilot plus on-demand full pipeline. Everything ScholarPilot's agents do on your behalf, with full pause control."
        actions={
          <div className="flex items-center gap-2">
            <Button loading={runAll.isPending} onClick={() => runAll.mutate()}><Zap className="h-4 w-4" /> Run full automation</Button>
            {status?.paused ? <Button variant="outline" loading={resume.isPending} onClick={() => resume.mutate()}><Play className="h-4 w-4" /> Resume automation</Button> : <Button variant="outline" loading={pause.isPending} onClick={() => pause.mutate()}><Pause className="h-4 w-4" /> Pause automation</Button>}
          </div>
        }
      />
      {runSummary && <Alert tone="success" className="mb-6" onClose={() => setRunSummary(null)}>{runSummary}</Alert>}
      {status?.paused && <Alert tone="warning" className="mb-6" title="Automation is paused">Scheduled discovery, eligibility checks and monitoring are on hold for your account. Actions you start yourself still run.</Alert>}
      <div className="mb-6 grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Stat label="Running" value={status?.tasks.running ?? "—"} />
        <Stat label="Queued" value={status?.tasks.queued ?? "—"} />
        <Stat label="Awaiting your approval" value={status?.tasks.awaitingApproval ?? "—"} />
        <Stat label="Failed (24h)" value={status?.tasks.failedLast24h ?? "—"} />
      </div>
      <div className="grid gap-6 lg:grid-cols-[1fr_320px]">
        <div>
          <Tabs value={tab} onChange={setTab} tabs={[{ value: "runs", label: "Agent runs" }, { value: "tasks", label: "Tasks" }, { value: "agents", label: "Agents" }, { value: "schedules", label: "Schedules" }]} />
          <div className="mt-4">
            {tab === "runs" && <Runs />}
            {tab === "tasks" && <Tasks />}
            {tab === "agents" && <Agents />}
            {tab === "schedules" && <Schedules status={status} />}
          </div>
        </div>
        <Card className="h-fit lg:sticky lg:top-20">
          <CardHeader title="Live" action={<span className="flex items-center gap-1.5 text-xs text-muted"><span className={`h-2 w-2 rounded-full ${connected ? "bg-success" : "bg-slate-300"}`} />{connected ? "Connected" : "Connecting"}</span>} />
          {!live.length ? <p className="px-5 py-6 text-center text-sm text-muted">Agent activity will appear here as it happens.</p> : (
            <ul className="max-h-[560px] divide-y divide-line overflow-y-auto">
              {live.map((e, i) => (
                <li key={i} className="px-4 py-2.5 text-sm">
                  {e.type === "agent_run" ? (
                    <>
                      <div className="flex items-center justify-between gap-2"><span className="truncate font-medium text-ink">{e.data.label ?? humanize(e.data.agent)}</span><RunStatusBadge status={e.data.status} /></div>
                      <p className="mt-0.5 line-clamp-2 text-xs text-muted">{e.data.error ?? e.data.result ?? humanize(e.data.task)}</p>
                    </>
                  ) : (
                    <div className="flex items-center justify-between gap-2"><span className="text-ink">CV processing: {humanize(e.data.step ?? e.data.status)}</span><Badge>{humanize(e.data.status)}</Badge></div>
                  )}
                  <p className="mt-0.5 text-[11px] text-subtle">{timeAgo(new Date(e.at))}</p>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
    </div>
  );
}

function Runs() {
  const [status, setStatus] = useState("");
  const [agent, setAgent] = useState("");
  const [page, setPage] = useState(1);
  const { data: agents } = useApi<AgentDef[]>("/agents", { staleTime: Infinity });
  const { data, isPending, error } = useApi<{ items: Run[]; total: number }>(`/agents/activity${qs({ status, agent, page, pageSize: 30 })}`);
  const agentNames = [...new Map((agents ?? []).map((a) => [a.agent, a.label])).entries()];
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2">
        <Select className="w-56" value={agent} onChange={(e) => { setAgent(e.target.value); setPage(1); }}>
          <option value="">All agents</option>
          {agentNames.map(([k, l]) => <option key={k} value={k}>{l ?? humanize(k)}</option>)}
        </Select>
        <Select className="w-44" value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }}>
          <option value="">Any status</option>
          {["running", "succeeded", "failed", "retrying", "awaiting_approval", "skipped"].map((s) => <option key={s} value={s}>{humanize(s)}</option>)}
        </Select>
      </div>
      <QueryState isPending={isPending} error={error}>
        <Card>
          {!data?.items.length ? <EmptyState title="No agent runs yet" /> : (
            <ul className="divide-y divide-line">
              {data.items.map((r) => (
                <li key={r._id} className="px-5 py-3 text-sm">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-ink">{r.label ?? humanize(r.agent)} <span className="font-normal text-muted">· {humanize(r.task)}</span></span>
                    <div className="flex items-center gap-2"><RunStatusBadge status={r.status} /><span className="text-xs text-subtle">{formatDateTime(r.createdAt)}</span></div>
                  </div>
                  {(r.result || r.error) && <p className={`mt-1 text-xs ${r.error ? "text-danger" : "text-muted"}`}>{r.error ?? r.result}</p>}
                  <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-subtle">
                    {r.opportunityId?.title && <span>Opportunity: {r.opportunityId.title}</span>}
                    {r.scopesUsed?.length ? <span>Data used: {r.scopesUsed.map(humanize).join(", ")}</span> : <span>No personal data used</span>}
                    {r.durationMs != null && <span>{(r.durationMs / 1000).toFixed(1)}s</span>}
                    {r.attempt && r.attempt > 1 && <span>Attempt {r.attempt}</span>}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Pager page={page} total={data?.total ?? 0} pageSize={30} onPage={setPage} />
      </QueryState>
    </div>
  );
}

function Tasks() {
  const [page, setPage] = useState(1);
  const { data, isPending, error } = useApi<{ items: Task[]; total: number }>(`/agents/tasks${qs({ page, pageSize: 30 })}`);
  const retry = useAction((id: string) => api.post<{ retried?: boolean; reason?: string }>(`/agents/tasks/${id}/retry`), { success: (r) => (r.retried === false ? r.reason ?? "Not retried" : "Task re-queued") });
  return (
    <QueryState isPending={isPending} error={error}>
      <Card>
        {!data?.items.length ? <EmptyState title="No tasks yet" /> : (
          <Table head={["Task", "Status", "Attempts", "Trigger", "Created", ""]}>
            {data.items.map((t) => (
              <tr key={t._id} className="align-top">
                <td className="px-4 py-2.5"><p className="font-medium text-ink">{humanize(t.agent)}</p><p className="text-xs text-muted">{humanize(t.payload?.task)}</p>{t.error && <p className="mt-0.5 max-w-md text-xs text-danger">{t.error}</p>}</td>
                <td className="px-4 py-2.5"><RunStatusBadge status={t.status} /></td>
                <td className="px-4 py-2.5 text-xs">{t.attempts}/{t.maxAttempts}</td>
                <td className="px-4 py-2.5 text-xs">{humanize(t.trigger)}</td>
                <td className="px-4 py-2.5 text-xs text-muted">{formatDateTime(t.createdAt)}</td>
                <td className="px-4 py-2.5">{t.status === "failed" && !t.agent.startsWith("application_submission") && <Button size="sm" variant="ghost" loading={retry.isPending} onClick={() => retry.mutate(t._id)}><RotateCcw className="h-4 w-4" /> Retry</Button>}</td>
              </tr>
            ))}
          </Table>
        )}
      </Card>
      <div className="mt-3"><Pager page={page} total={data?.total ?? 0} pageSize={30} onPage={setPage} /></div>
    </QueryState>
  );
}

function Agents() {
  const { data, isPending, error } = useApi<AgentDef[]>("/agents", { staleTime: Infinity });
  return (
    <QueryState isPending={isPending} error={error}>
      <div className="grid gap-3 md:grid-cols-2">
        {data?.map((a) => (
          <Card key={`${a.agent}:${a.task}`}>
            <CardBody className="space-y-2 text-sm">
              <div className="flex items-start justify-between gap-2"><p className="font-medium text-navy-900">{a.label} <span className="font-normal text-muted">· {humanize(a.task)}</span></p>{a.background && <Badge tone="brand">Background</Badge>}</div>
              <p className="text-muted">{a.description}</p>
              <div className="flex flex-wrap gap-1">
                {a.scopes.map((s) => <Badge key={s}>{humanize(s)}</Badge>)}
                {a.optionalScopes.map((s) => <Badge key={s} tone="neutral">{humanize(s)} (optional)</Badge>)}
                {!a.scopes.length && !a.optionalScopes.length && <span className="text-xs text-subtle">Uses no personal data</span>}
              </div>
              {a.failureHandling && <p className="text-xs text-subtle">On failure: {a.failureHandling}</p>}
            </CardBody>
          </Card>
        ))}
      </div>
    </QueryState>
  );
}

function Schedules({ status }: { status?: Status }) {
  const { data: me } = useMe();
  const isAdmin = me?.roles.includes("admin");
  const run = useAction((name: string) => api.post<{ summary?: string }>(`/admin/schedules/${name}/run`), { success: (r) => r.summary ?? "Job started" });
  const toggle = useAction(({ name, on }: { name: string; on: boolean }) => api.post(`/admin/schedules/${name}/${on ? "enable" : "disable"}`), { success: "Schedule updated" });
  const order = ["daily", "weekly", "monthly"];
  const jobs = [...(status?.schedules ?? [])].sort((a, b) => order.indexOf(a.cadence) - order.indexOf(b.cadence) || a.name.localeCompare(b.name));
  return (
    <Card>
      <CardHeader title="Scheduled jobs" description="Platform-wide jobs. Jobs that act on your profile respect your automation settings and pause state." />
      {!jobs.length ? <EmptyState title="No schedules registered" description="Schedules are registered when the worker starts." /> : (
        <Table head={["Job", "Cadence", "Last run", "Status", ...(isAdmin ? [""] : [])]}>
          {jobs.map((j) => (
            <tr key={j._id}>
              <td className="px-4 py-2.5 font-medium text-ink">{humanize(j.name.replace(/\./g, " "))}</td>
              <td className="px-4 py-2.5"><Badge>{j.cadence}</Badge></td>
              <td className="px-4 py-2.5 text-xs text-muted">{j.lastRunAt ? formatDateTime(j.lastRunAt) : "Never"}</td>
              <td className="px-4 py-2.5">{!j.enabled ? <Badge>Disabled</Badge> : j.lastStatus ? <RunStatusBadge status={j.lastStatus} /> : <span className="text-xs text-subtle">—</span>}</td>
              {isAdmin && (
                <td className="px-4 py-2.5 text-right">
                  <Button size="sm" variant="ghost" loading={run.isPending} onClick={() => run.mutate(j.name)}>Run now</Button>
                  <Button size="sm" variant="ghost" onClick={() => toggle.mutate({ name: j.name, on: !j.enabled })}>{j.enabled ? "Disable" : "Enable"}</Button>
                </td>
              )}
            </tr>
          ))}
        </Table>
      )}
    </Card>
  );
}
