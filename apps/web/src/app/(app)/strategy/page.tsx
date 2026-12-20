"use client";

import { AlertTriangle, PiggyBank, RefreshCw } from "lucide-react";
import Link from "next/link";
import { AppStatusBadge, DeadlineText, OutcomeBadge } from "@/components/status";
import { Alert, Badge, Button, Card, CardBody, CardHeader, EmptyState, PageHeader, QueryState, Table } from "@/components/ui";
import { api } from "@/lib/api";
import { useAction, useApi } from "@/lib/hooks";
import { formatDateTime, humanize, money } from "@/lib/utils";

type PopOpp = { _id: string; title: string; organisationName?: string; deadline?: string; sourceUrl?: string };
type Strategy = {
  _id: string;
  targetCost?: { amount?: number; currency?: string; years: number };
  packages: { label: string; opportunityIds: PopOpp[]; coverage: { tuition: string; annualStipend?: number; total?: number; currency?: string }; remainingGap?: number | null; compatibility: string; notes: string[] }[];
  conflicts: { opportunityIds: string[]; reason: string }[];
  alternatives: { opportunityId: string; title: string; reason: string }[];
  assumptions: string[];
  createdAt: string;
} | null;
type Row = {
  opportunity: PopOpp & { fundingTypes?: string[]; tuitionCoverage?: string; amount?: { min?: number; max?: number; currency?: string; period?: string; text?: string }; livingStipend?: { min?: number; max?: number; currency?: string; period?: string; text?: string }; duration?: string; stacking?: { policy: string }; country?: string; status?: string };
  eligibilityOutcome?: string;
  relevance?: number;
  applicationStatus: string | null;
};

const COMPAT = { compatible: { tone: "success", label: "Compatible" }, verify_with_funders: { tone: "warning", label: "Verify with funders" }, conflicting: { tone: "danger", label: "Conflicting" } } as const;

