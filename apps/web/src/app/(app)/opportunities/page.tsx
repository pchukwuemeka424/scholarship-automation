"use client";

import { Bookmark, ExternalLink, RefreshCw, Search, X } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { EligibilityMeter } from "@/components/eligibility-meter";
import { DeadlineText } from "@/components/status";
import { Badge, Button, Card, EmptyState, Input, PageHeader, Pager, QueryState, Select, Tabs } from "@/components/ui";
import { api, qs } from "@/lib/api";
import { useAction, useApi } from "@/lib/hooks";
import { humanize, money } from "@/lib/utils";

type Opp = {
  _id: string;
  title: string;
  organisationName?: string;
  country?: string;
  degreeLevels?: string[];
  fundingTypes?: string[];
  deadline?: string;
  deadlineText?: string;
  status?: string;
  verificationStatus?: string;
  lastVerifiedAt?: string;
  amount?: { min?: number; max?: number; currency?: string; period?: string; text?: string };
  tuitionCoverage?: string;
  sourceUrl: string;
  sourceKey?: string;
};
type Match = { _id: string; relevance: number; eligibilityScore?: number; status: string; opportunityId: Opp };

const BANDS: { value: string; label: string; minScore?: number; maxScore?: number }[] = [
  { value: "", label: "All" },
  { value: "high", label: "75%+ eligible", minScore: 75 },
  { value: "medium", label: "50–74%", minScore: 50, maxScore: 75 },
  { value: "low", label: "Below 50%", maxScore: 50 },
];

const DEGREE_LEVELS = ["undergraduate", "masters", "phd", "postdoc", "researcher", "faculty", "professional"];
const FUNDING_TYPES = ["scholarship", "studentship", "research_grant", "fellowship", "visiting_researcher", "bursary", "tuition_waiver", "government_scholarship", "foundation_scholarship", "research_assistantship", "teaching_assistantship", "travel_grant", "conference_grant", "institutional_funding", "research_position", "other"];

export default function OpportunitiesPage() {
  const [tab, setTab] = useState<"matched" | "shortlisted" | "browse">("matched");
  const assess = useAction(() => api.post("/eligibility/assess", {}), { success: "Eligibility re-assessment started — results update in the background" });
  return (
    <div>
      <PageHeader
        title="Scholarships"
        description="Each percentage shows how much of the scholarship's criteria your CV meets. Improve your CV to raise it."
        actions={<Button variant="outline" loading={assess.isPending} onClick={() => assess.mutate()}><RefreshCw className="h-4 w-4" /> Recalculate</Button>}
      />
      <Tabs value={tab} onChange={setTab} tabs={[{ value: "matched", label: "Matched to my CV" }, { value: "shortlisted", label: "Shortlisted" }, { value: "browse", label: "Browse all" }]} />
      <div className="mt-6">{tab === "browse" ? <Browse /> : <Matched shortlisted={tab === "shortlisted"} />}</div>
    </div>
  );
}

function Matched({ shortlisted }: { shortlisted: boolean }) {
  const [band, setBand] = useState("");
  const [page, setPage] = useState(1);
  const b = BANDS.find((x) => x.value === band);
  const { data, isPending, error } = useApi<{ items: Match[]; total: number }>(`/matches${qs({ minScore: b?.minScore, maxScore: b?.maxScore, status: shortlisted ? "shortlisted" : undefined, page, pageSize: 25 })}`);
  return (
    <div className="space-y-4">
      {!shortlisted && (
        <div className="flex flex-wrap gap-2">
          {BANDS.map((o) => (
            <button key={o.value} onClick={() => { setBand(o.value); setPage(1); }} className={`rounded-full border px-3 py-1 text-sm ${band === o.value ? "border-brand-600 bg-brand-50 text-brand-700" : "border-line text-muted hover:text-ink"}`}>
              {o.label}
            </button>
          ))}
        </div>
      )}
      <QueryState isPending={isPending} error={error}>
        <Card>
          {!data?.items.length ? (
            <EmptyState icon={Search} title={shortlisted ? "Nothing shortlisted yet" : "No matches yet"} description={shortlisted ? "Shortlist opportunities to track their deadlines and start applications." : "Matches appear after your profile is confirmed and discovery has run."} />
          ) : (
            <ul className="divide-y divide-line">
              {data.items.map((m) => <OppRow key={m._id} opp={m.opportunityId} match={m} />)}
            </ul>
          )}
        </Card>
        <Pager page={page} total={data?.total ?? 0} pageSize={25} onPage={setPage} />
      </QueryState>
    </div>
  );
}

