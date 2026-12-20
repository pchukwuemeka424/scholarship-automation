import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { EventEmitter } from 'node:events';
import Redis from 'ioredis';
import { env } from '../../config/env';

export interface ActivityEvent {
  userId: string | null;
  type: 'agent_run' | 'notification' | 'cv_job' | 'application';
  payload: Record<string, unknown>;
}

const CHANNEL = 'scholarpilot:activity';

/** Cross-process activity stream (worker → API → SSE) over Redis pub/sub, with in-process fallback. */
@Injectable()
export class ActivityBus implements OnModuleDestroy {
  private readonly logger = new Logger('ActivityBus');
  private readonly local = new EventEmitter().setMaxListeners(1000);
  private pub?: Redis;
  private sub?: Redis;
  private subscribed = false;

  private redisEnabled() {
    return env().QUEUE_ENABLED;
  }

  private publisher(): Redis | undefined {
    if (!this.redisEnabled()) return undefined;
    this.pub ??= new Redis(env().REDIS_URL, { lazyConnect: false, maxRetriesPerRequest: 2 });
    return this.pub;
  }

  async publish(event: ActivityEvent) {
    const pub = this.publisher();
    if (pub) {
      try {
        await pub.publish(CHANNEL, JSON.stringify(event));
        return;
      } catch (e) {
        this.logger.warn(`Redis publish failed, delivering locally: ${(e as Error).message}`);
      }
    }
    this.local.emit('event', event);
  }

  subscribe(listener: (e: ActivityEvent) => void): () => void {
    this.ensureSubscribed();
    this.local.on('event', listener);
    return () => this.local.off('event', listener);
  }

  private ensureSubscribed() {
    if (this.subscribed || !this.redisEnabled()) return;
    this.subscribed = true;
    this.sub = new Redis(env().REDIS_URL, { maxRetriesPerRequest: null });
    this.sub.subscribe(CHANNEL).catch((e) => this.logger.error(`Redis subscribe failed: ${e.message}`));
    this.sub.on('message', (_c, msg) => {
      try {
        this.local.emit('event', JSON.parse(msg));
      } catch {
        /* ignore malformed */
      }
    });
  }

  async onModuleDestroy() {
    await Promise.allSettled([this.pub?.quit(), this.sub?.quit()]);
  }
}
