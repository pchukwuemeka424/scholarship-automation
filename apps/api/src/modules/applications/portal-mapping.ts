import type { ScopedProfile } from '../privacy/permission-gateway.service';

export interface PortalField {
  selector: string;
  label: string;
  type: string;
  required: boolean;
  options?: string[];
}

export interface MappedField extends PortalField {
  mappedFrom?: string;
  value?: string;
  sensitive: boolean;
  filled: boolean;
}

/** Fields the agent must never fill: legal declarations, identity documents, financial data, credentials, signatures, referees. */
const SENSITIVE = /passport|national (id|identity)|identity (card|number)|\bssn\b|social security|tax (id|number)|bank|iban|sort code|account number|income|salary|financial|signature|sign here|declar|certify|attest|i agree|consent|terms|password|security question|referee|recommender|criminal|disability|medical|ethnic|religio|gender|sexual/i;

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

export interface MappingSources {
  profile: ScopedProfile;
  answers: { question: string; answer?: string | null; status?: string }[];
  documents: { type: string; content: string }[];
}

function latest<T extends { startDate?: string; isOngoing?: boolean }>(xs: T[] = []): T | undefined {
  return [...xs].sort((a, b) => (b.isOngoing ? 1 : 0) - (a.isOngoing ? 1 : 0) || String(b.startDate ?? '').localeCompare(String(a.startDate ?? '')))[0];
}

export function mapPortalFields(fields: PortalField[], src: MappingSources): MappedField[] {
  const p = src.profile;
  const name = p.personal?.fullName?.trim() ?? '';
  const parts = name.split(/\s+/);
  const edu = latest(p.education as any[]) as any;
  const rules: { test: RegExp; from: string; value: () => string | undefined }[] = [
    { test: /^(first|given|fore) ?name/, from: 'personal.fullName (given)', value: () => (parts.length > 1 ? parts.slice(0, -1).join(' ') : undefined) },
    { test: /^(last|family|sur) ?name|^surname/, from: 'personal.fullName (family)', value: () => (parts.length > 1 ? parts[parts.length - 1] : undefined) },
    { test: /^(full |applicant |candidate |customer |your )?name$/, from: 'personal.fullName', value: () => name || undefined },
    { test: /e ?mail/, from: 'personal.email', value: () => p.personal?.email },
    { test: /nationality|citizenship/, from: 'personal.nationality', value: () => p.personal?.nationality },
    { test: /country of residence|residen/, from: 'personal.countryOfResidence', value: () => p.personal?.countryOfResidence },
    { test: /date of birth|birth ?date|\bdob\b/, from: 'personal.dateOfBirth', value: () => p.personal?.dateOfBirth },
    { test: /orcid/, from: 'orcidId', value: () => p.orcidId },
    { test: /university|institution|school|college/, from: 'education.institution', value: () => edu?.institution },
    { test: /degree( title| name)?$|qualification/, from: 'education.degreeName', value: () => edu?.degreeName },
    { test: /subject|field of study|discipline|major/, from: 'education.subject', value: () => edu?.subject },
    { test: /\bgpa\b|grade point|cgpa/, from: 'education.gpa', value: () => edu?.gpa?.raw ?? (edu?.gpa?.value != null ? String(edu.gpa.value) : undefined) },
    { test: /classification|final grade/, from: 'education.classification', value: () => edu?.classification },
    { test: /research (interest|area|topic)/, from: 'researchInterests', value: () => (p.researchInterests ?? []).map((r: any) => r.topic).join(', ') || undefined },
  ];
  const docPatterns: [RegExp, string][] = [
    [/personal statement/, 'personal_statement'],
    [/statement of purpose/, 'statement_of_purpose'],
    [/motivation/, 'motivation_letter'],
    [/research proposal|research plan|project (description|proposal)/, 'research_proposal'],
    [/cover letter/, 'cover_letter'],
    [/leadership/, 'leadership_statement'],
    [/impact/, 'research_impact_statement'],
    [/\bcv\b|curriculum vitae|resume/, 'academic_cv'],
    [/essay/, 'scholarship_essay'],
  ];

  return fields.map((f) => {
    const label = norm(f.label);
    const out: MappedField = { ...f, sensitive: SENSITIVE.test(f.label) || f.type === 'password', filled: false };
    if (out.sensitive || ['hidden', 'submit', 'button'].includes(f.type)) return out;

    if (f.type === 'textarea' || f.type === 'file') {
      const ans = src.answers.find((a) => a.status === 'approved' && a.answer && (norm(a.question).includes(label) || (label.length > 15 && label.includes(norm(a.question).slice(0, 40)))));
      if (ans && f.type === 'textarea') return { ...out, mappedFrom: `answer: ${ans.question.slice(0, 80)}`, value: ans.answer! };
      for (const [re, type] of docPatterns) {
        if (re.test(label)) {
          const doc = src.documents.find((d) => d.type === type);
          if (doc) return { ...out, mappedFrom: `document: ${type}`, value: f.type === 'file' ? `document:${type}` : doc.content };
        }
      }
      return out;
    }

    for (const r of rules) {
      if (!r.test.test(label)) continue;
      let value = r.value();
      if (!value) return { ...out, mappedFrom: r.from };
      if (f.type === 'select' && f.options?.length) {
        const opt = f.options.find((o) => norm(o) === norm(value!)) ?? f.options.find((o) => norm(o).includes(norm(value!)) || norm(value!).includes(norm(o)));
        if (!opt) return { ...out, mappedFrom: r.from };
        value = opt;
      }
      if (f.type === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(value)) return { ...out, mappedFrom: r.from };
      return { ...out, mappedFrom: r.from, value };
    }
    return out;
  });
}

