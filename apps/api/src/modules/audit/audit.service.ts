import { Global, Injectable, Logger, Module } from '@nestjs/common';
import { Db } from '../../database/database.service';
import type { RequestContext } from '../../common/http';

export interface AuditEntry {
  userId?: string | null;
  actor: string;
  action: string;
  resource?: string;
  resourceId?: string;
  outcome?: 'success' | 'denied' | 'failure';
  metadata?: Record<string, unknown>;
  ctx?: RequestContext;
}

const REDACT_KEYS = /password|secret|token|totp|code|ssn|passport/i;

function redact(value: unknown, depth = 0): unknown {
  if (depth > 4 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redact(v, depth + 1));
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, REDACT_KEYS.test(k) ? '[redacted]' : redact(v, depth + 1)]),
  );
}

@Injectable()
export class AuditService {
  private readonly logger = new Logger('Audit');
  constructor(private readonly db: Db) {}

  async log(entry: AuditEntry): Promise<void> {
    try {
      await this.db.auditLogs.create({
        userId: entry.userId ?? undefined,
        actor: entry.actor,
        action: entry.action,
        resource: entry.resource,
        resourceId: entry.resourceId,
        outcome: entry.outcome ?? 'success',
        metadata: entry.metadata ? redact(entry.metadata) : undefined,
        ip: entry.ctx?.ip,
        userAgent: entry.ctx?.userAgent,
      });
    } catch (e) {
      // Audit failure must never be silent.
      this.logger.error(`Failed to write audit log for ${entry.action}: ${(e as Error).message}`);
    }
  }
}

@Global()
@Module({ providers: [AuditService], exports: [AuditService] })
export class AuditModule {}
