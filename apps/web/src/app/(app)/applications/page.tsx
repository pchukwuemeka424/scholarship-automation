"use client";

import { ArrowRight, CheckCircle2, FileText, Sparkles, X } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { EligibilityMeter } from "@/components/eligibility-meter";
import { AppStatusBadge, DeadlineText, VerificationBadge } from "@/components/status";
import { Badge, ButtonLink, Card, EmptyState, PageHeader, Pager, Progress, QueryState, Table } from "@/components/ui";
import { qs } from "@/lib/api";
import { useApi } from "@/lib/hooks";
import { humanize, timeAgo } from "@/lib/utils";

type CriterionItem = { rule?: string; requirement?: string; detail?: string };
type CvGapItem = { area: string; action: string };

type App = {
  _id: string;
  status: string;
  priority: string;
  deadline?: string;
  updatedAt: string;
  readiness?: { score?: number; blockers?: string[]; warnings?: string[] };
  eligibility?: {
    score?: number | null;
    outcome?: string | null;
    reason?: string | null;
    notMet?: CriterionItem[];
    missing?: CriterionItem[];
    uncertain?: CriterionItem[];
    cvGaps?: CvGapItem[];
  } | null;
  opportunityId: { _id: string; title: string; organisationName?: string; country?: string; status?: string; verificationStatus?: string } | null;
};

const GROUPS: { key: string; label: string; statuses?: string[] }[] = [
  { key: "active", label: "In progress", statuses: ["discovered", "eligibility_assessed", "shortlisted", "preparation_in_progress", "awaiting_approval", "ready_for_submission"] },
  { key: "submitted", label: "Submitted", statuses: ["submitted", "under_review", "additional_information_requested", "interview_invited", "waitlisted"] },
  { key: "decided", label: "Decided", statuses: ["offered", "rejected", "withdrawn", "closed"] },
  { key: "all", label: "All" },
];

export default function ApplicationsPage() {
  const [group, setGroup] = useState("active");
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<App | null>(null);
  const { data, isPending, error } = useApi<{ items: App[]; total: number; byStatus: Record<string, number> }>(`/applications${qs({ page: 1, pageSize: 100 })}`);
  const g = GROUPS.find((x) => x.key === group)!;
  const filtered = (data?.items ?? []).filter((a) => !g.statuses || g.statuses.includes(a.status));
  const pageItems = filtered.slice((page - 1) * 25, page * 25);
  const count = (statuses?: string[]) => Object.entries(data?.byStatus ?? {}).reduce((n, [k, v]) => n + (!statuses || statuses.includes(k) ? v : 0), 0);

  return (
    <div>
      <PageHeader title="Applications" description="Track your scholarship applications and see how to strengthen your CV before applying." actions={<ButtonLink href="/opportunities" variant="outline">Find scholarships</ButtonLink>} />
      <div className="mb-4 flex flex-wrap gap-2">
        {GROUPS.map((x) => (
          <button key={x.key} onClick={() => { setGroup(x.key); setPage(1); }} className={`rounded-full border px-3 py-1 text-sm ${group === x.key ? "border-brand-600 bg-brand-50 text-brand-700" : "border-line text-muted hover:text-ink"}`}>
            {x.label} <span className="ml-1 text-xs text-subtle">{count(x.statuses)}</span>
          </button>
        ))}
      </div>
      <QueryState isPending={isPending} error={error}>
        <Card>
          {!pageItems.length ? (
            <EmptyState icon={FileText} title="No applications here" description="Start an application from any scholarship page." />
          ) : (
            <Table head={["Opportunity", "Status", "CV Readiness", "Deadline", "Priority", "Updated"]}>
              {pageItems.map((a) => {
                const score = a.eligibility?.score ?? a.readiness?.score ?? null;
                const ineligible = a.eligibility?.outcome === "ineligible" || score === 0;
                const ready = score !== null && score >= 75 && !ineligible;
                return (
                  <tr key={a._id} className="hover:bg-surface">
                    <td className="max-w-md px-4 py-3">
                      <Link href={`/applications/${a._id}`} className="font-medium text-navy-900 hover:text-brand-700 hover:underline">{a.opportunityId?.title ?? "Opportunity removed"}</Link>
                      <p className="mt-0.5 flex items-center gap-2 text-xs text-muted">{a.opportunityId?.organisationName}{a.opportunityId?.verificationStatus && a.opportunityId.verificationStatus !== "verified" && <VerificationBadge status={a.opportunityId.verificationStatus} />}</p>
                    </td>
                    <td className="px-4 py-3"><AppStatusBadge status={a.status} /></td>
                    <td className="w-56 px-4 py-3">
                      <button
                        type="button"
                        onClick={() => setSelected(a)}
                        className="group w-full rounded-md p-1.5 text-left transition hover:bg-brand-50/60"
                      >
                        {score !== null ? (
                          <>
                            <div className="flex items-baseline justify-between text-xs">
                              <span className={`font-semibold ${ineligible ? "text-danger" : ready ? "text-success" : "text-brand-700"}`}>{score}%</span>
                              <span className="text-muted group-hover:text-brand-700 group-hover:underline">
                                {ineligible ? "Not eligible · Why?" : ready ? "Ready to apply" : "View what to improve"}
                              </span>
                            </div>
                            <Progress value={score} tone={ineligible ? "warning" : ready ? "success" : "brand"} className="mt-1.5 h-1.5" />
                          </>
                        ) : (
                          <span className="text-xs text-brand-700 hover:underline">View what to improve</span>
                        )}
                      </button>
                    </td>
                    <td className="px-4 py-3 text-sm"><DeadlineText date={a.deadline} /></td>
                    <td className="px-4 py-3"><Badge tone={a.priority === "high" ? "danger" : a.priority === "low" ? "neutral" : "brand"}>{humanize(a.priority)}</Badge></td>
                    <td className="px-4 py-3 text-xs text-muted">{timeAgo(a.updatedAt)}</td>
                  </tr>
                );
              })}
            </Table>
          )}
        </Card>
        <div className="mt-4"><Pager page={page} total={filtered.length} pageSize={25} onPage={setPage} /></div>
      </QueryState>

      {selected && <ImprovementModal app={selected} onClose={() => setSelected(null)} />}
    </div>
  );
}