export default function StrategyPage() {
  const { data: s, isPending, error } = useApi<Strategy>("/strategy");
  const { data: rows } = useApi<Row[]>("/strategy/comparison");
  const build = useAction(() => api.post("/strategy"), { success: "Funding strategy rebuilt" });

  return (
    <div>
      <PageHeader
        title="Funding Strategy"
        description="Combinations of your shortlisted and eligible opportunities, what they cover, and what gap remains. Figures come only from official listings."
        actions={<Button loading={build.isPending} onClick={() => build.mutate()}><RefreshCw className="h-4 w-4" /> {s ? "Rebuild strategy" : "Build strategy"}</Button>}
      />
      <QueryState isPending={isPending} error={error}>
        {!s ? (
          <Card><EmptyState icon={PiggyBank} title="No strategy yet" description="Shortlist a few opportunities (and add your estimated annual cost on your Profile), then build a strategy." /></Card>
        ) : (
          <div className="space-y-6">
            <Card>
              <CardBody className="flex flex-wrap items-center justify-between gap-4 text-sm">
                <div>
                  <p className="text-xs uppercase text-subtle">Target</p>
                  <p className="mt-0.5 font-medium text-navy-900">
                    {s.targetCost?.amount ? `${s.targetCost.currency} ${s.targetCost.amount.toLocaleString()} per year × ${s.targetCost.years} year${s.targetCost.years > 1 ? "s" : ""}` : <span className="text-warning">No cost estimate — <Link className="underline" href="/profile">add one on your Profile</Link> to calculate gaps</span>}
                  </p>
                </div>
                <p className="text-xs text-muted">Built {formatDateTime(s.createdAt)}</p>
              </CardBody>
            </Card>

            {s.packages.length === 0 ? (
              <Alert tone="info" title="No packages could be formed">Shortlist opportunities or start applications so ScholarPilot can combine them.</Alert>
            ) : (
              <div className="grid gap-4 lg:grid-cols-2">
                {s.packages.map((p, i) => {
                  const c = COMPAT[p.compatibility as keyof typeof COMPAT] ?? COMPAT.verify_with_funders;
                  return (
                    <Card key={i}>
                      <CardHeader title={p.label} action={<Badge tone={c.tone}>{c.label}</Badge>} />
                      <CardBody className="space-y-3 text-sm">
                        <div className="grid grid-cols-3 gap-3">
                          <div><p className="text-xs uppercase text-subtle">Tuition</p><p className="mt-0.5">{humanize(p.coverage.tuition)}</p></div>
                          <div><p className="text-xs uppercase text-subtle">Annual stipend</p><p className="mt-0.5">{p.coverage.annualStipend ? `${p.coverage.currency ?? ""} ${p.coverage.annualStipend.toLocaleString()}` : "—"}</p></div>
                          <div><p className="text-xs uppercase text-subtle">Remaining gap</p><p className={`mt-0.5 font-medium ${p.remainingGap ? "text-warning" : p.remainingGap === 0 ? "text-success" : ""}`}>{p.remainingGap == null ? "Unknown" : p.remainingGap === 0 ? "Fully covered" : `${p.coverage.currency ?? s.targetCost?.currency ?? ""} ${p.remainingGap.toLocaleString()}`}</p></div>
                        </div>
                        <ul className="space-y-1">
                          {p.opportunityIds.map((o) => (
                            <li key={o._id} className="flex items-center justify-between gap-2">
                              <Link href={`/opportunities/${o._id}`} className="truncate text-brand-700 hover:underline">{o.title}</Link>
                              <span className="shrink-0 text-xs"><DeadlineText date={o.deadline} /></span>
                            </li>
                          ))}
                        </ul>
                        {p.notes.length > 0 && <ul className="list-disc pl-5 text-xs text-muted">{p.notes.map((n, j) => <li key={j}>{n}</li>)}</ul>}
                      </CardBody>
                    </Card>
                  );
                })}
              </div>
            )}

            {s.conflicts.length > 0 && (
              <Card>
                <CardHeader title="Conflicts" description="Combinations that the funders' rules appear to prohibit" />
                <CardBody><ul className="space-y-2 text-sm">{s.conflicts.map((c, i) => <li key={i} className="flex gap-2"><AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-danger" />{c.reason}</li>)}</ul></CardBody>
              </Card>
            )}
            {s.alternatives.length > 0 && (
              <Card>
                <CardHeader title="Alternatives worth considering" />
                <ul className="divide-y divide-line">{s.alternatives.map((a) => <li key={a.opportunityId} className="px-5 py-3 text-sm"><Link href={`/opportunities/${a.opportunityId}`} className="font-medium text-brand-700 hover:underline">{a.title}</Link><p className="text-xs text-muted">{a.reason}</p></li>)}</ul>
              </Card>
            )}
            <Card>
              <CardHeader title="Assumptions" description="How these figures were calculated" />
              <CardBody><ul className="list-disc space-y-1 pl-5 text-sm text-muted">{s.assumptions.map((a, i) => <li key={i}>{a}</li>)}</ul></CardBody>
            </Card>
          </div>
        )}
      </QueryState>

      <Card className="mt-6">
        <CardHeader title="Side-by-side comparison" description="Shortlisted opportunities and active applications" />
        {!rows?.length ? (
          <EmptyState title="Nothing to compare yet" />
        ) : (
          <Table head={["Opportunity", "Eligibility", "Award", "Tuition", "Stipend", "Combining", "Deadline", "Application"]}>
            {rows.map((r) => (
              <tr key={r.opportunity._id} className="align-top">
                <td className="max-w-xs px-4 py-3"><Link href={`/opportunities/${r.opportunity._id}`} className="font-medium text-brand-700 hover:underline">{r.opportunity.title}</Link><p className="text-xs text-muted">{r.opportunity.organisationName}</p></td>
                <td className="px-4 py-3"><OutcomeBadge outcome={r.eligibilityOutcome} /></td>
                <td className="px-4 py-3 text-xs">{r.opportunity.amount?.text || money(r.opportunity.amount)}</td>
                <td className="px-4 py-3 text-xs">{humanize(r.opportunity.tuitionCoverage ?? "unknown")}</td>
                <td className="px-4 py-3 text-xs">{r.opportunity.livingStipend?.text || money(r.opportunity.livingStipend)}</td>
                <td className="px-4 py-3 text-xs">{humanize(r.opportunity.stacking?.policy ?? "unknown")}</td>
                <td className="px-4 py-3 text-xs"><DeadlineText date={r.opportunity.deadline} /></td>
                <td className="px-4 py-3">{r.applicationStatus ? <AppStatusBadge status={r.applicationStatus} /> : <span className="text-xs text-subtle">—</span>}</td>
              </tr>
            ))}
          </Table>
        )}
      </Card>
    </div>
  );
}
