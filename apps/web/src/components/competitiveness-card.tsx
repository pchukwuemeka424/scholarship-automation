"use client";

import { RefreshCw, Target } from "lucide-react";
import { Badge, Button, Card, CardBody, CardHeader, Progress } from "@/components/ui";
import { api, qs } from "@/lib/api";
import { useAction, useApi } from "@/lib/hooks";

type Dimension = { key: string; label: string; score: number; maxScore: number; summary: string };
type Weakness = { area: string; severity: "critical" | "high" | "medium" | "low"; detail: string; impact: string };
type RoadmapStep = { horizon: "30_days" | "60_days" | "90_days"; action: string; expectedGain: string };
type Report = {
  _id: string;
  winProbability: number;
  tier: "strong" | "competitive" | "stretch" | "unlikely";
  dimensions: Dimension[];
  weaknesses: Weakness[];
  roadmap: RoadmapStep[];
  aiEnriched?: boolean;
  createdAt?: string;
};

const TIER_TONE: Record<Report["tier"], "success" | "brand" | "warning" | "danger"> = {
  strong: "success",
  competitive: "brand",
  stretch: "warning",
  unlikely: "danger",
};

const SEV_TONE: Record<Weakness["severity"], "danger" | "warning" | "neutral"> = {
  critical: "danger",
  high: "warning",
  medium: "neutral",
  low: "neutral",
};

const HORIZON_LABEL: Record<RoadmapStep["horizon"], string> = {
  "30_days": "30 days",
  "60_days": "60 days",
  "90_days": "90 days",
};

export function CompetitivenessCard({ opportunityId }: { opportunityId?: string }) {
  const path = `/competitiveness${qs({ opportunityId })}`;
  const { data } = useApi<{ overall?: Report | null; report?: Report | null }>(path);
  const report = opportunityId ? data?.report : data?.overall;

  const assess = useAction(
    () => api.post("/competitiveness/assess", opportunityId ? { opportunityId } : {}),
    { success: "Competitiveness assessment updated" },
  );

  return (
    <Card>
      <CardHeader
        title="Win probability & competitiveness"
        description={opportunityId ? "How competitive your profile is for this opportunity." : "Overall funding competitiveness across your confirmed profile."}
        action={
          <Button size="sm" variant="outline" loading={assess.isPending} onClick={() => assess.mutate()}>
            <RefreshCw className="h-3.5 w-3.5" /> {report ? "Re-assess" : "Assess"}
          </Button>
        }
      />
      <CardBody className="space-y-4">
        {!report ? (
          <div className="flex items-center gap-3 text-sm text-muted">
            <Target className="h-5 w-5 shrink-0 text-subtle" />
            <span>Run a competitiveness assessment to see your win probability, weaknesses, and 30/60/90-day roadmap.</span>
          </div>
        ) : (
          <>
            <div className="flex items-baseline justify-between">
              <div className="flex items-baseline gap-2">
                <span className="text-3xl font-semibold text-navy-900">{report.winProbability}%</span>
                <Badge tone={TIER_TONE[report.tier]}>{report.tier}</Badge>
              </div>
              {report.aiEnriched && <Badge tone="brand">AI coached</Badge>}
            </div>

            <div className="space-y-2.5">
              {report.dimensions.map((d) => (
                <div key={d.key}>
                  <div className="mb-1 flex justify-between text-xs">
                    <span className="font-medium text-ink">{d.label}</span>
                    <span className="text-muted">{d.score}/{d.maxScore} · {d.summary}</span>
                  </div>
                  <Progress value={Math.round((d.score / Math.max(1, d.maxScore)) * 100)} />
                </div>
              ))}
            </div>

            {!!report.weaknesses.length && (
              <div className="space-y-2 border-t border-line pt-3">
                <p className="text-xs font-semibold uppercase tracking-wide text-subtle">Key weaknesses to fix</p>
                <ul className="space-y-2">
                  {report.weaknesses.slice(0, 4).map((w, i) => (
                    <li key={i} className="text-xs">
                      <div className="flex items-center gap-1.5">
                        <Badge tone={SEV_TONE[w.severity]}>{w.severity}</Badge>
                        <span className="font-medium text-ink">{w.area}</span>
                      </div>
                      <p className="mt-0.5 text-muted">{w.detail}</p>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {!!report.roadmap.length && (
              <div className="space-y-2 border-t border-line pt-3">
                <p className="text-xs font-semibold uppercase tracking-wide text-subtle">30 / 60 / 90-day roadmap</p>
                <ul className="space-y-2">
                  {report.roadmap.slice(0, 4).map((r, i) => (
                    <li key={i} className="text-xs">
                      <div className="flex items-center gap-1.5">
                        <Badge>{HORIZON_LABEL[r.horizon]}</Badge>
                        <span className="text-ink">{r.action}</span>
                      </div>
                      <p className="mt-0.5 text-subtle">{r.expectedGain}</p>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>
        )}
      </CardBody>
    </Card>
  );
}
