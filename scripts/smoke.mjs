#!/usr/bin/env node
// End-to-end smoke test against a running deployment (web + API + database).
// Creates a throwaway account, exercises the core read paths, then deletes the account.
// Usage: BASE_URL=https://app.example.org node scripts/smoke.mjs
const BASE = (process.env.BASE_URL ?? 'http://127.0.0.1:3100').replace(/\/$/, '');
const jar = new Map();
let csrf = '';

async function call(method, path, body) {
  const headers = { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (method !== 'GET') headers['x-csrf-token'] = csrf;
  const res = await fetch(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
  for (const c of res.headers.getSetCookie?.() ?? []) {
    const [pair] = c.split(';');
    const i = pair.indexOf('=');
    jar.set(pair.slice(0, i), pair.slice(i + 1));
  }
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json };
}

const results = [];
async function step(name, fn) {
  const t = Date.now();
  try {
    await fn();
    results.push({ step: name, ok: true, ms: Date.now() - t });
  } catch (e) {
    results.push({ step: name, ok: false, ms: Date.now() - t, error: e.message });
    throw e;
  }
}
const expect = (cond, msg) => { if (!cond) throw new Error(msg); };

const email = `smoke+${Date.now()}@example.org`;
const password = `Smoke-${Math.random().toString(36).slice(2)}-A1`;
let registered = false;

try {
  await step('web app serves the sign-in page', async () => {
    const r = await call('GET', '/login');
    expect(r.status === 200 && String(r.body).includes('<html'), `GET /login -> ${r.status}`);
  });
  await step('API health', async () => {
    const r = await call('GET', '/api/v1/health');
    expect(r.status === 200, `health -> ${r.status} ${JSON.stringify(r.body)}`);
  });
  await step('CSRF token issued', async () => {
    const r = await call('GET', '/api/v1/auth/csrf');
    csrf = r.body.csrfToken;
    expect(csrf, 'no csrf token');
  });
  await step('register throwaway account', async () => {
    const r = await call('POST', '/api/v1/auth/register', { email, password, name: 'Smoke Test', acceptTerms: true });
    expect(r.status === 201, `register -> ${r.status} ${JSON.stringify(r.body)}`);
    registered = true;
  });
  await step('session works', async () => {
    const r = await call('GET', '/api/v1/auth/me');
    expect(r.status === 200 && r.body.email === email, `me -> ${r.status}`);
  });
  await step('AI permissions default to denied', async () => {
    const r = await call('GET', '/api/v1/privacy/permissions');
    expect(r.status === 200 && r.body.scopes.every((s) => !s.granted), 'unexpected default permissions');
  });
  await step('dashboard, opportunities and activity load', async () => {
    for (const p of ['/api/v1/dashboard', '/api/v1/opportunities?page=1&pageSize=5', '/api/v1/agents/activity', '/api/v1/automation/status', '/api/v1/notifications']) {
      const r = await call('GET', p);
      expect(r.status === 200, `${p} -> ${r.status}`);
    }
  });
} catch {
  // reported below
} finally {
  if (registered) {
    await step('delete throwaway account', async () => {
      const r = await call('DELETE', '/api/v1/privacy/account', { confirm: 'DELETE MY ACCOUNT' });
      expect(r.status === 200, `delete -> ${r.status}`);
    }).catch(() => undefined);
  }
  console.table(results);
  const failed = results.filter((r) => !r.ok);
  if (failed.length) {
    console.error(`Smoke test FAILED against ${BASE}`);
    process.exit(1);
  }
  console.log(`Smoke test passed against ${BASE}`);
}
