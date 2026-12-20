import {
  ArgumentMetadata,
  BadRequestException,
  CanActivate,
  createParamDecorator,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  NestMiddleware,
  PipeTransform,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { NextFunction, Request, Response } from 'express';
import { Types } from 'mongoose';
import { z, ZodType } from 'zod';
import { env } from '../config/env';
import { Db } from '../database/database.service';
import { randomToken, verifyToken } from './crypto';

export const SESSION_COOKIE = 'sp_session';
export const CSRF_COOKIE = 'sp_csrf';
export const CSRF_HEADER = 'x-csrf-token';

export interface AuthUser {
  id: string;
  email: string;
  roles: string[];
  sessionId: string;
  jti: string;
}

export interface RequestContext {
  ip?: string;
  userAgent?: string;
}

declare module 'express' {
  interface Request {
    user?: AuthUser;
  }
}

export const IS_PUBLIC = 'isPublic';
export const Public = () => SetMetadata(IS_PUBLIC, true);
export const ALLOW_MFA_PENDING = 'allowMfaPending';
export const AllowMfaPending = () => SetMetadata(ALLOW_MFA_PENDING, true);
export const ROLES = 'roles';
export const Roles = (...roles: string[]) => SetMetadata(ROLES, roles);

export const CurrentUser = createParamDecorator((_: unknown, ctx: ExecutionContext): AuthUser => {
  const req = ctx.switchToHttp().getRequest<Request>();
  if (!req.user) throw new UnauthorizedException();
  return req.user;
});

export const Ctx = createParamDecorator((_: unknown, ctx: ExecutionContext): RequestContext => {
  const req = ctx.switchToHttp().getRequest<Request>();
  return { ip: req.ip, userAgent: req.headers['user-agent']?.slice(0, 300) };
});

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly db: Db,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const targets = [ctx.getHandler(), ctx.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, targets)) return true;

    const req = ctx.switchToHttp().getRequest<Request>();
    const token = req.cookies?.[SESSION_COOKIE];
    if (!token) throw new UnauthorizedException('Authentication required');
    const payload = verifyToken<{ sub: string; jti: string }>(token);
    if (!payload) throw new UnauthorizedException('Session expired');

    const session = await this.db.sessions.findOne({ jti: payload.jti, revokedAt: null }).lean();
    if (!session || session.expiresAt < new Date()) throw new UnauthorizedException('Session expired');
    const user = await this.db.users.findById(payload.sub).lean();
    if (!user || user.status !== 'active') throw new UnauthorizedException('Account unavailable');

    if (user.mfa?.enabled && !session.mfaVerified && !this.reflector.getAllAndOverride<boolean>(ALLOW_MFA_PENDING, targets)) {
      throw new UnauthorizedException({ code: 'MFA_REQUIRED', message: 'Multi-factor verification required' });
    }

    const roles = this.reflector.getAllAndOverride<string[]>(ROLES, targets);
    if (roles?.length && !roles.some((r) => user.roles.includes(r as 'user' | 'admin'))) {
      throw new ForbiddenException('Insufficient role');
    }

    req.user = {
      id: String(user._id),
      email: user.email,
      roles: user.roles,
      sessionId: String(session._id),
      jti: session.jti,
    };
    return true;
  }
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Double-submit cookie CSRF protection for cookie-authenticated requests. */
@Injectable()
export class CsrfMiddleware implements NestMiddleware {
  use(req: Request, res: Response, next: NextFunction) {
    let token = req.cookies?.[CSRF_COOKIE];
    if (!token) {
      token = randomToken(24);
      res.cookie(CSRF_COOKIE, token, {
        httpOnly: false,
        sameSite: 'strict',
        secure: env().COOKIE_SECURE,
        path: '/',
      });
    }
    if (SAFE_METHODS.has(req.method)) return next();
    const header = req.headers[CSRF_HEADER];
    if (!header || header !== req.cookies?.[CSRF_COOKIE]) {
      res.status(403).json({ statusCode: 403, message: 'Invalid or missing CSRF token' });
      return;
    }
    next();
  }
}

export class ZodPipe<T extends ZodType> implements PipeTransform {
  constructor(private readonly schema: T) {}
  transform(value: unknown, _meta: ArgumentMetadata): z.infer<T> {
    const parsed = this.schema.safeParse(value);
    if (!parsed.success) {
      throw new BadRequestException({
        message: 'Validation failed',
        issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }
    return parsed.data;
  }
}

export const objectId = z.string().refine((v) => Types.ObjectId.isValid(v), 'Invalid id');

export class ObjectIdPipe implements PipeTransform {
  transform(value: string) {
    if (!Types.ObjectId.isValid(value)) throw new BadRequestException('Invalid id');
    return value;
  }
}

export const paginationSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

export function paginate(page: number, pageSize: number) {
  return { skip: (page - 1) * pageSize, limit: pageSize };
}

export function oid(id: string | Types.ObjectId) {
  return typeof id === 'string' ? new Types.ObjectId(id) : id;
}
