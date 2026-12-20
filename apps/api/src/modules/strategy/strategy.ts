export interface StrategyOpportunity {
  id: string;
  title: string;
  organisationName?: string;
  fundingTypes?: string[];
  tuitionCoverage?: string;
  amount?: { min?: number; max?: number; currency?: string; period?: string };
  livingStipend?: { min?: number; max?: number; currency?: string; period?: string };
  stacking?: { policy?: string; text?: string };
  eligibilityOutcome?: string;
  relevance?: number;
  deadline?: Date | string | null;
}

export interface FundingPackage {
  label: string;
  opportunityIds: string[];
  coverage: { tuition: string; annualStipend: number; total: number; currency: string };
  remainingGap: number | null;
  compatibility: 'compatible' | 'verify_with_funders' | 'conflicting';
  notes: string[];
}

export interface StrategyResult {
  packages: FundingPackage[];
  conflicts: { opportunityIds: string[]; reason: string }[];
  alternatives: { opportunityId: string; title: string; reason: string }[];
  assumptions: string[];
}

/** Annualised value in the opportunity's own currency. Returns null when the amount is not stated. */
export function annualValue(o: StrategyOpportunity, years: number): { value: number; currency: string; basis: string } | null {
  const pick = (m?: StrategyOpportunity['amount']) => (m ? (m.max ?? m.min) : undefined);
  const stipend = o.livingStipend;
  const sv = pick(stipend);
  if (sv && stipend?.currency) {
    const v = stipend.period === 'monthly' ? sv * 12 : stipend.period === 'total' ? sv / years : sv;
    return { value: v, currency: stipend.currency, basis: `stipend (${stipend.period ?? 'period unknown'})` };
  }
  const av = pick(o.amount);
  if (av && o.amount?.currency) {
    const p = o.amount.period;
    const v = p === 'monthly' ? av * 12 : p === 'total' || p === 'one_off' ? av / years : av;
    return { value: v, currency: o.amount.currency, basis: `award amount (${p ?? 'period unknown'})` };
  }
  return null;
}

function pairCompatibility(a: StrategyOpportunity, b: StrategyOpportunity): { status: FundingPackage['compatibility']; reason?: string } {
  const pa = a.stacking?.policy ?? 'unknown';
  const pb = b.stacking?.policy ?? 'unknown';
  if (pa === 'not_allowed' || pb === 'not_allowed') {
    const who = pa === 'not_allowed' ? a : b;
    return { status: 'conflicting', reason: `"${who.title}" states it cannot be held with other awards${who.stacking?.text ? `: ${who.stacking.text}` : ''}` };
  }
  if (a.tuitionCoverage === 'full' && b.tuitionCoverage === 'full') {
    return { status: 'conflicting', reason: `Both "${a.title}" and "${b.title}" cover full tuition; funders rarely allow duplicate fee funding` };
  }
  if (a.organisationName && a.organisationName === b.organisationName) {
    return { status: 'verify_with_funders', reason: `Both are offered by ${a.organisationName}; awards from the same funder are often mutually exclusive` };
  }
  if (pa === 'allowed' && pb === 'allowed') return { status: 'compatible' };
  return { status: 'verify_with_funders', reason: 'At least one funder does not state whether awards can be combined' };
}

/**
 * Builds candidate funding packages. Never assumes awards can be combined: anything not explicitly
 * permitted by both funders is marked "verify_with_funders".
 */
