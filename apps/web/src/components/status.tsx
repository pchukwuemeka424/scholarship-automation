"use client";

import { Badge } from "@/components/ui";
import { formatDate, humanize } from "@/lib/utils";

type Tone = "neutral" | "brand" | "navy" | "success" | "warning" | "danger";

const OUTCOME: Record<string, { tone: Tone; label: string }> = {
  eligible: { tone: "success", label: "Eligible" },
  potentially_eligible: { tone: "brand", label: "Potentially eligible" },
  requires_clarification: { tone: "warning", label: "Needs clarification" },
  ineligible: { tone: "danger", label: "Not eligible" },
};

export function OutcomeBadge({ outcome }: { outcome?: string | null }) {
  if (!outcome) return <Badge>Not assessed</Badge>;
  const o = OUTCOME[outcome] ?? { tone: "neutral" as Tone, label: humanize(outcome) };
  return <Badge tone={o.tone}>{o.label}</Badge>;
}

const APP_TONE: Record<string, Tone> = {
  discovered: "neutral",
  eligibility_assessed: "neutral",
  shortlisted: "brand",
  preparation_in_progress: "brand",
  awaiting_approval: "warning",
  ready_for_submission: "navy",
  submitted: "success",
  under_review: "brand",
  additional_information_requested: "warning",
  interview_invited: "brand",
  offered: "success",
  rejected: "danger",
  waitlisted: "warning",
  withdrawn: "neutral",
  closed: "neutral",
};

export function AppStatusBadge({ status }: { status: string }) {
  return <Badge tone={APP_TONE[status] ?? "neutral"}>{humanize(status)}</Badge>;
}

export function VerificationBadge({ status, at }: { status?: string; at?: string | null }) {
  const tone: Tone = status === "verified" ? "success" : status === "source_changed" ? "warning" : status === "unreachable" || status === "failed" ? "danger" : "neutral";
  const label = status === "verified" ? `Verified${at ? ` ${formatDate(at, { day: "numeric", month: "short" })}` : ""}` : humanize(status ?? "unverified");
  return <Badge tone={tone}>{label}</Badge>;
}

export function OppStatusBadge({ status }: { status?: string }) {
  const tone: Tone = status === "open" ? "success" : status === "forecasted" ? "brand" : status === "unknown" || !status ? "neutral" : "danger";
  return <Badge tone={tone}>{humanize(status ?? "unknown")}</Badge>;
}

export function DeadlineText({ date, text }: { date?: string | null; text?: string | null }) {
  if (!date) return <span className="text-muted">{text || "No deadline listed"}</span>;
  const days = Math.ceil((new Date(date).getTime() - Date.now()) / 86_400_000);
  const cls = days < 0 ? "text-subtle line-through" : days <= 7 ? "font-medium text-danger" : days <= 30 ? "font-medium text-warning" : "text-ink";
  return (
    <span className={cls} title={new Date(date).toLocaleString()}>
      {formatDate(date)}
      {days >= 0 && <span className="ml-1 text-xs font-normal text-muted">({days === 0 ? "today" : `${days}d`})</span>}
    </span>
  );
}

export function RunStatusBadge({ status }: { status: string }) {
  const tone: Tone = status === "succeeded" ? "success" : status === "failed" ? "danger" : status === "running" || status === "queued" || status === "retrying" ? "brand" : status === "awaiting_approval" ? "warning" : "neutral";
  return <Badge tone={tone}>{humanize(status)}</Badge>;
}

export function LevelBadge({ level }: { level?: string }) {
  const tone: Tone = level === "strong" || level === "high" ? "success" : level === "developing" || level === "moderate" || level === "medium" ? "brand" : level === "limited" || level === "low" || level === "early" ? "warning" : "neutral";
  return <Badge tone={tone}>{humanize(level ?? "unknown")}</Badge>;
}
