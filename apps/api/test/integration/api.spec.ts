import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import JSZip from 'jszip';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { totpCode } from '../../src/common/totp';
import { resetEnvCache } from '../../src/config/env';
import { Db } from '../../src/database/database.service';
import { createApp } from '../../src/main';

let mongo: MongoMemoryServer;
let app: INestApplication;
let db: Db;
const PASSWORD = 'Scholar-Pilot-2026';

type Agent = ReturnType<typeof request.agent>;
interface Client {
  agent: Agent;
  csrf: string;
  id: string;
  email: string;
}

async function csrfFor(agent: Agent) {
  const res = await agent.get('/api/v1/auth/csrf').expect(200);
  return res.body.csrfToken as string;
}

let counter = 0;
/** A fresh client with its own source IP, so per-IP rate limits apply per test user. */
function client(): Agent {
  return request.agent(app.getHttpServer()).set('X-Forwarded-For', `203.0.113.${(++counter % 250) + 1}`);
}

async function signUp(): Promise<Client> {
  const agent = client();
  const csrf = await csrfFor(agent);
  const email = `user${++counter}.${Date.now()}@example.org`;
  const res = await agent.post('/api/v1/auth/register').set('x-csrf-token', csrf).send({ email, password: PASSWORD, name: 'Test User', acceptTerms: true }).expect(201);
  return { agent, csrf, id: res.body.id, email };
}

async function docx() {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<Types/>');
  zip.file('word/document.xml', '<w:document><w:body><w:p><w:t>Amara Okafor UNIQUE-PLAINTEXT-MARKER</w:t></w:p></w:body></w:document>');
  return zip.generateAsync({ type: 'nodebuffer' });
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri('scholarpilot_test');
  resetEnvCache();
  app = await createApp();
  await app.init();
  db = app.get(Db);
});

afterAll(async () => {
  await app?.close();
  await mongo?.stop();
});

describe('platform hardening', () => {
  it('sets security headers and hides the framework', async () => {
    const res = await request(app.getHttpServer()).get('/api/v1/health');
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-security-policy']).toContain("default-src 'none'");
  });

  it('requires authentication for private endpoints', async () => {
    for (const path of ['/api/v1/auth/me', '/api/v1/profile', '/api/v1/applications', '/api/v1/dashboard', '/api/v1/privacy/export']) {
      await request(app.getHttpServer()).get(path).expect(401);
    }
  });
});

