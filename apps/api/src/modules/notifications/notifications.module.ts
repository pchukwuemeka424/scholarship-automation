import { Body, Controller, Get, Global, HttpCode, Injectable, Logger, Module, Param, Patch, Post, Query, ServiceUnavailableException } from '@nestjs/common';
import nodemailer, { Transporter } from 'nodemailer';
import { z } from 'zod';
import { env } from '../../config/env';
import { Db } from '../../database/database.service';
import { AuthUser, CurrentUser, ObjectIdPipe, oid, paginate, paginationSchema, ZodPipe } from '../../common/http';
import { ActivityBus } from '../orchestrator/activity-bus';

@Injectable()
export class MailerService {
  private readonly logger = new Logger('Mailer');
  private transport?: Transporter;

  isConfigured() {
    return Boolean(env().SMTP_HOST);
  }

  private transporter(): Transporter {
    if (!this.isConfigured()) {
      throw new ServiceUnavailableException({ code: 'EMAIL_NOT_CONFIGURED', message: 'Email delivery is not configured. Set SMTP_HOST, SMTP_USER and SMTP_PASS.' });
    }
    this.transport ??= nodemailer.createTransport({
      host: env().SMTP_HOST,
      port: env().SMTP_PORT,
      secure: env().SMTP_PORT === 465,
      auth: env().SMTP_USER ? { user: env().SMTP_USER, pass: env().SMTP_PASS } : undefined,
    });
    return this.transport;
  }

  async send(opts: { to: string; subject: string; text: string; replyTo?: string }) {
    const info = await this.transporter().sendMail({ from: env().SMTP_FROM, to: opts.to, subject: opts.subject, text: opts.text, replyTo: opts.replyTo });
    this.logger.log(`Email sent ${info.messageId}`);
    return { messageId: info.messageId as string };
  }
}

export type NotificationType =
  | 'new_match'
  | 'deadline'
  | 'approval_required'
  | 'application_update'
  | 'opportunity_change'
  | 'cv_processed'
  | 'renewal'
  | 'followup'
  | 'system';

const PREF_FOR_TYPE: Partial<Record<NotificationType, 'newMatches' | 'deadlines' | 'applicationUpdates'>> = {
  new_match: 'newMatches',
  deadline: 'deadlines',
  renewal: 'deadlines',
  application_update: 'applicationUpdates',
  opportunity_change: 'applicationUpdates',
};

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger('Notifications');
  constructor(
    private readonly db: Db,
    private readonly mailer: MailerService,
    private readonly bus: ActivityBus,
  ) {}

  /** Create a notification once per dedupeKey, respecting the user's preferences. */
  async notify(userId: string, n: { type: NotificationType; title: string; body?: string; link?: string; dedupeKey: string }) {
    const user = await this.db.users.findById(userId, { email: 1, notificationPrefs: 1 }).lean();
    if (!user) return null;
    const prefs = user.notificationPrefs ?? {};
    const prefKey = PREF_FOR_TYPE[n.type];
    if (prefKey && prefs[prefKey] === false) return null;

    const res = await this.db.notifications.updateOne(
      { userId: oid(userId), dedupeKey: n.dedupeKey },
      { $setOnInsert: { userId: oid(userId), type: n.type, title: n.title, body: n.body, link: n.link, dedupeKey: n.dedupeKey } },
      { upsert: true },
    );
    if (!res.upsertedCount) return null;
    const doc = await this.db.notifications.findOne({ userId: oid(userId), dedupeKey: n.dedupeKey });
    await this.bus.publish({ userId, type: 'notification', payload: doc!.toJSON() });

    const urgent = n.type === 'approval_required' || n.type === 'deadline';
    if (prefs.email !== false && this.mailer.isConfigured() && (urgent || prefs.digest === 'immediate')) {
      try {
        await this.mailer.send({
          to: user.email,
          subject: `ScholarPilot: ${n.title}`,
          text: `${n.body ?? ''}\n\n${n.link ? env().APP_ORIGIN + n.link : ''}\n\nManage notification preferences in Privacy & Settings.`,
        });
        doc!.set({ emailedAt: new Date() });
      } catch (e) {
        doc!.set({ emailError: (e as Error).message });
        this.logger.warn(`Email notification failed: ${(e as Error).message}`);
      }
      await doc!.save();
    }
    return doc;
  }

  /** Send digest emails of unread, un-emailed notifications. */
  async sendDigests(cadence: 'daily' | 'weekly') {
    if (!this.mailer.isConfigured()) return { sent: 0, skipped: 'email_not_configured' };
    const users = await this.db.users.find({ 'notificationPrefs.email': true, 'notificationPrefs.digest': cadence, status: 'active' }, { email: 1 }).lean();
    let sent = 0;
    for (const u of users) {
      const items = await this.db.notifications.find({ userId: u._id, readAt: null, emailedAt: null }).sort({ createdAt: -1 }).limit(30).lean();
      if (!items.length) continue;
      const text = items.map((i) => `• ${i.title}${i.body ? ` — ${i.body}` : ''}`).join('\n');
      try {
        await this.mailer.send({ to: u.email, subject: `ScholarPilot ${cadence} summary (${items.length} updates)`, text: `${text}\n\n${env().APP_ORIGIN}/notifications` });
        await this.db.notifications.updateMany({ _id: { $in: items.map((i) => i._id) } }, { $set: { emailedAt: new Date() } });
        sent++;
      } catch (e) {
        this.logger.warn(`Digest failed for ${u._id}: ${(e as Error).message}`);
      }
    }
    return { sent };
  }
}

