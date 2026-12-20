import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { Browser, BrowserContext, Page } from 'playwright';
import { z } from 'zod';
import { env } from '../../config/env';
import { Db } from '../../database/database.service';
import { oid } from '../../common/http';
import { AuditService } from '../audit/audit.service';
import { assertPublicUrl, FetchBlockedError } from '../funding/polite-fetch';
import { NotificationsService } from '../notifications/notifications.module';
import { AgentFatalError, AgentRegistry } from '../orchestrator/agent-registry';
import type { ScopedProfile } from '../privacy/permission-gateway.service';
import { StorageService } from '../storage/storage.service';
import { ApplicationsService } from './applications.service';
import { BLOCKER_PROBES, guidedSteps, hostAllowed, MappedField, mapPortalFields, PortalField } from './portal-mapping';

const SUBMIT_SELECTOR = 'form button[type="submit"], form input[type="submit"], form button:not([type])';
const SUBMIT_SCOPES = ['personal_information', 'academic_qualifications', 'applications'] as const;
const SUBMIT_OPTIONAL = ['research_interests', 'research_publications'] as const;

/** Runs inside the portal page. Kept as a string so server code is not compiled against DOM typings. */
const EXTRACT_FIELDS_SCRIPT = `(() => {
  const out = [];
  for (const el of document.querySelectorAll('input, select, textarea')) {
    const type = el.tagName === 'SELECT' ? 'select' : el.tagName === 'TEXTAREA' ? 'textarea' : (el.type || 'text').toLowerCase();
    if (['hidden', 'submit', 'button', 'image', 'reset'].includes(type)) continue;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') continue;
    const byFor = el.id ? document.querySelector('label[for="' + CSS.escape(el.id) + '"]')?.textContent : null;
    const wrap = el.closest('label')?.textContent;
    const labelledBy = (el.getAttribute('aria-labelledby') || '').split(' ').filter(Boolean).map((id) => document.getElementById(id)?.textContent || '').join(' ');
    const label = (byFor || el.getAttribute('aria-label') || labelledBy || wrap || el.placeholder || el.name || '').replace(/\\s+/g, ' ').trim().slice(0, 200);
    const selector = el.id ? '#' + CSS.escape(el.id) : el.name ? el.tagName.toLowerCase() + '[name="' + CSS.escape(el.name) + '"]' : '';
    if (!selector || !label) continue;
    out.push({ selector, label, type, required: el.required || el.getAttribute('aria-required') === 'true', options: el.tagName === 'SELECT' ? Array.from(el.options).map((o) => o.text.trim()).filter(Boolean) : undefined });
  }
  return out;
})()`;