export function buildStrategy(opps: StrategyOpportunity[], target: { amount?: number; currency?: string; years: number }, alternativesPool: StrategyOpportunity[] = []): StrategyResult {
  const years = Math.max(1, target.years || 1);
  const packages: FundingPackage[] = [];
  const conflicts: StrategyResult['conflicts'] = [];
  const valued = opps.map((o) => ({ o, v: annualValue(o, years) }));

  const gapFor = (total: number, currency: string) => (target.amount && target.currency && target.currency === currency ? Math.max(0, target.amount - total) : null);

  for (const { o, v } of valued) {
    const full = o.tuitionCoverage === 'full' && Boolean(o.livingStipend?.max ?? o.livingStipend?.min);
    if (!v && o.tuitionCoverage !== 'full') continue;
    const currency = v?.currency ?? target.currency ?? 'unknown';
    const total = v?.value ?? 0;
    packages.push({
      label: full ? `Full funding: ${o.title}` : o.title,
      opportunityIds: [o.id],
      coverage: { tuition: o.tuitionCoverage ?? 'unknown', annualStipend: Math.round(total), total: Math.round(total * years), currency },
      remainingGap: o.tuitionCoverage === 'full' && target.amount ? gapFor(total, currency) : gapFor(total, currency),
      compatibility: 'compatible',
      notes: [v ? `Value from ${v.basis}` : 'Amount not stated by the funder', ...(o.eligibilityOutcome && o.eligibilityOutcome !== 'eligible' ? [`Eligibility: ${o.eligibilityOutcome.replace('_', ' ')}`] : [])],
    });
  }

  const fullyFunded = (o: StrategyOpportunity) => o.tuitionCoverage === 'full' && Boolean(o.livingStipend?.max ?? o.livingStipend?.min);
  const combinable = valued.filter(({ o, v }) => v && !fullyFunded(o));
  for (let i = 0; i < combinable.length; i++) {
    for (let j = i + 1; j < combinable.length; j++) {
      const a = combinable[i];
      const b = combinable[j];
      if (a.o.tuitionCoverage === 'full' && b.o.tuitionCoverage === 'full') continue;
      const comp = pairCompatibility(a.o, b.o);
      if (comp.status === 'conflicting') {
        conflicts.push({ opportunityIds: [a.o.id, b.o.id], reason: comp.reason! });
        continue;
      }
      if (a.v!.currency !== b.v!.currency) continue;
      const total = a.v!.value + b.v!.value;
      packages.push({
        label: `${a.o.title} + ${b.o.title}`,
        opportunityIds: [a.o.id, b.o.id],
        coverage: { tuition: a.o.tuitionCoverage === 'full' || b.o.tuitionCoverage === 'full' ? 'full' : a.o.tuitionCoverage === 'partial' || b.o.tuitionCoverage === 'partial' ? 'partial' : 'unknown', annualStipend: Math.round(total), total: Math.round(total * years), currency: a.v!.currency },
        remainingGap: gapFor(total, a.v!.currency),
        compatibility: comp.status,
        notes: comp.reason ? [comp.reason] : ['Both funders explicitly allow combination'],
      });
    }
  }
  const fulls = valued.filter(({ o }) => o.tuitionCoverage === 'full');
  for (let i = 0; i < fulls.length; i++) for (let j = i + 1; j < fulls.length; j++) conflicts.push({ opportunityIds: [fulls[i].o.id, fulls[j].o.id], reason: 'Two full-tuition awards: you would normally accept only one' });

  const rank = (p: FundingPackage) => (p.compatibility === 'conflicting' ? 2 : p.compatibility === 'verify_with_funders' ? 1 : 0) * 1e12 + (p.remainingGap ?? 1e11) - p.coverage.annualStipend / 1e6;
  packages.sort((a, b) => rank(a) - rank(b));

  const inPackages = new Set(opps.map((o) => o.id));
  const alternatives = alternativesPool
    .filter((o) => !inPackages.has(o.id))
    .filter((o) => (o.fundingTypes ?? []).some((t) => ['tuition_waiver', 'research_assistantship', 'teaching_assistantship', 'travel_grant', 'conference_grant', 'bursary'].includes(t)) || (o.relevance ?? 0) >= 70)
    .slice(0, 10)
    .map((o) => ({
      opportunityId: o.id,
      title: o.title,
      reason: (o.fundingTypes ?? []).includes('tuition_waiver') ? 'Tuition waiver that may complement a stipend-only award' : (o.fundingTypes ?? []).some((t) => t.endsWith('assistantship')) ? 'Assistantship providing income alongside study' : `Relevant ${o.eligibilityOutcome?.replace('_', ' ') ?? ''} opportunity not yet shortlisted`,
    }));

  const assumptions = [
    'Amounts are shown in each funder’s own currency; no currency conversion is applied.',
    'Awards are never assumed combinable; "verify with funders" means at least one funder does not state its stacking policy.',
    target.amount ? `Target annual cost: ${target.currency} ${target.amount.toLocaleString()} over ${years} year(s).` : 'No target cost set: add an estimated annual cost in your profile goals to calculate remaining gaps.',
    'Values are annualised from stated stipends or award amounts; one-off awards are spread across the study period.',
  ];
  return { packages: packages.slice(0, 25), conflicts, alternatives, assumptions };
}
