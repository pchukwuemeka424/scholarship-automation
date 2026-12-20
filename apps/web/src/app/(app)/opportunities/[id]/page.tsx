"use client";

import { ArrowLeft, Bookmark, CheckCircle2, CircleHelp, ExternalLink, FileText, PlusCircle, RefreshCw, TrendingUp } from "lucide-react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import type { ReactNode } from "react";
import { EligibilityMeter } from "@/components/eligibility-meter";
import { AppStatusBadge, DeadlineText, OppStatusBadge, VerificationBadge } from "@/components/status";
import { Alert, Button, ButtonLink, Card, CardBody, CardHeader, PageHeader, Progress, QueryState } from "@/components/ui";
import { api } from "@/lib/api";
import { useAction, useApi } from "@/lib/hooks";
import { formatDate, formatDateTime, humanize, money } from "@/lib/utils";

type Criterion = { rule?: string; requirement?: string; detail?: string; evidence?: string; sourceText?: string };
type Detail = {
  _id: string;
  title: string;
  organisationName?: string;
  organisationId?: { name: string; website?: string; verifiedViaCrossref?: boolean; type?: string } | null;
  university?: string;
  country?: string;
  hostCountries?: string[];
  degreeLevels?: string[];
  disciplines?: string[];
  fundingTypes?: string[];
  amount?: { min?: number; max?: number; currency?: string; period?: string; text?: string };
  livingStipend?: { min?: number; max?: number; currency?: string; period?: string; text?: string };
  tuitionCoverage?: string;
  duration?: string;
  description?: string;
  eligibilityText?: string;
  academicRequirements?: string;
  researchRequirements?: string;
  languageRequirements?: string;
  selectionCriteria?: string[];
  requiredDocuments?: string[];
  applicationProcedure?: string;
  applicationQuestions?: { question: string; wordLimit?: number }[];
  stacking?: { policy: string; text?: string };
  deadline?: string;
  deadlineText?: string;
  openingDate?: string;
  applicationUrl?: string;
  sourceUrl: string;
  sourceKey: string;
  status?: string;
  verificationStatus?: string;
  lastVerifiedAt?: string;
  lastCheckedAt?: string;
  injectionFlags?: string[];
  verifications?: { _id: string; outcome: string; httpStatus?: number; officialDomain?: boolean; notes?: string; createdAt: string; finalUrl?: string }[];
  versions?: { _id: string; version: number; changes: { field: string }[]; createdAt: string }[];
  assessment?: {
    outcome: string;
    eligibilityScore?: number;
    met: Criterion[];
    notMet: Criterion[];
    missing: Criterion[];
    uncertain: Criterion[];
    officialEvidence?: { url: string; excerpt: string }[];
    nextAction?: string;
    semantic?: { used?: boolean; relevance?: number; rationale?: string; error?: string };
    updatedAt?: string;
  } | null;
  match?: { relevance?: number; eligibilityScore?: number; status?: string; relevanceFactors?: { factor: string; score: number; note?: string }[] } | null;
  application?: { _id: string; status: string } | null;
};