function Browse() {
  const [q, setQ] = useState("");
  const [search, setSearch] = useState("");
  const [degreeLevel, setDegreeLevel] = useState("");
  const [fundingType, setFundingType] = useState("");
  const [country, setCountry] = useState("");
  const [verifiedOnly, setVerifiedOnly] = useState(false);
  const [sort, setSort] = useState("deadline");
  const [page, setPage] = useState(1);
  const { data, isPending, error } = useApi<{ items: Opp[]; total: number; facets?: { countries: { _id: string; n: number }[] } }>(
    `/opportunities${qs({ q: search, degreeLevel, fundingType, country, verifiedOnly: verifiedOnly || undefined, sort: search && sort === "deadline" ? "relevance" : sort, page, pageSize: 25 })}`,
  );
  return (
    <div className="space-y-4">
      <form className="flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); setSearch(q); setPage(1); }}>
        <div className="relative min-w-64 flex-1">
          <Search className="absolute left-3 top-2.5 h-4 w-4 text-subtle" />
          <Input className="pl-9" placeholder="Search title, funder, discipline…" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        <Select className="w-40" value={degreeLevel} onChange={(e) => { setDegreeLevel(e.target.value); setPage(1); }}>
          <option value="">Any level</option>
          {DEGREE_LEVELS.map((l) => <option key={l} value={l}>{humanize(l)}</option>)}
        </Select>
        <Select className="w-48" value={fundingType} onChange={(e) => { setFundingType(e.target.value); setPage(1); }}>
          <option value="">Any funding type</option>
          {FUNDING_TYPES.map((l) => <option key={l} value={l}>{humanize(l)}</option>)}
        </Select>
        <Select className="w-44" value={country} onChange={(e) => { setCountry(e.target.value); setPage(1); }}>
          <option value="">Any country</option>
          {data?.facets?.countries.filter((c) => c._id).map((c) => <option key={c._id} value={c._id}>{c._id} ({c.n})</option>)}
        </Select>
        <Select className="w-36" value={sort} onChange={(e) => setSort(e.target.value)}>
          <option value="deadline">Deadline</option>
          <option value="recent">Newest</option>
          <option value="relevance">Text relevance</option>
        </Select>
        <label className="flex items-center gap-2 px-2 text-sm text-muted"><input type="checkbox" className="accent-brand-600" checked={verifiedOnly} onChange={(e) => setVerifiedOnly(e.target.checked)} /> Verified only</label>
        <Button type="submit">Search</Button>
      </form>
      <QueryState isPending={isPending} error={error}>
        <p className="text-sm text-muted">{data?.total ?? 0} active opportunities</p>
        <Card>
          {!data?.items.length ? <EmptyState icon={Search} title="No opportunities found" description="Try broadening your filters." /> : <ul className="divide-y divide-line">{data.items.map((o) => <OppRow key={o._id} opp={o} />)}</ul>}
        </Card>
        <Pager page={page} total={data?.total ?? 0} pageSize={25} onPage={setPage} />
      </QueryState>
    </div>
  );
}

function OppRow({ opp, match }: { opp: Opp; match?: Match }) {
  const shortlist = useAction(() => api.post(`/opportunities/${opp._id}/shortlist`), { success: "Shortlisted" });
  const dismiss = useAction(() => api.post(`/opportunities/${opp._id}/dismiss`), { success: "Dismissed" });
  return (
    <li className="flex flex-wrap items-start justify-between gap-4 px-5 py-4">
      <div className="min-w-0 flex-1">
        <Link href={`/opportunities/${opp._id}`} className="text-sm font-medium text-navy-900 hover:text-brand-700 hover:underline">{opp.title}</Link>
        <p className="mt-0.5 text-xs text-muted">{[opp.organisationName, opp.country, opp.degreeLevels?.map(humanize).join(", ")].filter(Boolean).join(" · ")}</p>
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {opp.fundingTypes?.slice(0, 1).map((t) => <Badge key={t}>{humanize(t)}</Badge>)}
          {opp.tuitionCoverage === "full" && <Badge tone="success">Full tuition</Badge>}
          <DeadlineText date={opp.deadline} text={opp.deadlineText} />
          {opp.amount && <span className="text-xs text-muted">· {money({ ...opp.amount, period: opp.amount.period })}</span>}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-3 text-sm">
        {match && <EligibilityMeter score={match.eligibilityScore} />}
        <div className="flex items-center gap-1">
          <a href={opp.sourceUrl} target="_blank" rel="noopener noreferrer" className="rounded p-1.5 text-subtle hover:bg-surface hover:text-ink" title="Official source"><ExternalLink className="h-4 w-4" /></a>
          {match?.status !== "shortlisted" && <Button size="sm" variant="ghost" loading={shortlist.isPending} onClick={() => shortlist.mutate()} title="Shortlist"><Bookmark className="h-4 w-4" /></Button>}
          {match && <Button size="sm" variant="ghost" loading={dismiss.isPending} onClick={() => dismiss.mutate()} title="Dismiss"><X className="h-4 w-4" /></Button>}
        </div>
      </div>
    </li>
  );
}