const PrefsBody = z
  .object({
    email: z.boolean(),
    inApp: z.boolean(),
    newMatches: z.boolean(),
    deadlines: z.boolean(),
    deadlineLeadDays: z.array(z.number().int().min(1).max(120)).max(6),
    applicationUpdates: z.boolean(),
    minRelevance: z.number().int().min(0).max(100),
    digest: z.enum(['immediate', 'daily', 'weekly']),
  })
  .partial();

@Controller('notifications')
export class NotificationsController {
  constructor(private readonly db: Db) {}

  @Get()
  async list(@CurrentUser() user: AuthUser, @Query(new ZodPipe(paginationSchema.extend({ unread: z.coerce.boolean().optional() }))) q: { page: number; pageSize: number; unread?: boolean }) {
    const filter: Record<string, unknown> = { userId: oid(user.id) };
    if (q.unread) filter.readAt = null;
    const { skip, limit } = paginate(q.page, q.pageSize);
    const [items, total, unread] = await Promise.all([
      this.db.notifications.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      this.db.notifications.countDocuments(filter),
      this.db.notifications.countDocuments({ userId: oid(user.id), readAt: null }),
    ]);
    return { items, total, unread, page: q.page, pageSize: q.pageSize };
  }

  @Post(':id/read')
  @HttpCode(200)
  async read(@CurrentUser() user: AuthUser, @Param('id', ObjectIdPipe) id: string) {
    await this.db.notifications.updateOne({ _id: oid(id), userId: oid(user.id) }, { $set: { readAt: new Date() } });
    return { ok: true };
  }

  @Post('read-all')
  @HttpCode(200)
  async readAll(@CurrentUser() user: AuthUser) {
    const r = await this.db.notifications.updateMany({ userId: oid(user.id), readAt: null }, { $set: { readAt: new Date() } });
    return { updated: r.modifiedCount };
  }

  @Patch('preferences')
  async prefs(@CurrentUser() user: AuthUser, @Body(new ZodPipe(PrefsBody)) body: z.infer<typeof PrefsBody>) {
    const set = Object.fromEntries(Object.entries(body).map(([k, v]) => [`notificationPrefs.${k}`, v]));
    await this.db.users.updateOne({ _id: oid(user.id) }, { $set: set });
    const u = await this.db.users.findById(user.id, { notificationPrefs: 1 }).lean();
    return u?.notificationPrefs;
  }
}

@Global()
@Module({
  controllers: [NotificationsController],
  providers: [NotificationsService, MailerService],
  exports: [NotificationsService, MailerService],
})
export class NotificationsModule {}
