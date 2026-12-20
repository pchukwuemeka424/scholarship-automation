import type { ScopedProfile } from '../privacy/permission-gateway.service';

export type CvMode = 'general' | 'scholarship' | 'phd' | 'research_grant';

export interface RenderedCv {
  markdown: string;
  traceability: { claim: string; evidenceCollection: string; evidenceId: string }[];
}

const range = (r: any) => {
  const end = r.isOngoing ? 'Present' : (r.endDate ?? '');
  return [r.startDate, end].filter(Boolean).join(' – ');
};

/**
 * Render an academic CV deterministically from APPROVED records only. Every line is traceable
 * to a stored record, so nothing can be fabricated.
 */
export function renderAcademicCv(p: ScopedProfile, mode: CvMode): RenderedCv {
  const trace: RenderedCv['traceability'] = [];
  const lines: string[] = [];
  const t = (claim: string, collection: string, id: string) => {
    trace.push({ claim: claim.slice(0, 200), evidenceCollection: collection, evidenceId: String(id) });
    return claim;
  };

  if (p.personal?.fullName) lines.push(`# ${p.personal.fullName}`);
  if (p.personal?.email) lines.push(p.personal.email);
  if (p.personal?.summary) lines.push('', '## Profile', p.personal.summary);

  const sections: Record<string, () => void> = {
    education: () => {
      if (!p.education?.length) return;
      lines.push('', '## Education');
      for (const e of p.education) {
        const result = e.classification ?? (e.gpa?.value != null ? `GPA ${e.gpa.value}${e.gpa.scale ? `/${e.gpa.scale}` : ''}` : '');
        lines.push(t(`**${e.degreeName ?? e.degreeLevel ?? 'Qualification'}${e.subject && !String(e.degreeName ?? '').includes(e.subject) ? `, ${e.subject}` : ''}** — ${[e.institution, e.country].filter(Boolean).join(', ')}${range(e) ? ` (${range(e)})` : ''}${e.isOngoing ? ' — in progress' : ''}`, 'education_history', e._id));
        if (result) lines.push(t(`  - Result: ${result}`, 'education_history', e._id));
        if (e.thesisTitle) lines.push(t(`  - Thesis: ${e.thesisTitle}`, 'education_history', e._id));
      }
    },
    research: () => {
      if (!p.researchExperience?.length && !p.researchInterests?.length) return;
      lines.push('', '## Research Experience');
      if (p.researchInterests?.length) lines.push(`*Research interests:* ${p.researchInterests.map((r: any) => t(r.topic, 'research_interests', r._id)).join('; ')}`, '');
      for (const r of p.researchExperience ?? []) {
        lines.push(t(`**${r.title ?? 'Research project'}**${r.role ? `, ${r.role}` : ''}${r.institution ? ` — ${r.institution}` : ''}${range(r) ? ` (${range(r)})` : ''}`, 'research_experience', r._id));
        for (const x of [...(r.responsibilities ?? []), ...(r.achievements ?? [])]) lines.push(t(`  - ${x}`, 'research_experience', r._id));
        if (r.methodologies?.length) lines.push(t(`  - Methods: ${r.methodologies.join(', ')}`, 'research_experience', r._id));
      }
    },
    publications: () => {
      if (!p.publications?.length) return;
      lines.push('', '## Publications');
      p.publications.forEach((x: any, i: number) => {
        const status = x.publicationStatus && x.publicationStatus !== 'published' ? ` (${x.publicationStatus.replace('_', ' ')})` : '';
        const year = x.publicationDate ? String(x.publicationDate).slice(0, 4) : '';
        const parts = [
          x.authors?.length ? `${x.authors.join(', ')}${year ? ` (${year})` : ''}.` : year ? `(${year}).` : '',
          `${String(x.title).replace(/\.$/, '')}.`,
          x.venue ? `*${x.venue}*.` : '',
          status.trim(),
          x.doi ? `https://doi.org/${x.doi}` : '',
        ].filter(Boolean);
        lines.push(t(`${i + 1}. ${parts.join(' ')}`, 'publications', x._id));
      });
    },
    employment: () => {
      if (!p.employment?.length) return;
      lines.push('', '## Professional Experience');
      for (const e of p.employment) {
        lines.push(t(`**${e.title ?? 'Role'}** — ${e.employer ?? ''}${e.location ? `, ${e.location}` : ''}${range(e) ? ` (${range(e)})` : ''}`, 'employment_history', e._id));
        for (const x of [...(e.responsibilities ?? []), ...(e.achievements ?? [])].slice(0, 6)) lines.push(t(`  - ${x}`, 'employment_history', e._id));
      }
    },
    awards: () => {
      if (!p.awards?.length) return;
      lines.push('', mode === 'research_grant' ? '## Grants, Fellowships and Awards' : '## Awards and Scholarships');
      for (const a of p.awards) lines.push(t(`- ${a.title}${a.issuer ? `, ${a.issuer}` : ''}${a.date ? ` (${a.date})` : ''}${a.amount?.value ? ` — ${a.amount.currency ?? ''} ${a.amount.value.toLocaleString()}` : ''}`, 'awards', a._id));
    },
    leadership: () => {
      const lead = p.leadership ?? [];
      if (!lead.length) return;
      const teaching = lead.filter((l: any) => l.kind !== 'leadership');
      const leading = lead.filter((l: any) => l.kind === 'leadership');
      if (teaching.length) {
        lines.push('', '## Teaching and Mentoring');
        for (const l of teaching) lines.push(t(`- ${l.role ?? ''}${l.organisation ? `, ${l.organisation}` : ''}${range(l) ? ` (${range(l)})` : ''}${l.description ? ` — ${l.description}` : ''}`, 'leadership_experience', l._id));
      }
      if (leading.length) {
        lines.push('', '## Leadership');
        for (const l of leading) lines.push(t(`- ${l.role ?? ''}${l.organisation ? `, ${l.organisation}` : ''}${range(l) ? ` (${range(l)})` : ''}${l.description ? ` — ${l.description}` : ''}`, 'leadership_experience', l._id));
      }
    },
    volunteering: () => {
      if (!p.volunteering?.length) return;
      lines.push('', '## Volunteering and Community Engagement');
      for (const v of p.volunteering) lines.push(t(`- ${v.role ?? ''}${v.organisation ? `, ${v.organisation}` : ''}${range(v) ? ` (${range(v)})` : ''}${v.description ? ` — ${v.description}` : ''}`, 'volunteering_experience', v._id));
    },
    certifications: () => {
      if (!p.certifications?.length) return;
      lines.push('', '## Certifications and Memberships');
      for (const c of p.certifications) lines.push(t(`- ${c.name}${c.issuer ? `, ${c.issuer}` : ''}${c.issuedDate ? ` (${c.issuedDate})` : ''}`, 'certifications', c._id));
    },
    skills: () => {
      if (!p.skills?.length) return;
      lines.push('', '## Skills');
      const groups = new Map<string, any[]>();
      for (const s of p.skills) groups.set(s.category ?? 'other', [...(groups.get(s.category ?? 'other') ?? []), s]);
      for (const [cat, items] of groups) lines.push(`- *${cat[0].toUpperCase()}${cat.slice(1)}:* ${items.map((s) => t(`${s.name}${s.proficiency ? ` (${s.proficiency})` : ''}`, 'skills', s._id)).join(', ')}`);
    },
  };

  const order: Record<CvMode, string[]> = {
    general: ['education', 'employment', 'research', 'publications', 'awards', 'leadership', 'volunteering', 'certifications', 'skills'],
    scholarship: ['education', 'awards', 'leadership', 'volunteering', 'employment', 'research', 'publications', 'certifications', 'skills'],
    phd: ['education', 'research', 'publications', 'awards', 'leadership', 'employment', 'certifications', 'skills', 'volunteering'],
    research_grant: ['research', 'publications', 'awards', 'education', 'employment', 'leadership', 'certifications', 'skills'],
  };
  for (const s of order[mode]) sections[s]();
  return { markdown: lines.join('\n'), traceability: trace };
}
