import './bootstrap';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Queue, Worker } from 'bullmq';
import { AppModule } from './app.module';
import { env } from './config/env';
import { AGENT_QUEUE, OrchestratorService } from './modules/orchestrator/orchestrator.service';
import { Cadence, SchedulerService } from './modules/scheduler/scheduler.service';

export const SCHEDULE_QUEUE = 'scholarpilot-schedules';

/**
 * Background worker: executes queued agent tasks and the daily/weekly/monthly schedules.
 * Run one or more instances alongside the API; BullMQ guarantees each job runs once.
 */
async function main() {
  const logger = new Logger('Worker');
  if (!env().QUEUE_ENABLED) throw new Error('QUEUE_ENABLED=false: the worker requires Redis-backed queues');
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['log', 'warn', 'error'] });
  const orchestrator = app.get(OrchestratorService);
  const scheduler = app.get(SchedulerService);
  const connection = { url: env().REDIS_URL };

  const agents = new Worker(AGENT_QUEUE, async (job) => orchestrator.execute(job.data.taskId, { attemptsMade: job.attemptsMade }), { connection, concurrency: env().WORKER_CONCURRENCY });
  agents.on('failed', (job, err) => logger.warn(`Agent job ${job?.name} attempt ${job?.attemptsMade} failed: ${err.message}`));

  const scheduleQueue = new Queue(SCHEDULE_QUEUE, { connection });
  const patterns: Record<Cadence, string> = {
    autopilot: env().SCHEDULE_AUTOPILOT_CRON,
    daily: env().SCHEDULE_DAILY_CRON,
    weekly: env().SCHEDULE_WEEKLY_CRON,
    monthly: env().SCHEDULE_MONTHLY_CRON,
  };
  for (const [cadence, pattern] of Object.entries(patterns)) {
    await scheduleQueue.upsertJobScheduler(`schedule:${cadence}`, { pattern, tz: env().SCHEDULE_TIMEZONE }, { name: cadence, opts: { removeOnComplete: 100, removeOnFail: 100 } });
    logger.log(`Scheduled ${cadence} jobs: "${pattern}" (${env().SCHEDULE_TIMEZONE})`);
  }
  const schedules = new Worker(SCHEDULE_QUEUE, async (job) => scheduler.runCadence(job.name as Cadence), { connection, concurrency: 1, lockDuration: 30 * 60_000 });
  schedules.on('failed', (job, err) => logger.error(`Schedule ${job?.name} failed: ${err.message}`));

  const recover = () => orchestrator.requeueStale().catch((e) => logger.error(`Task recovery failed: ${e.message}`));
  await recover();
  const recovery = setInterval(recover, 5 * 60_000);

  logger.log(`Worker started (concurrency ${env().WORKER_CONCURRENCY})`);
  const shutdown = async () => {
    logger.log('Shutting down worker');
    clearInterval(recovery);
    await Promise.allSettled([agents.close(), schedules.close(), scheduleQueue.close()]);
    await app.close();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
