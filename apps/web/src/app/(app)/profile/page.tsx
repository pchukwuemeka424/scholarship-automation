"use client";

import { CheckCircle2, Pencil, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { RecordEditor, recordSubtitle, recordTitle, SECTION_LABELS, SECTIONS, type ProfileRecord, type Section } from "@/components/records";
import { Badge, Button, Card, CardBody, CardHeader, Dialog, Field, Input, PageHeader, Progress, QueryState, Select, Textarea } from "@/components/ui";
import { api } from "@/lib/api";
import { useAction, useApi } from "@/lib/hooks";
import { cn, humanize } from "@/lib/utils";

type PFact = { value?: string | null; provenance?: { source?: string; userConfirmed?: boolean } } | undefined;
type ProfileResponse = {
  profile: {
    fullName?: PFact; email?: PFact; summary?: PFact; nationality?: PFact; countryOfResidence?: PFact; dateOfBirth?: PFact;
    goals?: { targetDegreeLevels?: string[]; targetCountries?: string[]; targetDisciplines?: string[]; startYear?: number | null; estimatedAnnualCost?: { amount: number; currency: string } | null };
    financial?: { needsFinancialSupport?: boolean | null; annualBudget?: { amount: number; currency: string } | null };
    orcidId?: string | null;
    externalProfiles?: { googleScholarUrl?: string | null; researchGateUrl?: string | null; websiteUrl?: string | null };
    status?: string;
    profileVersion?: number;
  } | null;
  sections: Record<Section, ProfileRecord[]>;
  completeness: { score: number; items: { key: string; label: string; achieved: number; hint?: string }[] };
};

const LEVELS = ["undergraduate", "masters", "phd", "postdoc", "researcher", "faculty", "professional"];
const splitList = (s: string) => s.split(/[,\n]/).map((x) => x.trim()).filter(Boolean);

export default function ProfilePage() {
  const { data, isPending, error } = useApi<ProfileResponse>("/profile");
  const [editPersonal, setEditPersonal] = useState(false);
  const [editGoals, setEditGoals] = useState(false);
  const [editor, setEditor] = useState<{ section: Section; record: ProfileRecord | null } | null>(null);

  const save = useAction(
    ({ section, id, patch }: { section: Section; id?: string; patch: Record<string, unknown> }) =>
      id ? api.patch(`/profile/records/${section}/${id}`, patch) : api.post(`/profile/records/${section}`, patch),
    { success: "Saved to your profile", onSuccess: () => setEditor(null) },
  );
  const remove = useAction(({ section, id }: { section: Section; id: string }) => api.del(`/profile/records/${section}/${id}`), { success: "Removed" });

  const p = data?.profile;

  return (
    <div>
      <PageHeader title="Academic profile" description="Your confirmed profile is the single source of truth for matching and every document ScholarPilot prepares. Nothing here is invented." />
      <QueryState isPending={isPending} error={error}>
        {data && (
          <div className="grid gap-6 lg:grid-cols-[1fr_300px]">
            <div className="space-y-6">
              <Card>
                <CardHeader title="Personal details" action={<Button size="sm" variant="outline" onClick={() => setEditPersonal(true)}><Pencil className="h-4 w-4" /> Edit</Button>} />
                <CardBody className="grid gap-4 text-sm sm:grid-cols-2">
                  <Fact label="Full name" fact={p?.fullName} />
                  <Fact label="Email" fact={p?.email} />
                  <Fact label="Nationality" fact={p?.nationality} important />
                  <Fact label="Country of residence" fact={p?.countryOfResidence} important />
                  <Fact label="Date of birth" fact={p?.dateOfBirth} />
                  <div className="sm:col-span-2"><Fact label="Summary" fact={p?.summary} /></div>
                </CardBody>
              </Card>

              <Card>
                <CardHeader title="Goals, finances & research identity" action={<Button size="sm" variant="outline" onClick={() => setEditGoals(true)}><Pencil className="h-4 w-4" /> Edit</Button>} />
                <CardBody className="grid gap-4 text-sm sm:grid-cols-2">
                  <Plain label="Target levels" value={p?.goals?.targetDegreeLevels?.map(humanize).join(", ")} />
                  <Plain label="Target countries" value={p?.goals?.targetCountries?.join(", ")} />
                  <Plain label="Disciplines" value={p?.goals?.targetDisciplines?.join(", ")} />
                  <Plain label="Start year" value={p?.goals?.startYear?.toString()} />
                  <Plain label="Estimated annual cost" value={p?.goals?.estimatedAnnualCost?.amount != null ? `${p.goals.estimatedAnnualCost.currency ?? ""} ${p.goals.estimatedAnnualCost.amount.toLocaleString()}`.trim() : undefined} />
                  <Plain label="Needs financial support" value={p?.financial?.needsFinancialSupport == null ? undefined : p.financial.needsFinancialSupport ? "Yes" : "No"} />
                  <Plain label="ORCID iD" value={p?.orcidId ?? undefined} />
                  <Plain label="Google Scholar" value={p?.externalProfiles?.googleScholarUrl ?? undefined} />
                </CardBody>
              </Card>

              {SECTIONS.map((section) => (
                <Card key={section}>
                  <CardHeader
                    title={SECTION_LABELS[section]}
                    description={`${data.sections[section]?.length ?? 0} item${data.sections[section]?.length === 1 ? "" : "s"}`}
                    action={<Button size="sm" variant="ghost" onClick={() => setEditor({ section, record: null })}><Plus className="h-4 w-4" /> Add</Button>}
                  />
                  {data.sections[section]?.length ? (
                    <ul className="divide-y divide-line">
                      {data.sections[section].map((r) => (
                        <li key={r._id} className="flex items-start justify-between gap-4 px-5 py-3">
                          <div className="min-w-0">
                            <p className="text-sm font-medium text-ink">{recordTitle(section, r)}</p>
                            <p className="mt-0.5 text-xs text-muted">{recordSubtitle(section, r)}</p>
                            <div className="mt-1 flex gap-1.5">
                              {r.status === "pending_review" && <Badge tone="warning">Awaiting your review</Badge>}
                              {r.provenance?.source && r.provenance.source !== "user" && <Badge>{r.provenance.source === "cv" ? "From CV" : `From ${r.provenance.source.toUpperCase()}`}</Badge>}
                              {r.doiVerified && <Badge tone="success">DOI verified</Badge>}
                            </div>
                          </div>
                          <div className="flex shrink-0 gap-1">
                            {r.status === "pending_review" && (
                              <Button size="sm" variant="outline" loading={save.isPending} onClick={() => save.mutate({ section, id: r._id, patch: {} })}>
                                Approve
                              </Button>
                            )}
                            <Button size="icon" variant="ghost" aria-label="Edit" onClick={() => setEditor({ section, record: r })}><Pencil className="h-4 w-4" /></Button>
                            <Button size="icon" variant="ghost" aria-label="Delete" onClick={() => confirm(`Remove "${recordTitle(section, r)}" from your profile?`) && remove.mutate({ section, id: r._id! })}><Trash2 className="h-4 w-4" /></Button>
                          </div>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="px-5 py-4 text-sm text-subtle">Nothing recorded yet.</p>
                  )}
                </Card>
              ))}
            </div>

            <aside className="space-y-6">
              <Card className="lg:sticky lg:top-20">
                <CardHeader title="Completeness" description="Presence and clarity of information — not competitiveness." />
                <CardBody>
                  <p className="mb-2 text-3xl font-semibold text-navy-900">{data.completeness.score}%</p>
                  <Progress value={data.completeness.score} />
                  <ul className="mt-4 space-y-2 text-sm">
                    {data.completeness.items.map((i) => (
                      <li key={i.key} className="flex items-start gap-2">
                        <CheckCircle2 className={cn("mt-0.5 h-4 w-4 shrink-0", i.achieved >= 1 ? "text-success" : i.achieved > 0 ? "text-warning" : "text-slate-300")} />
                        <span>
                          <span className={i.achieved >= 1 ? "text-ink" : "text-muted"}>{i.label}</span>
                          {i.achieved < 1 && i.hint && <span className="block text-xs text-subtle">{i.hint}</span>}
                        </span>
                      </li>
                    ))}
                  </ul>
                </CardBody>
              </Card>
            </aside>
          </div>
        )}
      </QueryState>

      {editor && (
        <RecordEditor
          open
          section={editor.section}
          record={editor.record}
          saving={save.isPending}
          onClose={() => setEditor(null)}
          onSave={(patch) => (Object.keys(patch).length ? save.mutate({ section: editor.section, id: editor.record?._id, patch }) : setEditor(null))}
        />
      )}
      {editPersonal && p !== undefined && <PersonalDialog profile={p} onClose={() => setEditPersonal(false)} />}
      {editGoals && p !== undefined && <GoalsDialog profile={p} onClose={() => setEditGoals(false)} />}
    </div>
  );
}

function Fact({ label, fact, important }: { label: string; fact?: PFact; important?: boolean }) {
  return (
    <div>
      <p className="text-xs font-medium uppercase tracking-wide text-subtle">{label}</p>
      {fact?.value ? (
        <p className="mt-0.5 whitespace-pre-line text-ink">{fact.value}</p>
      ) : (
        <p className={cn("mt-0.5", important ? "text-warning" : "text-subtle")}>{important ? "Not provided — affects eligibility" : "Not provided"}</p>
      )}
    </div>
  );
}

function Plain({ label, value }: { label: string; value?: string }) {
  return (
    <div className="min-w-0">
      <p className="text-xs font-medium uppercase tracking-wide text-subtle">{label}</p>
      <p className={cn("mt-0.5 truncate", value ? "text-ink" : "text-subtle")}>{value || "—"}</p>
    </div>
  );
}

function PersonalDialog({ profile, onClose }: { profile: ProfileResponse["profile"]; onClose: () => void }) {
  const [v, setV] = useState({
    fullName: profile?.fullName?.value ?? "",
    email: profile?.email?.value ?? "",
    nationality: profile?.nationality?.value ?? "",
    countryOfResidence: profile?.countryOfResidence?.value ?? "",
    dateOfBirth: profile?.dateOfBirth?.value ?? "",
    summary: profile?.summary?.value ?? "",
  });
  const save = useAction(
    () => api.patch("/profile", { personal: Object.fromEntries(Object.entries(v).map(([k, val]) => [k, val.trim() || null])) }),
    { success: "Personal details saved", onSuccess: onClose },
  );
  const set = (k: keyof typeof v) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setV({ ...v, [k]: e.target.value });
  return (
    <Dialog open onClose={onClose} title="Edit personal details" wide footer={<><Button variant="outline" onClick={onClose}>Cancel</Button><Button loading={save.isPending} onClick={() => save.mutate()}>Save</Button></>}>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Full name"><Input value={v.fullName} onChange={set("fullName")} /></Field>
        <Field label="Email"><Input type="email" value={v.email} onChange={set("email")} /></Field>
        <Field label="Nationality" hint="List all citizenships, comma separated"><Input value={v.nationality} onChange={set("nationality")} /></Field>
        <Field label="Country of residence"><Input value={v.countryOfResidence} onChange={set("countryOfResidence")} /></Field>
        <Field label="Date of birth" hint="Only needed for age-limited funding"><Input type="date" value={v.dateOfBirth} onChange={set("dateOfBirth")} /></Field>
        <div className="sm:col-span-2"><Field label="Summary"><Textarea rows={4} value={v.summary} onChange={set("summary")} /></Field></div>
      </div>
    </Dialog>
  );
}

function GoalsDialog({ profile, onClose }: { profile: ProfileResponse["profile"]; onClose: () => void }) {
  const g = profile?.goals ?? {};
  const [levels, setLevels] = useState<string[]>(g.targetDegreeLevels ?? []);
  const [countries, setCountries] = useState((g.targetCountries ?? []).join(", "));
  const [disciplines, setDisciplines] = useState((g.targetDisciplines ?? []).join(", "));
  const [startYear, setStartYear] = useState(g.startYear?.toString() ?? "");
  const [cost, setCost] = useState(g.estimatedAnnualCost?.amount?.toString() ?? "");
  const [currency, setCurrency] = useState(g.estimatedAnnualCost?.currency ?? profile?.financial?.annualBudget?.currency ?? "GBP");
  const [needs, setNeeds] = useState(profile?.financial?.needsFinancialSupport == null ? "" : String(profile.financial.needsFinancialSupport));
  const [orcid, setOrcid] = useState(profile?.orcidId ?? "");
  const [scholar, setScholar] = useState(profile?.externalProfiles?.googleScholarUrl ?? "");
  const [rg, setRg] = useState(profile?.externalProfiles?.researchGateUrl ?? "");
  const [web, setWeb] = useState(profile?.externalProfiles?.websiteUrl ?? "");

  const save = useAction(
    () =>
      api.patch("/profile", {
        goals: {
          targetDegreeLevels: levels,
          targetCountries: splitList(countries),
          targetDisciplines: splitList(disciplines),
          startYear: startYear ? Number(startYear) : null,
          estimatedAnnualCost: cost ? { amount: Number(cost), currency: currency.toUpperCase() } : null,
        },
        financial: { needsFinancialSupport: needs === "" ? null : needs === "true" },
        orcidId: orcid.trim() || null,
        externalProfiles: { googleScholarUrl: scholar.trim() || null, researchGateUrl: rg.trim() || null, websiteUrl: web.trim() || null },
      }),
    { success: "Goals saved — matches will refresh", onSuccess: onClose },
  );

  return (
    <Dialog open onClose={onClose} title="Goals, finances & research identity" wide footer={<><Button variant="outline" onClick={onClose}>Cancel</Button><Button loading={save.isPending} onClick={() => save.mutate()}>Save</Button></>}>
      <div className="space-y-4">
        <Field label="Target levels">
          <div className="flex flex-wrap gap-2">
            {LEVELS.map((l) => (
              <button key={l} type="button" onClick={() => setLevels((s) => (s.includes(l) ? s.filter((x) => x !== l) : [...s, l]))} className={cn("rounded-full border px-3 py-1 text-sm", levels.includes(l) ? "border-brand-600 bg-brand-50 text-brand-700" : "border-line text-muted")}>
                {humanize(l)}
              </button>
            ))}
          </div>
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Target countries" hint="Comma separated"><Input value={countries} onChange={(e) => setCountries(e.target.value)} /></Field>
          <Field label="Disciplines" hint="Comma separated"><Input value={disciplines} onChange={(e) => setDisciplines(e.target.value)} /></Field>
          <Field label="Intended start year"><Input type="number" min={2020} max={2040} value={startYear} onChange={(e) => setStartYear(e.target.value)} /></Field>
          <Field label="Needs financial support">
            <Select value={needs} onChange={(e) => setNeeds(e.target.value)}>
              <option value="">Prefer not to say</option>
              <option value="true">Yes</option>
              <option value="false">No</option>
            </Select>
          </Field>
          <Field label="Estimated annual cost (tuition + living)">
            <div className="flex gap-2">
              <Input className="w-24" maxLength={3} value={currency} onChange={(e) => setCurrency(e.target.value)} />
              <Input type="number" min={0} value={cost} onChange={(e) => setCost(e.target.value)} />
            </div>
          </Field>
          <Field label="ORCID iD" hint="0000-0000-0000-0000"><Input value={orcid} onChange={(e) => setOrcid(e.target.value)} /></Field>
          <Field label="Google Scholar URL"><Input value={scholar} onChange={(e) => setScholar(e.target.value)} /></Field>
          <Field label="ResearchGate URL"><Input value={rg} onChange={(e) => setRg(e.target.value)} /></Field>
          <Field label="Personal website"><Input value={web} onChange={(e) => setWeb(e.target.value)} /></Field>
        </div>
      </div>
    </Dialog>
  );
}
