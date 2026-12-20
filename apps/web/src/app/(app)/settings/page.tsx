"use client";

import { Download, KeyRound, ShieldAlert, ShieldCheck } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { PermissionsEditor } from "@/components/onboarding-steps";
import { Alert, Badge, Button, Card, CardBody, CardHeader, Dialog, EmptyState, Field, Input, PageHeader, Pager, QueryState, Select, Switch, Tabs } from "@/components/ui";
import { api } from "@/lib/api";
import { useAction, useApi, useMe } from "@/lib/hooks";
import { toast } from "@/lib/toast";
import { formatDateTime, humanize } from "@/lib/utils";

type Prefs = { email: boolean; inApp: boolean; newMatches: boolean; deadlines: boolean; deadlineLeadDays: number[]; applicationUpdates: boolean; minRelevance: number; digest: "immediate" | "daily" | "weekly" };

export default function SettingsPage() {
  const [tab, setTab] = useState<"privacy" | "security" | "notifications" | "data">("privacy");
  return (
    <div>
      <PageHeader title="Privacy & Settings" description="Control what the AI can use, how you're notified, how your account is secured, and your data." />
      <Tabs value={tab} onChange={setTab} tabs={[{ value: "privacy", label: "AI permissions" }, { value: "security", label: "Security" }, { value: "notifications", label: "Notifications" }, { value: "data", label: "Your data" }]} />
      <div className="mt-6">
        {tab === "privacy" && <Privacy />}
        {tab === "security" && <Security />}
        {tab === "notifications" && <Notifications />}
        {tab === "data" && <DataTab />}
      </div>
    </div>
  );
}

function Privacy() {
  const revoke = useAction(() => api.post("/privacy/revoke"), { success: "All AI permissions revoked" });
  return (
    <div className="space-y-6">
      <Card>
        <CardBody><PermissionsEditor /></CardBody>
      </Card>
      <Card>
        <CardHeader title="Revoke all AI access" description="Immediately stops every agent from using any of your information. Your data is kept; you can grant permissions again later." action={<Button variant="danger" loading={revoke.isPending} onClick={() => confirm("Revoke every AI permission now?") && revoke.mutate()}><ShieldAlert className="h-4 w-4" /> Revoke all</Button>} />
      </Card>
      <Consents />
    </div>
  );
}