describe('authentication', () => {
  it('rejects state-changing requests without a matching CSRF token', async () => {
    const agent = client();
    await csrfFor(agent);
    await agent.post('/api/v1/auth/register').send({ email: 'nocsrf@example.org', password: PASSWORD, acceptTerms: true }).expect(403);
    await agent.post('/api/v1/auth/register').set('x-csrf-token', 'forged').send({ email: 'nocsrf@example.org', password: PASSWORD, acceptTerms: true }).expect(403);
  });

  it('enforces password strength and terms acceptance', async () => {
    const agent = client();
    const csrf = await csrfFor(agent);
    await agent.post('/api/v1/auth/register').set('x-csrf-token', csrf).send({ email: 'weak@example.org', password: 'password', acceptTerms: true }).expect(400);
    await agent.post('/api/v1/auth/register').set('x-csrf-token', csrf).send({ email: 'weak@example.org', password: PASSWORD, acceptTerms: false }).expect(400);
  });

  it('registers, never exposes secrets, and records consents', async () => {
    const u = await signUp();
    const me = await u.agent.get('/api/v1/auth/me').expect(200);
    expect(me.body.email).toBe(u.email);
    expect(JSON.stringify(me.body)).not.toMatch(/passwordHash|scrypt|secretEnc/);
    const consents = await u.agent.get('/api/v1/privacy/consents').expect(200);
    expect(JSON.stringify(consents.body)).toMatch(/model_training/);
  });

  it('rate-limits registration attempts per client', async () => {
    const agent = client();
    const csrf = await csrfFor(agent);
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      statuses.push((await agent.post('/api/v1/auth/register').set('x-csrf-token', csrf).send({ email: `burst${i}@example.org`, password: 'short' })).status);
    }
    expect(statuses.slice(0, 5).every((s) => s === 400)).toBe(true);
    expect(statuses[5]).toBe(429);
  });

  it('rejects NoSQL operator injection in login', async () => {
    const agent = client();
    const csrf = await csrfFor(agent);
    await agent.post('/api/v1/auth/login').set('x-csrf-token', csrf).send({ email: { $ne: null }, password: { $ne: null } }).expect(400);
  });

  it('uses a generic error and locks the account after repeated failures', async () => {
    const u = await signUp();
    const agent = client();
    const csrf = await csrfFor(agent);
    const unknown = await agent.post('/api/v1/auth/login').set('x-csrf-token', csrf).send({ email: 'nobody@example.org', password: 'x' }).expect(401);
    for (let i = 0; i < 5; i++) {
      const bad = await agent.post('/api/v1/auth/login').set('x-csrf-token', csrf).send({ email: u.email, password: 'Wrong-Password-1' }).expect(401);
      if (i === 0) expect(bad.body.message).toBe(unknown.body.message);
    }
    const locked = await agent.post('/api/v1/auth/login').set('x-csrf-token', csrf).send({ email: u.email, password: PASSWORD }).expect(401);
    expect(locked.body.message).toMatch(/locked/i);
  });

  it('revokes the session on logout', async () => {
    const u = await signUp();
    await u.agent.post('/api/v1/auth/logout').set('x-csrf-token', u.csrf).expect(200);
    await u.agent.get('/api/v1/auth/me').expect(401);
  });

  it('enforces TOTP multi-factor authentication', async () => {
    const u = await signUp();
    const { body: setup } = await u.agent.post('/api/v1/auth/mfa/setup').set('x-csrf-token', u.csrf).expect(201);
    await u.agent.post('/api/v1/auth/mfa/enable').set('x-csrf-token', u.csrf).send({ code: '000000' }).expect(400);
    await u.agent.post('/api/v1/auth/mfa/enable').set('x-csrf-token', u.csrf).send({ code: totpCode(setup.secret) }).expect(200);

    const agent = client();
    const csrf = await csrfFor(agent);
    const login = await agent.post('/api/v1/auth/login').set('x-csrf-token', csrf).send({ email: u.email, password: PASSWORD }).expect(200);
    expect(login.body.mfaRequired).toBe(true);
    const blocked = await agent.get('/api/v1/auth/me').expect(401);
    expect(blocked.body.code ?? blocked.body.message?.code ?? JSON.stringify(blocked.body)).toMatch(/MFA_REQUIRED/);
    await agent.post('/api/v1/auth/mfa/verify').set('x-csrf-token', csrf).send({ code: '123456' }).expect(401);
    await agent.post('/api/v1/auth/mfa/verify').set('x-csrf-token', csrf).send({ code: totpCode(setup.secret) }).expect(200);
    await agent.get('/api/v1/auth/me').expect(200);
  });
});

describe('authorisation and tenant isolation', () => {
  it('prevents one user from reading or modifying another user\'s application', async () => {
    const alice = await signUp();
    const mallory = await signUp();
    const opp = await db.opportunities.create({ title: 'Test studentship', sourceUrl: 'https://funder.example.org/s', sourceKey: 'test', fingerprint: `fp-${Date.now()}` });
    const appDoc = await db.applications.create({ userId: alice.id, opportunityId: opp._id });
    const id = String(appDoc._id);

    await alice.agent.get(`/api/v1/applications/${id}`).expect(200);
    await mallory.agent.get(`/api/v1/applications/${id}`).expect(404);
    await mallory.agent.patch(`/api/v1/applications/${id}`).set('x-csrf-token', mallory.csrf).send({ notes: 'pwned' }).expect((r) => expect([400, 404]).toContain(r.status));
    await mallory.agent.post(`/api/v1/applications/${id}/status`).set('x-csrf-token', mallory.csrf).send({ to: 'withdrawn' }).expect(404);
    const list = await mallory.agent.get('/api/v1/applications').expect(200);
    expect(list.body.total).toBe(0);
    expect((await db.applications.findById(id).lean())?.status).not.toBe('withdrawn');
  });

  it('rejects malformed object ids', async () => {
    const u = await signUp();
    await u.agent.get('/api/v1/applications/not-an-id').expect(400);
    await u.agent.get('/api/v1/applications/{"$gt":""}').expect(400);
  });

  it('blocks administrator endpoints for ordinary users', async () => {
    const u = await signUp();
    await u.agent.get('/api/v1/admin/schedules').expect(403);
  });
});

