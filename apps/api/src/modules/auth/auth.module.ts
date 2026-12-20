import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  Injectable,
  Module,
  Param,
  Post,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { z } from 'zod';
import { env } from '../../config/env';
import { Db } from '../../database/database.service';
import { decryptString, encryptString, hashPassword, randomToken, signToken, verifyPassword } from '../../common/crypto';
import {
  AllowMfaPending,
  AuthUser,
  Ctx,
  CSRF_COOKIE,
  CurrentUser,
  ObjectIdPipe,
  oid,
  Public,
  RequestContext,
  SESSION_COOKIE,
  ZodPipe,
} from '../../common/http';
import { generateTotpSecret, otpauthUrl, verifyTotp } from '../../common/totp';
import { AuditService } from '../audit/audit.service';
import { PrivacyService } from '../privacy/privacy.service';

const password = z
  .string()
  .min(6, 'Password must be at least 6 characters')
  .max(200)
  .refine((p) => /[a-z]/.test(p) && /[A-Z]/.test(p) && /\d/.test(p), 'Password needs upper, lower case letters and a number');

const RegisterBody = z.object({
  email: z.email().max(254),
  password,
  name: z.string().trim().min(1).max(200).optional(),
  acceptTerms: z.literal(true, { message: 'You must accept the terms and privacy policy' }),
});
const LoginBody = z.object({ email: z.email(), password: z.string().min(1).max(200) });
const CodeBody = z.object({ code: z.string().regex(/^\d{6}$/) });
const ChangePasswordBody = z.object({ currentPassword: z.string().min(1), newPassword: password });

const MAX_FAILED = 5;
const LOCK_MINUTES = 15;

@Injectable()
export class AuthService {
  constructor(
    private readonly db: Db,
    private readonly audit: AuditService,
    private readonly privacy: PrivacyService,
  ) {}

  async register(body: z.infer<typeof RegisterBody>, ctx: RequestContext) {
    const existing = await this.db.users.exists({ email: body.email.toLowerCase() });
    if (existing) throw new ConflictException('An account with this email already exists');
    const user = await this.db.users.create({
      email: body.email,
      passwordHash: await hashPassword(body.password),
      name: body.name,
      dataRetention: { cvRetentionDays: env().CV_RETENTION_DAYS },
    });
    const userId = String(user._id);
    await this.db.academicProfiles.create({ userId: user._id });
    await this.privacy.ensurePermissions(userId);
    await this.privacy.recordConsent(userId, 'terms_of_service', true, 'Accepted terms of service', ctx);
    await this.privacy.recordConsent(userId, 'privacy_policy', true, 'Accepted privacy policy', ctx);
    await this.privacy.recordConsent(userId, 'model_training', false, 'Default: CV and profile data are not used to train external AI models', ctx);
    await this.audit.log({ userId, actor: 'user', action: 'auth.register', ctx });
    return user;
  }

  async login(body: z.infer<typeof LoginBody>, ctx: RequestContext) {
    const user = await this.db.users.findOne({ email: body.email.toLowerCase(), status: { $ne: 'deleted' } }).select('+passwordHash');
    const fail = async (reason: string, userId?: string) => {
      await this.audit.log({ userId, actor: 'user', action: 'auth.login_failed', outcome: 'denied', metadata: { reason }, ctx });
      throw new UnauthorizedException('Invalid email or password');
    };
    if (!user) {
      await verifyPassword(body.password, 'scrypt$32768$AAAAAAAAAAAAAAAAAAAAAA==$' + 'A'.repeat(86)); // equalise timing
      return fail('unknown_email');
    }
    if (user.lockedUntil && user.lockedUntil > new Date()) {
      await this.audit.log({ userId: String(user._id), actor: 'user', action: 'auth.login_locked', outcome: 'denied', ctx });
      throw new UnauthorizedException(`Account temporarily locked. Try again after ${user.lockedUntil.toISOString()}`);
    }
    if (!(await verifyPassword(body.password, user.passwordHash))) {
      const failed = (user.failedLogins ?? 0) + 1;
      await this.db.users.updateOne(
        { _id: user._id },
        { $set: { failedLogins: failed, ...(failed >= MAX_FAILED ? { lockedUntil: new Date(Date.now() + LOCK_MINUTES * 60_000), failedLogins: 0 } : {}) } },
      );
      return fail('bad_password', String(user._id));
    }
    await this.db.users.updateOne({ _id: user._id }, { $set: { failedLogins: 0, lastLoginAt: new Date() }, $unset: { lockedUntil: 1 } });
    const session = await this.createSession(String(user._id), ctx, !user.mfa?.enabled);
    await this.audit.log({ userId: String(user._id), actor: 'user', action: 'auth.login', ctx });
    return { ...session, mfaRequired: Boolean(user.mfa?.enabled) };
  }