function Consents() {
  const { data } = useApi<{ _id: string; type: string; granted: boolean; statement?: string; createdAt: string }[]>("/privacy/consents");
  return (
    <Card>
      <CardHeader title="Consent records" description="A permanent record of each permission and approval you have given or withdrawn" />
      {!data?.length ? <EmptyState title="No consents recorded" /> : (
        <ul className="divide-y divide-line text-sm">
          {data.map((c) => (
            <li key={c._id} className="flex items-start justify-between gap-4 px-5 py-2.5">
              <div><p className="text-ink">{humanize(c.type)}</p>{c.statement && <p className="mt-0.5 line-clamp-2 text-xs text-muted">{c.statement}</p>}</div>
              <div className="shrink-0 text-right"><Badge tone={c.granted ? "success" : "neutral"}>{c.granted ? "Granted" : "Withdrawn"}</Badge><p className="mt-1 text-xs text-subtle">{formatDateTime(c.createdAt)}</p></div>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function Security() {
  const { data: me } = useMe();
  const [cur, setCur] = useState("");
  const [next, setNext] = useState("");
  const change = useAction(() => api.post("/auth/password", { currentPassword: cur, newPassword: next }), { success: "Password changed. Other sessions were signed out.", onSuccess: () => { setCur(""); setNext(""); } });
  const { data: sessions } = useApi<{ id: string; ip?: string; userAgent?: string; createdAt: string; expiresAt: string; current: boolean }[]>("/auth/sessions");
  const revoke = useAction((id: string) => api.post(`/auth/sessions/${id}/revoke`), { success: "Session signed out" });

  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <MfaCard enabled={Boolean(me?.mfaEnabled)} />
      <Card>
        <CardHeader title="Change password" />
        <CardBody className="space-y-4">
          <Field label="Current password"><Input type="password" autoComplete="current-password" value={cur} onChange={(e) => setCur(e.target.value)} /></Field>
          <Field label="New password" hint="At least 6 characters with upper and lower case letters and a number"><Input type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} /></Field>
          <Button disabled={!cur || next.length < 12} loading={change.isPending} onClick={() => change.mutate()}><KeyRound className="h-4 w-4" /> Change password</Button>
        </CardBody>
      </Card>
      <Card className="lg:col-span-2">
        <CardHeader title="Active sessions" />
        <ul className="divide-y divide-line text-sm">
          {sessions?.map((s) => (
            <li key={s.id} className="flex items-center justify-between gap-4 px-5 py-3">
              <div className="min-w-0"><p className="truncate text-ink">{s.userAgent ?? "Unknown device"}</p><p className="text-xs text-muted">{s.ip} · signed in {formatDateTime(s.createdAt)} · expires {formatDateTime(s.expiresAt)}</p></div>
              {s.current ? <Badge tone="brand">This device</Badge> : <Button size="sm" variant="outline" onClick={() => revoke.mutate(s.id)}>Sign out</Button>}
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}

function MfaCard({ enabled }: { enabled: boolean }) {
  const [setup, setSetup] = useState<{ secret: string; otpauthUrl: string } | null>(null);
  const [code, setCode] = useState("");
  const [disabling, setDisabling] = useState(false);
  const start = useAction(() => api.post<{ secret: string; otpauthUrl: string }>("/auth/mfa/setup"), { onSuccess: (r) => setSetup(r) });
  const enable = useAction(() => api.post("/auth/mfa/enable", { code }), { success: "Two-step verification enabled", onSuccess: () => { setSetup(null); setCode(""); } });
  const disable = useAction(() => api.post("/auth/mfa/disable", { code }), { success: "Two-step verification disabled", onSuccess: () => { setDisabling(false); setCode(""); } });
  return (
    <Card>
      <CardHeader title="Two-step verification" description="Require a code from an authenticator app when you sign in." action={enabled ? <Badge tone="success"><ShieldCheck className="h-3 w-3" /> Enabled</Badge> : <Badge>Off</Badge>} />
      <CardBody className="space-y-4">
        {!enabled && !setup && <Button loading={start.isPending} onClick={() => start.mutate()}>Set up two-step verification</Button>}
        {setup && (
          <>
            <ol className="list-decimal space-y-1 pl-5 text-sm text-muted">
              <li>Open your authenticator app and add an account using this setup key (or open the link on a phone).</li>
              <li>Enter the 6-digit code it shows.</li>
            </ol>
            <div className="rounded-md border border-line bg-surface p-3">
              <p className="text-xs text-subtle">Setup key</p>
              <p className="break-all font-mono text-sm tracking-wider">{setup.secret.replace(/(.{4})/g, "$1 ").trim()}</p>
              <a href={setup.otpauthUrl} className="mt-2 inline-block text-xs text-brand-600 hover:underline">Open in authenticator app</a>
            </div>
            <div className="flex gap-2">
              <Input inputMode="numeric" maxLength={6} placeholder="123456" value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} className="w-32 tracking-widest" />
              <Button disabled={code.length !== 6} loading={enable.isPending} onClick={() => enable.mutate()}>Verify and enable</Button>
            </div>
          </>
        )}
        {enabled && !disabling && <Button variant="outline" onClick={() => setDisabling(true)}>Disable</Button>}
        {enabled && disabling && (
          <div className="flex gap-2">
            <Input inputMode="numeric" maxLength={6} placeholder="Current code" value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} className="w-36 tracking-widest" />
            <Button variant="danger" disabled={code.length !== 6} loading={disable.isPending} onClick={() => disable.mutate()}>Disable</Button>
            <Button variant="ghost" onClick={() => setDisabling(false)}>Cancel</Button>
          </div>
        )}
      </CardBody>
    </Card>
  );
}

function Notifications() {
  const { data: me } = useMe();
  const prefs = me?.notificationPrefs as Prefs | undefined;
  const save = useAction((body: Partial<Prefs>) => api.patch("/notifications/preferences", body), { success: "Preferences saved" });
  const [lead, setLead] = useState<string | null>(null);
  if (!prefs) return null;
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <Card>
        <CardHeader title="Channels" />
        <CardBody className="divide-y divide-line">
          <Switch label="In-app notifications" checked={prefs.inApp} onChange={(v) => save.mutate({ inApp: v })} />
          <Switch label="Email notifications" description="Requires the server's mail settings to be configured" checked={prefs.email} onChange={(v) => save.mutate({ email: v })} />
          <div className="flex items-center justify-between py-3">
            <span className="text-sm font-medium">Email frequency</span>
            <Select className="w-40" value={prefs.digest} onChange={(e) => save.mutate({ digest: e.target.value as Prefs["digest"] })}>
              <option value="immediate">Immediately</option><option value="daily">Daily digest</option><option value="weekly">Weekly digest</option>
            </Select>
          </div>
        </CardBody>
      </Card>
      <Card>
        <CardHeader title="What to notify me about" />
        <CardBody className="divide-y divide-line">
          <Switch label="New matching opportunities" checked={prefs.newMatches} onChange={(v) => save.mutate({ newMatches: v })} />
          <div className="flex items-center justify-between gap-4 py-3">
            <span><span className="block text-sm font-medium">Minimum relevance for match alerts</span><span className="text-sm text-muted">{prefs.minRelevance}%</span></span>
            <input type="range" min={0} max={100} step={5} defaultValue={prefs.minRelevance} onMouseUp={(e) => save.mutate({ minRelevance: Number((e.target as HTMLInputElement).value) })} onKeyUp={(e) => save.mutate({ minRelevance: Number((e.target as HTMLInputElement).value) })} className="w-40 accent-brand-600" aria-label="Minimum relevance" />
          </div>
          <Switch label="Deadline reminders" checked={prefs.deadlines} onChange={(v) => save.mutate({ deadlines: v })} />
          <div className="flex items-center justify-between gap-3 py-3">
            <span className="text-sm font-medium">Remind me (days before)</span>
            <div className="flex gap-2">
              <Input className="w-40" value={lead ?? prefs.deadlineLeadDays.join(", ")} onChange={(e) => setLead(e.target.value)} />
              <Button size="sm" variant="outline" disabled={lead === null} onClick={() => {
                const days = (lead ?? "").split(/[,\s]+/).map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= 120).slice(0, 6);
                if (!days.length) return toast.error("Enter between 1 and 6 numbers from 1 to 120");
                save.mutate({ deadlineLeadDays: days }, { onSuccess: () => setLead(null) });
              }}>Save</Button>
            </div>
          </div>
          <Switch label="Application status updates" checked={prefs.applicationUpdates} onChange={(v) => save.mutate({ applicationUpdates: v })} />
        </CardBody>
      </Card>
    </div>
  );
}

function DataTab() {
  const router = useRouter();
  const [page, setPage] = useState(1);
  const { data, isPending, error } = useApi<{ items: { _id: string; actor: string; action: string; resource?: string; outcome: string; createdAt: string; ip?: string }[]; total: number }>(`/privacy/audit?page=${page}&pageSize=25`);
  const exportData = useAction(() => api.get<unknown>("/privacy/export"), {
    success: "Export downloaded",
    onSuccess: (d) => {
      const url = URL.createObjectURL(new Blob([JSON.stringify(d, null, 2)], { type: "application/json" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = `scholarpilot-export-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
    },
  });
  const [deleting, setDeleting] = useState(false);
  const [confirmText, setConfirmText] = useState("");
  const del = useAction(() => api.del("/privacy/account", { confirm: confirmText }), { success: "Your account and data have been deleted", onSuccess: () => router.replace("/register") });

  return (
    <div className="space-y-6">
      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader title="Export your data" description="Download everything ScholarPilot holds about you as JSON (profile, applications, documents, communications, consents and audit trail)." />
          <CardBody><Button variant="outline" loading={exportData.isPending} onClick={() => exportData.mutate()}><Download className="h-4 w-4" /> Download export</Button></CardBody>
        </Card>
        <Card>
          <CardHeader title="Delete your account" description="Permanently deletes your account, CV files, profile, applications and communications. This cannot be undone." />
          <CardBody><Button variant="danger" onClick={() => setDeleting(true)}>Delete account</Button></CardBody>
        </Card>
      </div>
      <Card>
        <CardHeader title="Audit trail" description="Every access to and change of your data, by you or an agent" />
        <QueryState isPending={isPending} error={error}>
          <ul className="divide-y divide-line text-sm">
            {data?.items.map((l) => (
              <li key={l._id} className="flex items-center justify-between gap-4 px-5 py-2">
                <div className="min-w-0"><p className="truncate text-ink">{humanize(l.action.replace(/\./g, " "))}{l.resource ? <span className="text-muted"> · {humanize(l.resource)}</span> : null}</p><p className="text-xs text-subtle">{l.actor === "user" ? "You" : humanize(l.actor.replace("agent:", ""))}{l.ip ? ` · ${l.ip}` : ""}</p></div>
                <div className="shrink-0 text-right">{l.outcome !== "success" && <Badge tone="danger">{l.outcome}</Badge>}<p className="text-xs text-subtle">{formatDateTime(l.createdAt)}</p></div>
              </li>
            ))}
          </ul>
          <div className="px-5 py-3"><Pager page={page} total={data?.total ?? 0} pageSize={25} onPage={setPage} /></div>
        </QueryState>
      </Card>
      <Dialog open={deleting} onClose={() => setDeleting(false)} title="Delete your account" footer={<><Button variant="outline" onClick={() => setDeleting(false)}>Cancel</Button><Button variant="danger" disabled={confirmText !== "DELETE MY ACCOUNT"} loading={del.isPending} onClick={() => del.mutate()}>Delete permanently</Button></>}>
        <Alert tone="danger" className="mb-4">This permanently deletes all your data. Consider exporting it first.</Alert>
        <Field label='Type "DELETE MY ACCOUNT" to confirm'><Input value={confirmText} onChange={(e) => setConfirmText(e.target.value)} /></Field>
      </Dialog>
    </div>
  );
}