export default function OpportunityDetailPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const { data: o, isPending, error } = useApi<Detail>(`/opportunities/${id}`);
  const assess = useAction(() => api.post("/eligibility/assess", { opportunityId: id }), { success: "Eligibility re-assessed" });
  const shortlist = useAction(() => api.post(`/opportunities/${id}/shortlist`), { success: "Shortlisted" });
  const start = useAction(() => api.post<{ _id: string }>("/applications", { opportunityId: id }), { success: "Application workspace created", onSuccess: (a) => router.push(`/applications/${a._id}`) });

  return (
    <div>
      <Link href="/opportunities" className="mb-4 inline-flex items-center gap-1 text-sm text-muted hover:text-ink"><ArrowLeft className="h-4 w-4" /> Opportunities</Link>
      <QueryState isPending={isPending} error={error}>
        {o && (
          <>
            <PageHeader
              title={o.title}
              description={[o.organisationId?.name ?? o.organisationName, o.university, o.country].filter(Boolean).join(" · ")}
              actions={
                <>
                  <a href={o.sourceUrl} target="_blank" rel="noopener noreferrer" className="inline-flex h-9 items-center gap-2 rounded-md border border-line px-4 text-sm font-medium hover:bg-surface"><ExternalLink className="h-4 w-4" /> Official page</a>
                  {o.match?.status !== "shortlisted" && !o.application && <Button variant="outline" loading={shortlist.isPending} onClick={() => shortlist.mutate()}><Bookmark className="h-4 w-4" /> Shortlist</Button>}
                  {o.application ? (
                    <ButtonLink href={`/applications/${o.application._id}`}><FileText className="h-4 w-4" /> Open application</ButtonLink>
                  ) : (
                    <Button loading={start.isPending} disabled={o.status === "closed" || o.status === "expired"} onClick={() => start.mutate()}><FileText className="h-4 w-4" /> Start application</Button>
                  )}
                </>
              }
            />
            {!!o.injectionFlags?.length && <Alert tone="warning" className="mb-6" title="Unusual content detected on the source page">Some text on the official page looked like instructions to an AI system and was ignored. Read the official page directly before relying on these details.</Alert>}
            {o.verificationStatus === "source_changed" && <Alert tone="warning" className="mb-6" title="The official page has changed">Details below may be out of date. Re-check before applying.</Alert>}
            <div className="grid gap-6 lg:grid-cols-[1fr_340px]">
              <div className="space-y-6">
                <EligibilityCard o={o} onReassess={() => assess.mutate()} reassessing={assess.isPending} />
                {o.description && <Section title="About this opportunity"><p className="whitespace-pre-line">{o.description}</p></Section>}
                {o.eligibilityText && <Section title="Eligibility (from the official source)"><p className="whitespace-pre-line">{o.eligibilityText}</p></Section>}
                {(o.academicRequirements || o.researchRequirements || o.languageRequirements) && (
                  <Section title="Requirements">
                    {o.academicRequirements && <p><strong>Academic:</strong> {o.academicRequirements}</p>}
                    {o.researchRequirements && <p className="mt-2"><strong>Research:</strong> {o.researchRequirements}</p>}
                    {o.languageRequirements && <p className="mt-2"><strong>Language:</strong> {o.languageRequirements}</p>}
                  </Section>
                )}
                {!!o.selectionCriteria?.length && <Section title="Selection criteria"><ul className="list-disc pl-5">{o.selectionCriteria.map((c, i) => <li key={i}>{c}</li>)}</ul></Section>}
                {Boolean(o.applicationProcedure || o.requiredDocuments?.length || o.applicationQuestions?.length) && (
                  <Section title="How to apply">
                    {o.applicationProcedure && <p className="whitespace-pre-line">{o.applicationProcedure}</p>}
                    {!!o.requiredDocuments?.length && <><p className="mt-3 font-medium">Required documents</p><ul className="list-disc pl-5">{o.requiredDocuments.map((d, i) => <li key={i}>{d}</li>)}</ul></>}
                    {!!o.applicationQuestions?.length && <><p className="mt-3 font-medium">Application questions</p><ul className="list-disc pl-5">{o.applicationQuestions.map((q, i) => <li key={i}>{q.question}{q.wordLimit ? ` (${q.wordLimit} words)` : ""}</li>)}</ul></>}
                  </Section>
                )}
              </div>
              <aside className="space-y-6">
                <Card>
                  <CardHeader title="Key facts" />
                  <CardBody className="space-y-3 text-sm">
                    <Fact label="Deadline"><DeadlineText date={o.deadline} text={o.deadlineText} /></Fact>
                    {o.openingDate && <Fact label="Opens">{formatDate(o.openingDate)}</Fact>}
                    <Fact label="Status"><OppStatusBadge status={o.status} /></Fact>
                    <Fact label="Award">{o.amount?.text || money(o.amount)}</Fact>
                    {o.livingStipend && <Fact label="Stipend">{o.livingStipend.text || money(o.livingStipend)}</Fact>}
                    <Fact label="Tuition">{humanize(o.tuitionCoverage ?? "unknown")}</Fact>
                    {o.duration && <Fact label="Duration">{o.duration}</Fact>}
                    <Fact label="Levels">{o.degreeLevels?.map(humanize).join(", ") || "—"}</Fact>
                    <Fact label="Type">{o.fundingTypes?.map(humanize).join(", ") || "—"}</Fact>
                    {!!o.disciplines?.length && <Fact label="Disciplines">{o.disciplines.slice(0, 8).join(", ")}</Fact>}
                    <Fact label="Combining awards">{o.stacking?.policy && o.stacking.policy !== "unknown" ? humanize(o.stacking.policy) : "Not stated — check with the funder"}</Fact>
                    {o.application && <Fact label="Your application"><AppStatusBadge status={o.application.status} /></Fact>}
                  </CardBody>
                </Card>
                <p className="flex items-center gap-2 px-1 text-xs text-subtle">
                  <VerificationBadge status={o.verificationStatus} at={o.lastVerifiedAt} /> Always confirm requirements on the official page before applying.
                </p>
              </aside>
            </div>
          </>
        )}
      </QueryState>
    </div>
  );
}

