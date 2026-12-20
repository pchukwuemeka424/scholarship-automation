"use client";

import { BadgeCheck, Download, ExternalLink, FlaskConical, GraduationCap, Mail, RefreshCw, Star, X } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Alert, Badge, Button, Card, CardBody, CardHeader, EmptyState, Field, Input, PageHeader, Pager, QueryState, Tabs } from "@/components/ui";
import { api, qs } from "@/lib/api";
import { useAction, useApi } from "@/lib/hooks";
import { humanize } from "@/lib/utils";

type Kind = "supervisor" | "research_group" | "funded_project" | "position";
type RMatch = { _id: string; kind: Kind; source: string; name: string; institution?: string; country?: string; url?: string; topics?: string[]; score: number; rationale?: string; metrics?: Record<string, unknown>; status: string };
type ProfileImportResult = {
  summary?: string;
  provider?: "google_scholar" | "researchgate";
  usedFallback?: boolean;
  authorName?: string;
  metrics?: { totalCitations?: number; hIndex?: number; i10Index?: number };
  imported?: number;
  updated?: number;
  skipped?: number;
};

function isScholarOrResearchGateUrl(raw: string): boolean {
  try {
    const u = new URL(raw.trim());
    if (!["http:", "https:"].includes(u.protocol)) return false;
    const h = u.hostname.toLowerCase();
    if (/^scholar\.google\.[a-z.]+$/.test(h)) return Boolean(u.searchParams.get("user")?.trim());
    if (h === "researchgate.net" || h === "www.researchgate.net") return /^\/profile\/[^/?#]+/i.test(u.pathname);
    return false;
  } catch {
    return false;
  }
}

const KIND_LABELS: Record<Kind, string> = { supervisor: "Supervisors", research_group: "Research groups", funded_project: "Funded projects", position: "Positions" };
const SOURCE_LABELS: Record<string, string> = { openalex: "OpenAlex", gtr: "UKRI Gateway to Research", euraxess: "EURAXESS", orcid: "ORCID" };

export default function ResearchPage() {
  const [kind, setKind] = useState<Kind>("supervisor");
  const [saved, setSaved] = useState(false);
  const [page, setPage] = useState(1);
  const [orcid, setOrcid] = useState("");
  const [profileUrl, setProfileUrl] = useState("");
  const [importResult, setImportResult] = useState<ProfileImportResult | null>(null);
  const [lastSummary, setLastSummary] = useState<string | null>(null);
  const { data, isPending, error } = useApi<{ items: RMatch[]; total: number; counts: Record<string, number> }>(`/research/matches${qs({ kind, status: saved ? "saved" : undefined, page, pageSize: 20 })}`);

  const refresh = useAction(() => api.post<{ summary?: string }>("/research/refresh"), { onSuccess: (r) => setLastSummary(r.summary ?? "Research matches refreshed") });
  const importProfile = useAction(() => api.post<ProfileImportResult>("/research/profile/import", { url: profileUrl.trim() }), {
    onSuccess: (r) => {
      setImportResult(r);
      setLastSummary(`${r.summary ?? "Imported"} Added to your Profile.`);
    },
  });
  const importOrcid = useAction(() => api.post<{ summary?: string }>("/research/orcid/import", { orcidId: orcid.trim() }), { onSuccess: (r) => setLastSummary(`${r.summary ?? "Imported"}. Review them on your Profile page.`) });
  const verify = useAction(() => api.post<{ summary?: string }>("/research/publications/verify"), { onSuccess: (r) => setLastSummary(r.summary ?? "Publications checked") });

  return (
    <div>
      <PageHeader
        title="Research & Supervisors"
        description="Potential supervisors, active research groups and funded projects that match your confirmed research interests, from open scholarly data."
        actions={<Button loading={refresh.isPending} onClick={() => refresh.mutate()}><RefreshCw className="h-4 w-4" /> Refresh matches</Button>}
      />
      {lastSummary && <Alert tone="success" className="mb-6" onClose={() => setLastSummary(null)}>{lastSummary}</Alert>}
      <div className="grid gap-6 lg:grid-cols-[1fr_300px]">
        <div className="space-y-4">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <Tabs value={kind} onChange={(k) => { setKind(k); setPage(1); }} tabs={(Object.keys(KIND_LABELS) as Kind[]).map((k) => ({ value: k, label: KIND_LABELS[k], count: data?.counts?.[k] ?? 0 }))} />
            <label className="flex items-center gap-2 text-sm text-muted"><input type="checkbox" className="accent-brand-600" checked={saved} onChange={(e) => { setSaved(e.target.checked); setPage(1); }} /> Saved only</label>
          </div>
          <QueryState isPending={isPending} error={error}>
            <Card>
              {!data?.items.length ? (
                <EmptyState icon={FlaskConical} title={`No ${KIND_LABELS[kind].toLowerCase()} yet`} description="Add research interests to your profile, then refresh matches." />
              ) : (
                <ul className="divide-y divide-line">{data.items.map((m) => <MatchRow key={m._id} m={m} />)}</ul>
              )}
            </Card>
            <Pager page={page} total={data?.total ?? 0} pageSize={20} onPage={setPage} />
          </QueryState>
        </div>
        <aside className="space-y-6">
          <Card>
            <CardHeader title="Google Scholar & ResearchGate" description="Paste your profile link to import papers, venues, years and citation metrics directly into your profile." />
            <CardBody className="space-y-3">
              <Field label="Profile URL" hint="scholar.google.com/citations?user=... or researchgate.net/profile/...">
                <Input placeholder="https://scholar.google.com/citations?user=..." value={profileUrl} onChange={(e) => setProfileUrl(e.target.value)} />
              </Field>
              <Button className="w-full" variant="outline" disabled={!isScholarOrResearchGateUrl(profileUrl)} loading={importProfile.isPending} onClick={() => importProfile.mutate()}>
                <GraduationCap className="h-4 w-4" /> Import papers &amp; citations
              </Button>
              {importResult && (
                <div className="rounded-md border border-line bg-surface p-3 text-xs space-y-1.5">
                  {importResult.authorName && <p className="font-medium text-navy-900">{importResult.authorName}</p>}
                  <div className="flex flex-wrap gap-2 text-muted">
                    {typeof importResult.metrics?.totalCitations === "number" && <span>Citations: <strong className="text-ink">{importResult.metrics.totalCitations.toLocaleString()}</strong></span>}
                    {typeof importResult.metrics?.hIndex === "number" && <span>h-index: <strong className="text-ink">{importResult.metrics.hIndex}</strong></span>}
                    {typeof importResult.metrics?.i10Index === "number" && <span>i10-index: <strong className="text-ink">{importResult.metrics.i10Index}</strong></span>}
                  </div>
                  <p className="text-muted">
                    {importResult.imported ?? 0} new · {importResult.updated ?? 0} citations updated · {importResult.skipped ?? 0} unchanged
                  </p>
                  <Link href="/profile" className="inline-block font-medium text-brand-600 hover:underline">View publications in Profile &rarr;</Link>
                </div>
              )}
            </CardBody>
          </Card>
          <Card>
            <CardHeader title="Import from ORCID" description="Publications are added for your review — nothing is confirmed automatically." />
            <CardBody className="space-y-3">
              <Field label="ORCID iD"><Input placeholder="0000-0000-0000-0000" value={orcid} onChange={(e) => setOrcid(e.target.value)} /></Field>
              <Button className="w-full" variant="outline" disabled={!/^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/.test(orcid.trim())} loading={importOrcid.isPending} onClick={() => importOrcid.mutate()}><Download className="h-4 w-4" /> Import works</Button>
            </CardBody>
          </Card>
          <Card>
            <CardHeader title="Verify publications" description="Checks each DOI in your profile against Crossref and records citation counts." />
            <CardBody><Button className="w-full" variant="outline" loading={verify.isPending} onClick={() => verify.mutate()}><BadgeCheck className="h-4 w-4" /> Verify DOIs</Button></CardBody>
          </Card>
        </aside>
      </div>
    </div>
  );
}

function MatchRow({ m }: { m: RMatch }) {
  const router = useRouter();
  const update = useAction((status: string) => api.patch(`/research/matches/${m._id}`, { status }));
  const draft = useAction(() => api.post("/communications/draft", { kind: "supervisor_enquiry", researchMatchId: m._id }), { success: "Draft created — review it in Communications", onSuccess: () => router.push("/communications") });
  const metrics = Object.entries(m.metrics ?? {}).filter(([, v]) => v !== undefined && v !== null && v !== "");
  return (
    <li className="px-5 py-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <p className="text-sm font-medium text-navy-900">{m.name}</p>
            {m.status === "saved" && <Badge tone="brand">Saved</Badge>}
            {m.status === "contacted" && <Badge tone="success">Contacted</Badge>}
          </div>
          <p className="mt-0.5 text-xs text-muted">{[m.institution, m.country, SOURCE_LABELS[m.source] ?? m.source].filter(Boolean).join(" · ")}</p>
          {m.rationale && <p className="mt-1.5 text-sm text-ink">{m.rationale}</p>}
          <div className="mt-2 flex flex-wrap gap-1.5">
            {m.topics?.slice(0, 5).map((t) => <Badge key={t}>{t}</Badge>)}
            {metrics.map(([k, v]) => <span key={k} className="text-xs text-subtle">{humanize(k.replace(/([A-Z])/g, "_$1").toLowerCase())}: {typeof v === "number" ? v.toLocaleString() : String(v).slice(0, 40)}</span>)}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <span className="mr-2 text-xs text-muted">{m.score}% fit</span>
          {m.url && <a href={m.url} target="_blank" rel="noopener noreferrer" className="rounded p-1.5 text-subtle hover:bg-surface hover:text-ink" title="Open source profile"><ExternalLink className="h-4 w-4" /></a>}
          {m.kind === "supervisor" && <Button size="sm" variant="ghost" loading={draft.isPending} onClick={() => draft.mutate()} title="Draft enquiry email"><Mail className="h-4 w-4" /></Button>}
          {m.status !== "saved" && <Button size="sm" variant="ghost" onClick={() => update.mutate("saved")} title="Save"><Star className="h-4 w-4" /></Button>}
          <Button size="sm" variant="ghost" onClick={() => update.mutate("dismissed")} title="Dismiss"><X className="h-4 w-4" /></Button>
        </div>
      </div>
    </li>
  );
}