describe('AI permission gateway', () => {
  it('denies agent access to profile data until the user grants it, and audits the denial', async () => {
    const u = await signUp();
    const perms = await u.agent.get('/api/v1/privacy/permissions').expect(200);
    expect(perms.body.scopes.every((s: { granted: boolean }) => !s.granted)).toBe(true);

    const res = await u.agent.post('/api/v1/cv/gap-analysis').set('x-csrf-token', u.csrf).send({}).expect(403);
    expect(JSON.stringify(res.body)).toMatch(/permission/i);
    const denied = await db.auditLogs.findOne({ userId: u.id, action: 'ai_permission.denied' }).lean();
    expect(denied).toBeTruthy();
  });

  it('revoking access removes every granted scope', async () => {
    const u = await signUp();
    await u.agent.patch('/api/v1/privacy/permissions').set('x-csrf-token', u.csrf).send({ scopes: { research_interests: true } }).expect(200);
    await u.agent.post('/api/v1/privacy/revoke').set('x-csrf-token', u.csrf).expect(200);
    const perms = await u.agent.get('/api/v1/privacy/permissions').expect(200);
    expect(perms.body.scopes.some((s: { granted: boolean }) => s.granted)).toBe(false);
  });
});

describe('CV upload security', () => {
  it('rejects executables disguised as PDFs', async () => {
    const u = await signUp();
    await u.agent.post('/api/v1/cv/upload').set('x-csrf-token', u.csrf).attach('file', Buffer.from('MZ\x90\x00\x03 this is a PE executable'), { filename: 'cv.pdf', contentType: 'application/pdf' }).expect(400);
    expect(await db.cvDocuments.countDocuments({ userId: u.id })).toBe(0);
  });

  it('rejects PDFs containing JavaScript', async () => {
    const u = await signUp();
    const res = await u.agent.post('/api/v1/cv/upload').set('x-csrf-token', u.csrf).attach('file', Buffer.from('%PDF-1.7\n1 0 obj << /OpenAction << /S /JavaScript /JS (app.alert(1)) >> >> endobj'), { filename: 'cv.pdf', contentType: 'application/pdf' }).expect(400);
    expect(res.body.message).toMatch(/security scanning/);
  });

  it('rejects extension/content mismatches regardless of the declared MIME type', async () => {
    const u = await signUp();
    await u.agent.post('/api/v1/cv/upload').set('x-csrf-token', u.csrf).attach('file', await docx(), { filename: 'cv.pdf', contentType: 'application/pdf' }).expect(400);
  });

  it('stores accepted CVs encrypted at rest', async () => {
    const u = await signUp();
    await u.agent.post('/api/v1/cv/upload').set('x-csrf-token', u.csrf).attach('file', await docx(), { filename: 'my cv.docx', contentType: 'application/octet-stream' }).expect(201);
    const doc = await db.cvDocuments.findOne({ userId: u.id }).lean();
    expect(doc?.mimeType).toMatch(/wordprocessingml/);
    const raw = await readFile(join(process.env.STORAGE_LOCAL_DIR!, doc!.storageKey));
    expect(raw.includes('UNIQUE-PLAINTEXT-MARKER')).toBe(false);
    expect(raw.subarray(0, 2).toString('latin1')).not.toBe('PK');
  });
});

describe('account deletion', () => {
  it('requires explicit confirmation and then removes access', async () => {
    const u = await signUp();
    await u.agent.delete('/api/v1/privacy/account').set('x-csrf-token', u.csrf).send({ confirm: 'yes' }).expect(400);
    await u.agent.delete('/api/v1/privacy/account').set('x-csrf-token', u.csrf).send({ confirm: 'DELETE MY ACCOUNT' }).expect(200);
    await u.agent.get('/api/v1/auth/me').expect(401);
  });
});
