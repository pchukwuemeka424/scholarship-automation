"use client";

import { ArrowRight, CalendarClock, Sparkles } from "lucide-react";
import Link from "next/link";
import { EligibilityMeter } from "@/components/eligibility-meter";
import { AppStatusBadge, DeadlineText, LevelBadge } from "@/components/status";
import { ButtonLink, Card, CardBody, CardHeader, EmptyState, PageHeader, Progress, QueryState, Stat } from "@/components/ui";
import { useApi } from "@/lib/hooks";

type Dashboard = {
  user: { name?: string };
  profile: { completeness: { score: number } | null; status: string };
  matches: {
    byScore: Record<string, number>;
    newRelevant: { _id: string; eligibilityScore?: number; opportunityId: { _id: string; title: string; organisationName?: string; deadline?: string; country?: string } | null }[];
  };
  applications: { byStatus: Record<string, number>; upcomingDeadlines: { _id: string; status: string; deadline: string; opportunityId: { title: string } }[] };
  gapScores: { academicStrength?: { level: string }; researchReadiness?: { level: string }; applicationReadiness?: number } | null;
};

const ACTIVE = ["shortlisted", "preparation_in_progress", "awaiting_approval", "ready_for_submission"];

export default function DashboardPage() {
  const { data, isPending, error } = useApi<Dashboard>("/dashboard", { refetchInterval: 60_000 });
  const active = Object.entries(data?.applications.byStatus ?? {}).reduce((n, [k, v]) => n + (ACTIVE.includes(k) ? v : 0), 0);
  const bands = data?.matches.byScore ?? {};
  const top = (data?.matches.newRelevant ?? []).filter((m) => m.opportunityId);

  return (
    <div>
      <PageHeader title={data?.user.name ? `Welcome back, ${data.user.name.split(" ")[0]}` : "Dashboard"} description="How well your CV matches scholarship criteria." />
      <QueryState isPending={isPending} error={error}>
        {data && (
          <div className="space-y-6">
            <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
              <Stat label="CV completeness" value={`${data.profile.completeness?.score ?? 0}%`} hint="A fuller CV raises every score" href="/cv" />
              <Stat label="75%+ eligible" value={bands.high ?? 0} hint="Strong fit with your CV" href="/opportunities" />
              <Stat label="50–74% eligible" value={bands.medium ?? 0} hint="Good fit, some gaps" href="/opportunities" />
              <Stat label="Applications" value={active} hint="In preparation" href="/applications" />
            </div>

            <div className="grid gap-6 lg:grid-cols-3">
              <Card className="lg:col-span-2">
                <CardHeader title="Best matches for your CV" description="Ranked by how much of each scholarship's criteria you meet" action={<ButtonLink href="/opportunities" variant="ghost" size="sm">View all <ArrowRight className="h-4 w-4" /></ButtonLink>} />
                {top.length === 0 ? (
                  <EmptyState icon={Sparkles} title="No matches yet" description="Upload and confirm your CV, and matches will appear here." />
                ) : (
                  <ul className="divide-y divide-line">
                    {top.map((m) => (
                      <li key={m._id}>
                        <Link href={`/opportunities/${m.opportunityId!._id}`} className="flex items-center justify-between gap-4 px-5 py-3 hover:bg-surface">
                          <div className="min-w-0">
                            <p className="truncate text-sm font-medium text-ink">{m.opportunityId!.title}</p>
                            <p className="mt-0.5 truncate text-xs text-muted">{[m.opportunityId!.organisationName, m.opportunityId!.country].filter(Boolean).join(" · ")}</p>
                          </div>
                          <EligibilityMeter score={m.eligibilityScore} className="shrink-0" />
                        </Link>
                      </li>
                    ))}
                  </ul>
                )}
              </Card>

              <div className="space-y-6">
                <Card>
                  <CardHeader title="CV strength" action={<ButtonLink href="/cv" variant="ghost" size="sm">Improve</ButtonLink>} />
                  <CardBody className="space-y-4 text-sm">
                    <div>
                      <div className="mb-1 flex justify-between"><span className="text-muted">Completeness</span><span className="font-medium">{data.profile.completeness?.score ?? 0}%</span></div>
                      <Progress value={data.profile.completeness?.score ?? 0} />
                    </div>
                    {data.gapScores && (
                      <>
                        <div className="flex items-center justify-between"><span className="text-muted">Academic strength</span><LevelBadge level={data.gapScores.academicStrength?.level} /></div>
                        <div className="flex items-center justify-between"><span className="text-muted">Research readiness</span><LevelBadge level={data.gapScores.researchReadiness?.level} /></div>
                      </>
                    )}
                  </CardBody>
                </Card>

                <Card>
                  <CardHeader title="Upcoming deadlines" />
                  {data.applications.upcomingDeadlines.length === 0 ? (
                    <EmptyState icon={CalendarClock} title="Nothing due soon" />
                  ) : (
                    <ul className="divide-y divide-line">
                      {data.applications.upcomingDeadlines.map((a) => (
                        <li key={a._id}>
                          <Link href={`/applications/${a._id}`} className="block px-5 py-3 hover:bg-surface">
                            <p className="truncate text-sm font-medium text-ink">{a.opportunityId?.title}</p>
                            <div className="mt-1 flex items-center justify-between text-xs">
                              <DeadlineText date={a.deadline} />
                              <AppStatusBadge status={a.status} />
                            </div>
                          </Link>
                        </li>
                      ))}
                    </ul>
                  )}
                </Card>
              </div>
            </div>
          </div>
        )}
      </QueryState>
    </div>
  );
}