function markdownToHtml(md: string): string {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const body = esc(md)
    .split(/\n{2,}/)
    .map((block) => {
      if (/^### /.test(block)) return `<h3>${block.slice(4)}</h3>`;
      if (/^## /.test(block)) return `<h2>${block.slice(3)}</h2>`;
      if (/^# /.test(block)) return `<h1>${block.slice(2)}</h1>`;
      if (/^[-*] /m.test(block)) return `<ul>${block.split('\n').map((l) => `<li>${l.replace(/^[-*] /, '')}</li>`).join('')}</ul>`;
      return `<p>${block.replace(/\n/g, '<br>')}</p>`;
    })
    .join('\n')
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\*(.+?)\*/g, '<em>$1</em>');
  return `<!doctype html><html><head><meta charset="utf-8"><style>body{font-family:Georgia,serif;font-size:11pt;line-height:1.45;color:#111;margin:0}h1{font-size:18pt;margin:0 0 6pt}h2{font-size:13pt;margin:14pt 0 4pt;border-bottom:1px solid #999}h3{font-size:11pt;margin:10pt 0 2pt}p{margin:0 0 6pt}ul{margin:0 0 6pt 16pt;padding:0}</style></head><body>${body}</body></html>`;
}

@Injectable()
export class SubmissionService implements OnModuleInit {
  private readonly logger = new Logger('SubmissionAgent');
  constructor(
    private readonly db: Db,
    private readonly registry: AgentRegistry,
    private readonly audit: AuditService,
    private readonly storage: StorageService,
    private readonly apps: ApplicationsService,
    private readonly notifications: NotificationsService,
  ) {}

  onModuleInit() {
    this.registry.register({
      name: 'application_submission',
      task: 'prepare',
      description: 'Analyses the official portal in an isolated browser, maps form fields to approved data, fills non-sensitive fields and captures screenshots. Never submits.',
      input: z.object({ applicationId: z.string() }),
      output: z.object({ summary: z.string(), submissionId: z.string(), mode: z.enum(['automated', 'guided']) }),
      scopes: [...SUBMIT_SCOPES],
      optionalScopes: [...SUBMIT_OPTIONAL],
      maxAttempts: 1,
      failureHandling: 'Portal errors produce a guided-submission checklist instead; nothing is submitted.',
      handler: async (ctx, input) => this.prepare(ctx.userId!, await ctx.profile(), input.applicationId),
    });
    this.registry.register({
      name: 'application_submission',
      task: 'submit',
      description: 'Performs the final submission only after explicit user approval of the exact content, then captures confirmation evidence.',
      input: z.object({ applicationId: z.string(), submissionId: z.string() }),
      output: z.object({ summary: z.string(), status: z.string(), reference: z.string().nullable() }),
      scopes: [...SUBMIT_SCOPES],
      optionalScopes: [...SUBMIT_OPTIONAL],
      maxAttempts: 1,
      failureHandling: 'Never retried automatically, to avoid duplicate submissions. Failures are recorded with screenshots and fall back to guided submission.',
      handler: async (ctx, input) => this.submit(ctx.userId!, await ctx.profile(), input.applicationId, input.submissionId),
    });
  }

  private allowedDomains() {
    return env().SUBMISSION_ALLOWED_DOMAINS.split(',').map((d) => d.trim()).filter(Boolean);
  }

  private async launch(): Promise<{ browser: Browser; context: BrowserContext }> {
    let chromium: typeof import('playwright').chromium;
    try {
      ({ chromium } = await import('playwright'));
    } catch {
      throw new AgentFatalError('Browser automation is unavailable: the playwright package is not installed on this server');
    }
    const browser = await chromium.launch({ headless: env().PLAYWRIGHT_HEADLESS });
    const context = await browser.newContext({ acceptDownloads: false, serviceWorkers: 'block', userAgent: undefined, viewport: { width: 1280, height: 1600 } });
    const allowed = this.allowedDomains();
    await context.route('**/*', async (route) => {
      const req = route.request();
      if (req.isNavigationRequest() && req.frame() === req.frame().page().mainFrame()) {
        const host = new URL(req.url()).hostname;
        if (!hostAllowed(host, allowed)) return route.abort('blockedbyclient');
      }
      return route.continue();
    });
    return { browser, context };
  }

  private async screenshot(page: Page, userId: string, submissionId: string, label: string) {
    const png = await page.screenshot({ fullPage: true });
    const key = `submissions/${userId}/${submissionId}/${Date.now()}-${label.replace(/\W+/g, '_')}.png`;
    await this.storage.put(key, png, 'image/png');
    return { storageKey: key, label, at: new Date() };
  }

  private async extractFields(page: Page): Promise<PortalField[]> {
    return (await page.evaluate(EXTRACT_FIELDS_SCRIPT)) as PortalField[];
  }

  private async renderPdf(context: BrowserContext, content: string): Promise<Buffer> {
    const page = await context.newPage();
    try {
      await page.setContent(markdownToHtml(content), { waitUntil: 'load' });
      return await page.pdf({ format: 'A4', margin: { top: '20mm', bottom: '20mm', left: '18mm', right: '18mm' } });
    } finally {
      await page.close();
    }
  }

  private async approvedSources(applicationId: string) {
    const docs = await this.db.applicationDocuments.find({ applicationId: oid(applicationId), status: 'approved' }).lean();
    const documents = (await Promise.all(docs.map(async (d) => ({ type: d.type, content: (await this.db.applicationVersions.findOne({ documentId: d._id, version: d.approvedVersion }).lean())?.content ?? '' })))).filter((d) => d.content);
    const answers = await this.db.applicationAnswers.find({ applicationId: oid(applicationId), status: 'approved' }).lean();
    return { documents, answers };
  }

  private async fill(page: Page, context: BrowserContext, fields: MappedField[], documents: { type: string; content: string }[]) {
    for (const f of fields) {
      if (f.sensitive || !f.value) continue;
      try {
        const loc = page.locator(f.selector).first();
        if (f.type === 'select') await loc.selectOption({ label: f.value });
        else if (f.type === 'checkbox' || f.type === 'radio') continue;
        else if (f.type === 'file') {
          const doc = documents.find((d) => `document:${d.type}` === f.value);
          if (!doc) continue;
          const pdf = await this.renderPdf(context, doc.content);
          await loc.setInputFiles({ name: `${doc.type}.pdf`, mimeType: 'application/pdf', buffer: pdf });
        } else await loc.fill(f.value);
        f.filled = true;
      } catch (e) {
        this.logger.warn(`Could not fill "${f.label}": ${(e as Error).message.split('\n')[0]}`);
      }
    }
  }

  private fieldsHash(fields: MappedField[]) {
    return createHash('sha256').update(JSON.stringify(fields.filter((f) => f.value && !f.sensitive).map((f) => [f.selector, f.value!.slice(0, 20000)]))).digest('hex');
  }

  async prepare(userId: string, profile: ScopedProfile, applicationId: string) {
    const app = await this.apps.owned(userId, applicationId);
    if (!['awaiting_approval', 'ready_for_submission', 'preparation_in_progress'].includes(app.status)) throw new AgentFatalError('Prepare the application documents before analysing the portal');
    if (!app.portalUrl) throw new AgentFatalError('No official application portal URL is recorded for this application');
    const perms = await this.db.aiPermissions.findOne({ userId: oid(userId) }).lean();
    const attempt = (await this.db.submissions.countDocuments({ applicationId: app._id })) + 1;
    const record = await this.db.submissions.create({ userId: oid(userId), applicationId: app._id, attempt, mode: 'guided', status: 'analysing', portalUrl: app.portalUrl, portalDomain: new URL(app.portalUrl).hostname });
    const submissionId = String(record._id);
    const blockers: string[] = [];
    const { documents, answers } = await this.approvedSources(applicationId);
    let fields: MappedField[] = [];

    const automationAllowed = perms?.automation?.browserAutomation === true;
    const domainAllowed = hostAllowed(record.portalDomain!, this.allowedDomains());
    if (!automationAllowed) blockers.push('Browser automation is disabled in your privacy settings');
    if (!domainAllowed) blockers.push(`${record.portalDomain} is not on the approved submission domain list (SUBMISSION_ALLOWED_DOMAINS)`);

    if (automationAllowed && domainAllowed) {
      let browser: Browser | undefined;
      try {
        await assertPublicUrl(app.portalUrl);
        const launched = await this.launch();
        browser = launched.browser;
        const page = await launched.context.newPage();
        await page.goto(app.portalUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 });
        await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => undefined);
        for (const probe of BLOCKER_PROBES) if ((await page.locator(probe.selector).count()) > 0 && !blockers.includes(probe.blocker)) blockers.push(probe.blocker);
        fields = mapPortalFields(await this.extractFields(page), { profile, answers, documents });
        if (!fields.length) blockers.push('No application form was found on this page; the portal may require navigation or sign-in first');
        if (!blockers.length) await this.fill(page, launched.context, fields, documents);
        record.screenshots.push((await this.screenshot(page, userId, submissionId, blockers.length ? 'portal' : 'filled-before-submit')) as any);
        if ((await page.locator(SUBMIT_SELECTOR).count()) === 0 && !blockers.length) blockers.push('No submit control found; multi-step portals must be completed in guided mode');
      } catch (e) {
        blockers.push(e instanceof FetchBlockedError ? e.message : `Portal could not be analysed: ${(e as Error).message.split('\n')[0]}`);
      } finally {
        await browser?.close().catch(() => undefined);
      }
    }

    const mode: 'guided' | 'automated' = blockers.length ? 'guided' : 'automated';
    const unmappedRequired = fields.filter((f) => f.required && !f.value && !f.sensitive);
    record.set({
      mode,
      status: mode === 'guided' ? 'guided' : 'awaiting_approval',
      blockers,
      fields: fields.map((f) => ({ selector: f.selector, label: f.label, type: f.type, required: f.required, mappedFrom: f.mappedFrom, value: f.sensitive ? undefined : f.value?.slice(0, 20000), filled: f.filled, sensitive: f.sensitive })),
      guidedSteps: guidedSteps(app.portalUrl, fields, blockers),
      idempotencyKey: undefined,
    });
    await record.save();
    await this.apps.event(userId, applicationId, 'submission_prepared', { data: { submissionId, mode, blockers, fieldsFilled: fields.filter((f) => f.filled).length, sensitiveFields: fields.filter((f) => f.sensitive).length } }, 'agent:application_submission');
    await this.audit.log({ userId, actor: 'agent:application_submission', action: 'submission.prepared', resource: 'submission_records', resourceId: submissionId, metadata: { mode, domain: record.portalDomain, blockers: blockers.length } });
    await this.notifications.notify(userId, { type: 'approval_required', title: mode === 'automated' ? 'Review the pre-filled application before submission' : 'Guided submission checklist ready', body: mode === 'automated' ? `${fields.filter((f) => f.filled).length} field(s) pre-filled. ${fields.filter((f) => f.sensitive).length} sensitive field(s) need you. Nothing has been submitted.` : blockers[0], link: `/applications/${applicationId}`, dedupeKey: `submission:${submissionId}` });
    return { summary: mode === 'automated' ? `Portal pre-filled (${fields.filter((f) => f.filled).length} fields, ${unmappedRequired.length} required field(s) unmapped); awaiting your approval` : `Guided submission: ${blockers[0]}`, submissionId, mode };
  }

  async submit(userId: string, profile: ScopedProfile, applicationId: string, submissionId: string) {
    const app = await this.apps.owned(userId, applicationId);
    if (app.status !== 'ready_for_submission') throw new AgentFatalError('Final approval is required before submission');
    if (!(await this.apps.hasValidFinalApproval(userId, applicationId))) throw new AgentFatalError('Your approved content has changed since approval; approve again');
    const contentHash = await this.apps.contentHash(applicationId);
    const idempotencyKey = `submit:${applicationId}:${contentHash}`;
    const already = await this.db.submissions.findOne({ idempotencyKey, status: 'submitted' }).lean();
    if (already) return { summary: 'Already submitted', status: 'submitted', reference: already.confirmationRef ?? null };
    const record = await this.db.submissions.findOneAndUpdate(
      { _id: oid(submissionId), userId: oid(userId), applicationId: app._id, status: 'awaiting_approval', mode: 'automated' },
      { $set: { status: 'submitting', approvedAt: new Date(), idempotencyKey } },
      { returnDocument: 'after' },
    );
    if (!record) throw new AgentFatalError('This submission is not awaiting approval (it may be guided-only or already in progress)');

    const { documents, answers } = await this.approvedSources(applicationId);
    let browser: Browser | undefined;
    try {
      await assertPublicUrl(record.portalUrl!);
      if (!hostAllowed(record.portalDomain!, this.allowedDomains())) throw new AgentFatalError('Portal domain is no longer on the approved list');
      const launched = await this.launch();
      browser = launched.browser;
      const page = await launched.context.newPage();
      await page.goto(record.portalUrl!, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => undefined);
      for (const probe of BLOCKER_PROBES) if ((await page.locator(probe.selector).count()) > 0) throw new AgentFatalError(probe.blocker);
      const fields = mapPortalFields(await this.extractFields(page), { profile, answers, documents });
      const preparedHash = this.fieldsHash(record.toObject().fields as MappedField[]);
      if (this.fieldsHash(fields) !== preparedHash) throw new AgentFatalError('The portal form or your data changed since you reviewed it; prepare the submission again');
      const sensitiveRequired = fields.filter((f) => f.sensitive && f.required);
      if (sensitiveRequired.length) throw new AgentFatalError(`The portal requires sensitive fields you must complete yourself: ${sensitiveRequired.map((f) => f.label).join(', ')}`);
      await this.fill(page, launched.context, fields, documents);
      record.screenshots.push((await this.screenshot(page, userId, submissionId, 'final-before-submit')) as any);
      const submit = page.locator(SUBMIT_SELECTOR).first();
      await Promise.all([page.waitForLoadState('domcontentloaded', { timeout: 30_000 }).catch(() => undefined), submit.click()]);
      await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => undefined);
      record.screenshots.push((await this.screenshot(page, userId, submissionId, 'after-submit')) as any);
      const text = (await page.locator('body').innerText().catch(() => '')).slice(0, 20000);
      const confirmed = /thank you|successfully submitted|application (has been )?(received|submitted)|confirmation/i.test(text);
      const reference = text.match(/(?:reference|application|confirmation)\s*(?:number|no\.?|id|code)?\s*[:#]?\s*([A-Z0-9][A-Z0-9-]{4,})/i)?.[1] ?? null;
      if (!confirmed) {
        record.set({ status: 'failed', error: 'The portal did not show a confirmation. Check the screenshot and the portal before trying again.' });
        await record.save();
        return { summary: 'Submission not confirmed by the portal: check the screenshot and the portal; nothing will be retried automatically', status: 'failed', reference };
      }
      record.set({ status: 'submitted', confirmationRef: reference ?? undefined });
      await record.save();
      app.submission = { mode: 'automated', submittedAt: new Date(), reference: reference ?? undefined, confirmationEvidence: text.slice(0, 2000) } as any;
      await app.save();
      await this.apps.transition(userId, applicationId, 'submitted', 'agent:application_submission', { submissionId, reference });
      await this.audit.log({ userId, actor: 'agent:application_submission', action: 'submission.submitted', resource: 'submission_records', resourceId: submissionId, metadata: { reference, domain: record.portalDomain } });
      await this.notifications.notify(userId, { type: 'application_update', title: 'Application submitted', body: `Submitted to ${record.portalDomain}${reference ? ` (ref ${reference})` : ''}.`, link: `/applications/${applicationId}`, dedupeKey: `submitted:${applicationId}` });
      return { summary: `Submitted${reference ? ` (ref ${reference})` : ''}`, status: 'submitted', reference };
    } catch (e) {
      record.set({ status: e instanceof AgentFatalError ? 'blocked' : 'failed', error: (e as Error).message.split('\n')[0], idempotencyKey: undefined });
      await record.save();
      throw e instanceof AgentFatalError ? e : new AgentFatalError(`Submission failed: ${(e as Error).message.split('\n')[0]}`);
    } finally {
      await browser?.close().catch(() => undefined);
    }
  }

  async screenshotFor(userId: string, submissionId: string, index: number) {
    const rec = await this.db.submissions.findOne({ _id: oid(submissionId), userId: oid(userId) }).lean();
    const shot = rec?.screenshots?.[index];
    if (!shot) throw new NotFoundException('Screenshot not found');
    return this.storage.get(shot.storageKey!);
  }

  async ensureSubmittable(userId: string, applicationId: string, submissionId: string) {
    const app = await this.apps.owned(userId, applicationId);
    if (app.status !== 'ready_for_submission') throw new BadRequestException('Give final approval before submitting');
    if (!(await this.apps.hasValidFinalApproval(userId, applicationId))) throw new ForbiddenException('Content changed since approval; approve again');
    const rec = await this.db.submissions.findOne({ _id: oid(submissionId), applicationId: app._id }).lean();
    if (!rec) throw new NotFoundException('Submission preparation not found');
    if (rec.mode !== 'automated' || rec.status !== 'awaiting_approval') throw new ConflictException(rec.mode === 'guided' ? 'This portal requires guided submission. Follow the checklist, then record the submission.' : `Submission is ${rec.status}`);
  }
}
