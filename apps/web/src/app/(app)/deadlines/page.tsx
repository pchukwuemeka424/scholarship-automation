"use client";

import { CalendarClock } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { AppStatusBadge } from "@/components/status";
import { Badge, Card, EmptyState, PageHeader, QueryState } from "@/components/ui";
import { useApi } from "@/lib/hooks";
import { cn, formatDate, humanize } from "@/lib/utils";

type Item = { kind: "application" | "shortlisted" | "obligation" | "followup"; id: string; title: string; subtitle?: string; dueAt: string; status: string; blockers: number | null; link: string; daysLeft: number };

const KIND_LABEL = { application: "Application", shortlisted: "Shortlisted", obligation: "Award obligation", followup: "Follow-up" } as const;
const BUCKETS = [
  { label: "Overdue", test: (d: number) => d < 0 },
  { label: "This week", test: (d: number) => d >= 0 && d <= 7 },
  { label: "Next 30 days", test: (d: number) => d > 7 && d <= 30 },
  { label: "Later", test: (d: number) => d > 30 },
];

export default function DeadlinesPage() {
  const { data, isPending, error } = useApi<Item[]>("/deadlines", { refetchInterval: 300_000 });
  const [kind, setKind] = useState<string>("");
  const items = (data ?? []).filter((i) => !kind || i.kind === kind);
  return (
    <div>
      <PageHeader title="Deadlines" description="Application deadlines, shortlisted opportunities, award obligations and follow-ups in one timeline. Reminders are sent 30, 14, 7, 3 and 1 day(s) before, and on the day." />
      <div className="mb-4 flex flex-wrap gap-2">
        {["", "application", "shortlisted", "obligation", "followup"].map((k) => (
          <button key={k} onClick={() => setKind(k)} className={`rounded-full border px-3 py-1 text-sm ${kind === k ? "border-brand-600 bg-brand-50 text-brand-700" : "border-line text-muted hover:text-ink"}`}>
            {k ? KIND_LABEL[k as keyof typeof KIND_LABEL] : "All"} <span className="ml-1 text-xs text-subtle">{(data ?? []).filter((i) => !k || i.kind === k).length}</span>
          </button>
        ))}
      </div>
      <QueryState isPending={isPending} error={error}>
        {!items.length ? (
          <Card><EmptyState icon={CalendarClock} title="Nothing scheduled" description="Shortlist opportunities or start applications to track their deadlines here." /></Card>
        ) : (
          <div className="space-y-6">
            {BUCKETS.map((b) => {
              const rows = items.filter((i) => b.test(i.daysLeft));
              if (!rows.length) return null;
              return (
                <Card key={b.label}>
                  <div className="border-b border-line px-5 py-3 text-sm font-semibold text-navy-900">{b.label} <span className="font-normal text-subtle">({rows.length})</span></div>
                  <ul className="divide-y divide-line">
                    {rows.map((i) => (
                      <li key={`${i.kind}-${i.id}`}>
                        <Link href={i.link} className="flex items-center gap-4 px-5 py-3 hover:bg-surface">
                          <div className={cn("w-16 shrink-0 rounded-md border px-2 py-1 text-center", i.daysLeft < 0 ? "border-red-200 bg-danger-bg text-danger" : i.daysLeft <= 7 ? "border-amber-200 bg-warning-bg text-warning" : "border-line text-navy-900")}>
                            <p className="text-lg font-semibold leading-tight">{Math.abs(i.daysLeft)}</p>
                            <p className="text-[10px] uppercase">{i.daysLeft < 0 ? "days late" : i.daysLeft === 1 ? "day" : "days"}</p>
                          </div>
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-sm font-medium text-ink">{i.title}</p>
                            <p className="truncate text-xs text-muted">{[i.subtitle, formatDate(i.dueAt, { weekday: "short", day: "numeric", month: "short", year: "numeric" })].filter(Boolean).join(" · ")}</p>
                          </div>
                          <div className="flex shrink-0 items-center gap-2">
                            <Badge>{KIND_LABEL[i.kind]}</Badge>
                            {i.kind === "application" ? <AppStatusBadge status={i.status} /> : i.kind === "obligation" ? <Badge tone="brand">{humanize(i.status)}</Badge> : null}
                            {!!i.blockers && <Badge tone="warning">{i.blockers} blocker{i.blockers > 1 ? "s" : ""}</Badge>}
                          </div>
                        </Link>
                      </li>
                    ))}
                  </ul>
                </Card>
              );
            })}
          </div>
        )}
      </QueryState>
    </div>
  );
}
