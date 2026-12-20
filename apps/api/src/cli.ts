import './bootstrap';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { Db } from './database/database.service';
import { CONNECTORS } from './modules/funding/connectors';
import { OpportunityService } from './modules/funding/opportunity.service';
import { OrchestratorService } from './modules/orchestrator/orchestrator.service';
import { Cadence, SchedulerService } from './modules/scheduler/scheduler.service';

const USAGE = `ScholarPilot operations CLI

  node dist/cli.js sources                       List funding sources and their health
  node dist/cli.js discover [source...] [--limit N]  Run discovery connectors (all configured if none given)
  node dist/cli.js verify [--limit N]             Verify the least recently checked opportunities
  node dist/cli.js assess-all                     Re-run eligibility for every confirmed profile
  node dist/cli.js schedule [daily|weekly|monthly|<job>]  List scheduled jobs, or run a cadence/job now
  node dist/cli.js make-admin <email>             Grant the admin role to an existing user
`;

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === 'help' || cmd === '--help') {
    console.log(USAGE);
    return;
  }
  const limitIdx = rest.indexOf('--limit');
  const limit = limitIdx >= 0 ? Number(rest[limitIdx + 1]) : undefined;
  const args = limitIdx >= 0 ? rest.filter((_, i) => i !== limitIdx && i !== limitIdx + 1) : rest;

  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
  try {
    const db = app.get(Db);
    const orchestrator = app.get(OrchestratorService);
    switch (cmd) {
      case 'sources': {
        await app.get(OpportunityService).syncSources();
        const sources = await db.fundingSources.find().sort({ key: 1 }).lean();
        console.table(sources.map((s) => ({ key: s.key, health: s.health, enabled: s.enabled, active: s.stats?.opportunitiesActive ?? 0, lastRun: s.lastRunAt?.toISOString().slice(0, 16) ?? '-', error: (s.lastError ?? '').slice(0, 60) })));
        break;
      }
      case 'discover': {
        const keys = args.length ? args : CONNECTORS.filter((c) => c.isConfigured()).map((c) => c.key);
        for (const key of keys) {
          try {
            const res = await orchestrator.run<{ summary: string }>({ agent: 'funding_discovery', task: 'run_connector', userId: null, input: { source: key, limit: limit ?? 60 }, trigger: 'system' });
            console.log(`✓ ${res.summary}`);
          } catch (e) {
            console.log(`✗ ${key}: ${(e as Error).message}`);
          }
        }
        const skipped = CONNECTORS.filter((c) => !c.isConfigured() && !args.includes(c.key));
        for (const c of skipped) console.log(`- ${c.key} skipped: missing ${c.missingConfiguration().join(', ')}`);
        break;
      }
      case 'verify': {
        const opps = await db.opportunities.find({ duplicateOf: null, status: { $nin: ['withdrawn', 'expired'] } }, { _id: 1 }).sort({ lastVerifiedAt: 1 }).limit(limit ?? 25).lean();
        const outcomes: Record<string, number> = {};
        for (const o of opps) {
          try {
            const res = await orchestrator.run<{ outcome: string }>({ agent: 'opportunity_verification', task: 'verify', userId: null, input: { opportunityId: String(o._id), trigger: 'scheduled' }, trigger: 'system' });
            outcomes[res.outcome] = (outcomes[res.outcome] ?? 0) + 1;
          } catch (e) {
            outcomes.error = (outcomes.error ?? 0) + 1;
            console.log(`✗ ${o._id}: ${(e as Error).message}`);
          }
        }
        console.log(outcomes);
        break;
      }
      case 'assess-all': {
        const profiles = await db.academicProfiles.find({ $or: [{ status: 'confirmed' }, { confirmedAt: { $ne: null } }] }, { userId: 1, profileVersion: 1 }).lean();
        for (const p of profiles) {
          try {
            const res = await orchestrator.run<{ summary: string }>({ agent: 'eligibility_intelligence', task: 'assess_all', userId: String(p.userId), input: {}, trigger: 'system' });
            console.log(`${p.userId}: ${res.summary}`);
          } catch (e) {
            console.log(`${p.userId}: ${(e as Error).message}`);
          }
        }
        break;
      }
      case 'schedule': {
        const scheduler = app.get(SchedulerService);
        const target = args[0];
        if (!target) {
          console.table(scheduler.list());
          break;
        }
        const results = ['autopilot', 'daily', 'weekly', 'monthly'].includes(target) ? await scheduler.runCadence(target as Cadence) : [await scheduler.runJob(target)];
        for (const r of results) console.log(`${r.status === 'succeeded' ? '✓' : r.status === 'disabled' ? '-' : '✗'} ${r.name}: ${'result' in r ? r.result : 'error' in r ? r.error : r.status}`);
        break;
      }
      case 'make-admin': {
        const email = args[0]?.toLowerCase();
        if (!email) throw new Error('Usage: make-admin <email>');
        const res = await db.users.updateOne({ email }, { $addToSet: { roles: 'admin' } });
        if (!res.matchedCount) throw new Error(`No user with email ${email}`);
        console.log(`${email} is now an admin`);
        break;
      }
      default:
        console.log(USAGE);
        process.exitCode = 1;
    }
  } finally {
    await app.get(OrchestratorService).drain();
    await app.close();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