const CAPTCHA_SELECTORS = ['iframe[src*="recaptcha"]', 'iframe[src*="hcaptcha"]', 'iframe[src*="challenges.cloudflare.com"]', '.g-recaptcha', '.h-captcha', '[data-sitekey]', '#cf-challenge-running'];
export const BLOCKER_PROBES: { selector: string; blocker: string }[] = [
  ...CAPTCHA_SELECTORS.map((selector) => ({ selector, blocker: 'CAPTCHA detected: completing it requires you' })),
  { selector: 'input[type="password"]', blocker: 'Login required: ScholarPilot never stores portal passwords, so sign-in must be done by you' },
  { selector: 'input[autocomplete="one-time-code"]', blocker: 'Multi-factor authentication required' },
];

export function hostAllowed(host: string, allowed: string[]): boolean {
  const h = host.toLowerCase();
  return allowed.some((d) => {
    const dom = d.trim().toLowerCase().replace(/^\*\./, '');
    return dom && (h === dom || h.endsWith(`.${dom}`));
  });
}

export function guidedSteps(portalUrl: string, fields: MappedField[], blockers: string[]): string[] {
  const steps = [`Open the official portal: ${portalUrl}`];
  if (blockers.some((b) => b.startsWith('Login'))) steps.push('Sign in with your own portal account (ScholarPilot does not store portal credentials).');
  if (blockers.some((b) => b.startsWith('CAPTCHA'))) steps.push('Complete the CAPTCHA challenge.');
  for (const f of fields) {
    if (f.sensitive) steps.push(`"${f.label}": complete this yourself (sensitive or legal field).`);
    else if (f.value && f.type !== 'file') steps.push(`"${f.label}": ${f.value.length > 120 ? `paste your approved ${f.mappedFrom}` : f.value}`);
    else if (f.value) steps.push(`"${f.label}": upload the PDF of your approved ${f.value.replace('document:', '').replace(/_/g, ' ')}`);
    else if (f.required) steps.push(`"${f.label}": required, but no approved information is available. Add it to your profile or complete it manually.`);
  }
  steps.push('Review every page carefully, then submit and record the confirmation reference in ScholarPilot.');
  return steps;
}