  async createSession(userId: string, ctx: RequestContext, mfaVerified: boolean) {
    const jti = randomToken(18);
    const ttl = env().SESSION_TTL_HOURS * 3600;
    await this.db.sessions.create({
      userId: oid(userId),
      jti,
      ip: ctx.ip,
      userAgent: ctx.userAgent,
      expiresAt: new Date(Date.now() + ttl * 1000),
      mfaVerified,
    });
    return { token: signToken({ sub: userId, jti }, ttl), ttl };
  }

  async logout(user: AuthUser, ctx: RequestContext) {
    await this.db.sessions.updateOne({ jti: user.jti }, { $set: { revokedAt: new Date() } });
    await this.audit.log({ userId: user.id, actor: 'user', action: 'auth.logout', ctx });
  }

  async me(userId: string) {
    const user = await this.db.users.findById(userId).lean();
    if (!user) throw new UnauthorizedException();
    return {
      id: String(user._id),
      email: user.email,
      name: user.name,
      roles: user.roles,
      mfaEnabled: Boolean(user.mfa?.enabled),
      automationPaused: user.automationPaused,
      onboarding: user.onboarding,
      notificationPrefs: user.notificationPrefs,
      dataRetention: user.dataRetention,
      createdAt: (user as { createdAt?: Date }).createdAt,
    };
  }

  async mfaSetup(user: AuthUser) {
    const secret = generateTotpSecret();
    await this.db.users.updateOne({ _id: oid(user.id) }, { $set: { 'mfa.pendingSecretEnc': encryptString(secret) } });
    return { secret, otpauthUrl: otpauthUrl(secret, user.email) };
  }

  async mfaEnable(user: AuthUser, code: string, ctx: RequestContext) {
    const doc = await this.db.users.findById(user.id).select('+mfa.pendingSecretEnc');
    const pending = doc?.mfa?.pendingSecretEnc;
    if (!pending) throw new BadRequestException('Start MFA setup first');
    const secret = decryptString(pending);
    if (!verifyTotp(secret, code)) throw new BadRequestException('Invalid verification code');
    await this.db.users.updateOne(
      { _id: oid(user.id) },
      { $set: { 'mfa.enabled': true, 'mfa.secretEnc': pending }, $unset: { 'mfa.pendingSecretEnc': 1 } },
    );
    await this.db.sessions.updateOne({ jti: user.jti }, { $set: { mfaVerified: true } });
    await this.audit.log({ userId: user.id, actor: 'user', action: 'auth.mfa_enabled', ctx });
    return { enabled: true };
  }

  async mfaVerify(user: AuthUser, code: string, ctx: RequestContext) {
    const doc = await this.db.users.findById(user.id).select('+mfa.secretEnc');
    if (!doc?.mfa?.enabled || !doc.mfa.secretEnc) throw new BadRequestException('MFA is not enabled');
    if (!verifyTotp(decryptString(doc.mfa.secretEnc), code)) {
      await this.audit.log({ userId: user.id, actor: 'user', action: 'auth.mfa_failed', outcome: 'denied', ctx });
      throw new UnauthorizedException('Invalid verification code');
    }
    await this.db.sessions.updateOne({ jti: user.jti }, { $set: { mfaVerified: true } });
    await this.audit.log({ userId: user.id, actor: 'user', action: 'auth.mfa_verified', ctx });
    return { verified: true };
  }

  async mfaDisable(user: AuthUser, code: string, ctx: RequestContext) {
    await this.mfaVerify(user, code, ctx);
    await this.db.users.updateOne({ _id: oid(user.id) }, { $set: { 'mfa.enabled': false }, $unset: { 'mfa.secretEnc': 1 } });
    await this.audit.log({ userId: user.id, actor: 'user', action: 'auth.mfa_disabled', ctx });
    return { enabled: false };
  }

  async changePassword(user: AuthUser, body: z.infer<typeof ChangePasswordBody>, ctx: RequestContext) {
    const doc = await this.db.users.findById(user.id).select('+passwordHash');
    if (!doc || !(await verifyPassword(body.currentPassword, doc.passwordHash))) {
      throw new UnauthorizedException('Current password is incorrect');
    }
    await this.db.users.updateOne({ _id: doc._id }, { $set: { passwordHash: await hashPassword(body.newPassword) } });
    await this.db.sessions.updateMany({ userId: doc._id, jti: { $ne: user.jti }, revokedAt: null }, { $set: { revokedAt: new Date() } });
    await this.audit.log({ userId: user.id, actor: 'user', action: 'auth.password_changed', ctx });
    return { changed: true };
  }
}