function EligibilityCard({ o, onReassess, reassessing }: { o: Detail; onReassess: () => void; reassessing: boolean }) {
  const a = o.assessment;
  const score = a?.eligibilityScore ?? o.match?.eligibilityScore;
  const cvFit = o.match?.relevanceFactors?.filter((f) => f.factor === "study_level" || f.factor === "topic") ?? [];
  const noCriteria = a && !a.met.length && !a.notMet.length && !a.missing.length && !a.uncertain.length;
  return (
    <Card>
      <CardHeader
        title="Your CV vs this scholarship"
        description={a ? `Checked ${formatDateTime(a.updatedAt)}` : "Not checked yet"}
        action={<Button size="sm" variant="outline" loading={reassessing} onClick={onReassess}><RefreshCw className="h-4 w-4" /> {a ? "Recalculate" : "Check now"}</Button>}
      />
      {a && (
        <CardBody className="space-y-5 text-sm">
          <EligibilityMeter score={score} size="lg" />
          {noCriteria && <p className="text-xs text-muted">The funder&apos;s detailed criteria are still being extracted, so this is based on your study level and field. It will update automatically.</p>}
          <CriteriaList icon={<CheckCircle2 className="h-4 w-4 text-success" />} title="Criteria your CV meets" items={a.met} />
          <CriteriaList icon={<TrendingUp className="h-4 w-4 text-warning" />} title="Criteria to strengthen" items={a.notMet} />
          <CriteriaList icon={<PlusCircle className="h-4 w-4 text-brand-600" />} title="Add to your CV or profile" items={a.missing} />
          <CriteriaList icon={<CircleHelp className="h-4 w-4 text-subtle" />} title="Confirm with the funder" items={a.uncertain} />
          {cvFit.length > 0 && (
            <div className="grid gap-3 sm:grid-cols-2">
              {cvFit.map((f) => (
                <div key={f.factor}>
                  <div className="mb-1 flex justify-between text-xs"><span className="text-muted">{f.factor === "topic" ? "Field match" : "Study level match"}</span><span className="font-medium">{Math.round(f.score * 100)}%</span></div>
                  <Progress value={Math.round(f.score * 100)} />
                  {f.note && <p className="mt-1 text-xs text-subtle">{f.note}</p>}
                </div>
              ))}
            </div>
          )}
        </CardBody>
      )}
    </Card>
  );
}

function CriteriaList({ icon, title, items }: { icon: ReactNode; title: string; items: Criterion[] }) {
  if (!items?.length) return null;
  return (
    <div>
      <p className="mb-1.5 text-xs font-medium uppercase tracking-wide text-subtle">{title}</p>
      <ul className="space-y-1.5">
        {items.map((c, i) => (
          <li key={i} className="flex gap-2">
            <span className="mt-0.5 shrink-0">{icon}</span>
            <span>
              <span className="text-ink">{c.requirement ?? humanize(c.rule)}</span>
              {c.detail && <span className="block text-xs text-muted">{c.detail}</span>}
              {c.evidence && <span className="block text-xs text-subtle">Your evidence: {c.evidence}</span>}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Card>
      <CardHeader title={title} />
      <CardBody className="text-sm leading-relaxed text-ink">{children}</CardBody>
    </Card>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-3">
      <span className="text-muted">{label}</span>
      <span className="text-right">{children}</span>
    </div>
  );
}
