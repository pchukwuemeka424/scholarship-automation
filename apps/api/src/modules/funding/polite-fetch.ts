import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { env } from '../../config/env';

const robotsCache = new Map<string, { rules: { allow: boolean; path: string }[]; fetchedAt: number }>();
const lastHit = new Map<string, number>();
const MIN_INTERVAL_MS = 1500;

export class FetchBlockedError extends Error {}

export function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
  }
  const v6 = ip.toLowerCase();
  if (v6.startsWith('::ffff:')) return isPrivateAddress(v6.slice(7));
  return v6 === '::' || v6 === '::1' || /^f[cd]/.test(v6) || /^fe[89ab]/.test(v6) || v6.startsWith('ff');
}

/** Rejects non-http(s) URLs and hosts that resolve to private, loopback or link-local addresses (SSRF guard). */
export async function assertPublicUrl(url: string): Promise<URL> {
  const u = new URL(url);
  if (!['http:', 'https:'].includes(u.protocol)) throw new FetchBlockedError('Only http(s) URLs are allowed');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local')) throw new FetchBlockedError('Private network addresses are not allowed');
  const addresses = isIP(host) ? [host] : (await lookup(host, { all: true }).catch(() => { throw new FetchBlockedError(`Cannot resolve ${host}`); })).map((a) => a.address);
  if (addresses.some(isPrivateAddress)) throw new FetchBlockedError('Private network addresses are not allowed');
  return u;
}

async function loadRobots(origin: string) {
  const cached = robotsCache.get(origin);
  if (cached && Date.now() - cached.fetchedAt < 6 * 3600_000) return cached.rules;
  const rules: { allow: boolean; path: string }[] = [];
  try {
    const res = await fetch(`${origin}/robots.txt`, { headers: { 'user-agent': env().CONNECTOR_USER_AGENT }, signal: AbortSignal.timeout(10_000) });
    if (res.ok) {
      let applies = false;
      for (const raw of (await res.text()).split('\n')) {
        const line = raw.replace(/#.*/, '').trim();
        const [k, ...rest] = line.split(':');
        const v = rest.join(':').trim();
        if (/^user-agent$/i.test(k)) applies = v === '*' || /scholarpilot/i.test(v);
        else if (applies && /^disallow$/i.test(k) && v) rules.push({ allow: false, path: v });
        else if (applies && /^allow$/i.test(k) && v) rules.push({ allow: true, path: v });
      }
    }
  } catch {
    /* unreachable robots.txt is treated as no restrictions */
  }
  robotsCache.set(origin, { rules, fetchedAt: Date.now() });
  return rules;
}

function pathMatches(pattern: string, path: string) {
  const re = new RegExp('^' + pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\\\$$/, '$'));
  return re.test(path);
}

export async function robotsAllowed(url: string): Promise<boolean> {
  const u = new URL(url);
  const rules = await loadRobots(u.origin);
  const path = u.pathname + u.search;
  let best: { allow: boolean; path: string } | undefined;
  for (const r of rules) if (pathMatches(r.path, path) && (!best || r.path.length > best.path.length)) best = r;
  return best ? best.allow : true;
}

async function throttle(host: string) {
  const wait = (lastHit.get(host) ?? 0) + MIN_INTERVAL_MS - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastHit.set(host, Date.now());
}

export interface PoliteResponse {
  status: number;
  finalUrl: string;
  contentType: string;
  body: string;
}

/** HTTP GET/POST that honours robots.txt, identifies itself, rate-limits per host and caps size. */
export async function politeFetch(
  url: string,
  init: { method?: 'GET' | 'POST' | 'HEAD'; body?: string; headers?: Record<string, string>; skipRobots?: boolean; maxBytes?: number; timeoutMs?: number } = {},
): Promise<PoliteResponse> {
  const u = await assertPublicUrl(url);
  if (!init.skipRobots && !(await robotsAllowed(url))) throw new FetchBlockedError(`robots.txt disallows ${u.pathname}`);
  await throttle(u.host);
  let current = url;
  let res: Response;
  for (let hop = 0; ; hop++) {
    res = await fetch(current, {
      method: hop === 0 ? (init.method ?? 'GET') : 'GET',
      body: hop === 0 ? init.body : undefined,
      redirect: 'manual',
      headers: { 'user-agent': env().CONNECTOR_USER_AGENT, accept: 'text/html,application/json,application/xml;q=0.9,*/*;q=0.5', ...init.headers },
      signal: AbortSignal.timeout(init.timeoutMs ?? 30_000),
    });
    const location = res.headers.get('location');
    if (res.status < 300 || res.status >= 400 || !location) break;
    if (hop >= 5) throw new FetchBlockedError('Too many redirects');
    current = (await assertPublicUrl(new URL(location, current).toString())).toString();
  }
  const max = init.maxBytes ?? 3 * 1024 * 1024;
  let body = '';
  if (init.method !== 'HEAD' && res.body) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > max) {
        await reader.cancel();
        break;
      }
      body += decoder.decode(value, { stream: true });
    }
  }
  return { status: res.status, finalUrl: current, contentType: res.headers.get('content-type') ?? '', body };
}