function setSessionCookie(res: Response, token: string, ttl: number) {
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: env().COOKIE_SECURE,
    sameSite: 'lax',
    path: '/',
    maxAge: ttl * 1000,
  });
}

@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly db: Db,
    private readonly audit: AuditService,
  ) {}

  @Public()
  @Get('csrf')
  csrf(@Res({ passthrough: true }) res: Response) {
    const token = randomToken(24);
    res.cookie(CSRF_COOKIE, token, { httpOnly: false, sameSite: 'strict', secure: env().COOKIE_SECURE, path: '/' });
    return { csrfToken: token };
  }

  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('register')
  async register(@Body(new ZodPipe(RegisterBody)) body: z.infer<typeof RegisterBody>, @Ctx() ctx: RequestContext, @Res({ passthrough: true }) res: Response) {
    const user = await this.auth.register(body, ctx);
    const { token, ttl } = await this.auth.createSession(String(user._id), ctx, true);
    setSessionCookie(res, token, ttl);
    return this.auth.me(String(user._id));
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('login')
  @HttpCode(200)
  async login(@Body(new ZodPipe(LoginBody)) body: z.infer<typeof LoginBody>, @Ctx() ctx: RequestContext, @Res({ passthrough: true }) res: Response) {
    const { token, ttl, mfaRequired } = await this.auth.login(body, ctx);
    setSessionCookie(res, token, ttl);
    return { mfaRequired };
  }

  @AllowMfaPending()
  @Post('logout')
  @HttpCode(200)
  async logout(@CurrentUser() user: AuthUser, @Ctx() ctx: RequestContext, @Res({ passthrough: true }) res: Response) {
    await this.auth.logout(user, ctx);
    res.clearCookie(SESSION_COOKIE, { path: '/' });
    return { loggedOut: true };
  }

  @Get('me')
  me(@CurrentUser() user: AuthUser) {
    return this.auth.me(user.id);
  }

  @Post('mfa/setup')
  mfaSetup(@CurrentUser() user: AuthUser) {
    return this.auth.mfaSetup(user);
  }

  @Post('mfa/enable')
  @HttpCode(200)
  mfaEnable(@CurrentUser() user: AuthUser, @Body(new ZodPipe(CodeBody)) b: z.infer<typeof CodeBody>, @Ctx() ctx: RequestContext) {
    return this.auth.mfaEnable(user, b.code, ctx);
  }

  @AllowMfaPending()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('mfa/verify')
  @HttpCode(200)
  mfaVerify(@CurrentUser() user: AuthUser, @Body(new ZodPipe(CodeBody)) b: z.infer<typeof CodeBody>, @Ctx() ctx: RequestContext) {
    return this.auth.mfaVerify(user, b.code, ctx);
  }

  @Post('mfa/disable')
  @HttpCode(200)
  mfaDisable(@CurrentUser() user: AuthUser, @Body(new ZodPipe(CodeBody)) b: z.infer<typeof CodeBody>, @Ctx() ctx: RequestContext) {
    return this.auth.mfaDisable(user, b.code, ctx);
  }

  @Post('password')
  @HttpCode(200)
  changePassword(@CurrentUser() user: AuthUser, @Body(new ZodPipe(ChangePasswordBody)) b: z.infer<typeof ChangePasswordBody>, @Ctx() ctx: RequestContext) {
    return this.auth.changePassword(user, b, ctx);
  }

  @Get('sessions')
  async sessions(@CurrentUser() user: AuthUser) {
    const rows = await this.db.sessions
      .find({ userId: oid(user.id), revokedAt: null, expiresAt: { $gt: new Date() } })
      .sort({ createdAt: -1 })
      .lean();
    return rows.map((s) => ({
      id: String(s._id),
      ip: s.ip,
      userAgent: s.userAgent,
      createdAt: (s as { createdAt?: Date }).createdAt,
      expiresAt: s.expiresAt,
      current: s.jti === user.jti,
    }));
  }

  @Post('sessions/:id/revoke')
  @HttpCode(200)
  async revokeSession(@CurrentUser() user: AuthUser, @Param('id', ObjectIdPipe) id: string, @Ctx() ctx: RequestContext) {
    await this.db.sessions.updateOne({ _id: oid(id), userId: oid(user.id) }, { $set: { revokedAt: new Date() } });
    await this.audit.log({ userId: user.id, actor: 'user', action: 'auth.session_revoked', resourceId: id, ctx });
    return { revoked: true };
  }
}

@Module({ controllers: [AuthController], providers: [AuthService], exports: [AuthService] })
export class AuthModule {}