function ImprovementModal({ app, onClose }: { app: App; onClose: () => void }) {
  const score = app.eligibility?.score ?? app.readiness?.score ?? 0;
  const ineligible = app.eligibility?.outcome === "ineligible" || score === 0;
  const missing = app.eligibility?.missing ?? [];
  const notMet = app.eligibility?.notMet ?? [];
  const cvGaps = app.eligibility?.cvGaps ?? [];

  const nextSteps: { title: string; detail?: string }[] = [
    ...missing.map((m) => ({ title: m.requirement || "Add profile detail", detail: m.detail })),
    ...cvGaps.map((g) => ({ title: g.area, detail: g.action })),
  ].slice(0, 5);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-navy-950/40 p-4" onClick={onClose}>
      <div className="w-full max-w-lg rounded-xl border border-line bg-white shadow-xl" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-start justify-between gap-4 border-b border-line px-6 py-4">
          <div>
            <h2 className="text-base font-semibold text-navy-900">How to strengthen your application</h2>
            <p className="mt-0.5 line-clamp-1 text-xs text-muted">{app.opportunityId?.title}</p>
          </div>
          <button type="button" onClick={onClose} className="rounded-md p-1 text-subtle hover:bg-surface hover:text-ink" aria-label="Close">
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="max-h-[70vh] space-y-5 overflow-y-auto px-6 py-5 text-sm">
          <div>
            <EligibilityMeter score={score} size="lg" />
            <p className="mt-2 text-xs text-muted">
              {ineligible
                ? app.eligibility?.reason || "Your current CV background does not match this scholarship's required field."
                : score >= 75
                  ? "Your CV and qualifications are a strong match. Review your draft and submit when ready."
                  : "Complete the steps below to raise your eligibility score before applying."}
            </p>
          </div>

          {nextSteps.length > 0 && (
            <div>
              <p className="mb-2 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-brand-700">
                <Sparkles className="h-3.5 w-3.5" /> What to do next
              </p>
              <ul className="space-y-2">
                {nextSteps.map((item, i) => (
                  <li key={i} className="rounded-lg border border-line bg-surface/60 px-3.5 py-2.5">
                    <p className="font-medium text-ink">{item.title}</p>
                    {item.detail && <p className="mt-0.5 text-xs text-muted">{item.detail}</p>}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {notMet.length > 0 && (
            <div>
              <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-subtle">Areas to improve</p>
              <ul className="space-y-2">
                {notMet.map((item, i) => (
                  <li key={i} className="rounded-lg border border-line px-3.5 py-2.5">
                    <p className="font-medium text-ink">{item.requirement || "Qualification requirement"}</p>
                    {item.detail && <p className="mt-0.5 text-xs text-muted">{item.detail}</p>}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {!nextSteps.length && !notMet.length && (
            <div className="flex items-center gap-2 rounded-lg border border-line bg-surface/60 px-4 py-3 text-xs text-muted">
              <CheckCircle2 className="h-4 w-4 text-success" />
              No missing CV items found for this scholarship. You can open the application to review and submit.
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line px-6 py-3.5">
          <ButtonLink href="/cv" variant="outline" size="sm">Update my CV</ButtonLink>
          <ButtonLink href="/profile" variant="outline" size="sm">Edit Profile</ButtonLink>
          <ButtonLink href={`/applications/${app._id}`} size="sm">Open application <ArrowRight className="h-3.5 w-3.5" /></ButtonLink>
        </div>
      </div>
    </div>
  );
}
