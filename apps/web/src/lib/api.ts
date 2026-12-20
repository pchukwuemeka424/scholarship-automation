export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

const BASE = "/api/v1";
let csrfPromise: Promise<string> | null = null;

function readCookie(name: string): string | null {
  const m = document.cookie.match(new RegExp(`(?:^|; )${name}=([^;]*)`));
  return m ? decodeURIComponent(m[1]) : null;
}

async function csrfToken(): Promise<string> {
  const existing = readCookie("sp_csrf");
  if (existing) return existing;
  csrfPromise ??= fetch(`${BASE}/auth/csrf`, { credentials: "same-origin" })
    .then((r) => r.json())
    .then((d: { csrfToken?: string }) => d.csrfToken ?? readCookie("sp_csrf") ?? "")
    .finally(() => {
      csrfPromise = null;
    });
  return csrfPromise;
}

async function parseError(res: Response): Promise<ApiError> {
  let body: { message?: string | string[]; code?: string; issues?: unknown } = {};
  try {
    body = await res.json();
  } catch {
    /* non-JSON error */
  }
  const message = Array.isArray(body.message) ? body.message.join("; ") : (body.message ?? res.statusText ?? "Request failed");
  return new ApiError(res.status, message, body.code, body.issues);
}

type Body = Record<string, unknown> | unknown[] | FormData | undefined;

export async function request<T = unknown>(method: string, path: string, body?: Body): Promise<T> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (method !== "GET") headers["x-csrf-token"] = await csrfToken();
  if (body !== undefined && !(body instanceof FormData)) headers["content-type"] = "application/json";
  const res = await fetch(`${BASE}${path}`, {
    method,
    credentials: "same-origin",
    headers,
    body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
  });
  if (!res.ok) {
    const err = await parseError(res);
    const onAuthPage = ["/login", "/register", "/mfa"].includes(window.location.pathname);
    if (res.status === 401 && !onAuthPage && !["/auth/login", "/auth/register", "/auth/mfa/verify"].includes(path)) {
      const next = encodeURIComponent(window.location.pathname);
      window.location.assign(err.code === "MFA_REQUIRED" ? `/mfa?next=${next}` : `/login?next=${next}`);
    }
    throw err;
  }
  if (res.status === 204) return undefined as T;
  const type = res.headers.get("content-type") ?? "";
  return (type.includes("application/json") ? res.json() : res.text()) as Promise<T>;
}

export const api = {
  get: <T = unknown>(path: string) => request<T>("GET", path),
  post: <T = unknown>(path: string, body?: Body) => request<T>("POST", path, body ?? {}),
  patch: <T = unknown>(path: string, body?: Body) => request<T>("PATCH", path, body ?? {}),
  put: <T = unknown>(path: string, body?: Body) => request<T>("PUT", path, body ?? {}),
  del: <T = unknown>(path: string, body?: Body) => request<T>("DELETE", path, body),
};

export function qs(params: Record<string, string | number | boolean | undefined | null>) {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") s.set(k, String(v));
  const out = s.toString();
  return out ? `?${out}` : "";
}

export function errorMessage(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.code === "AI_NOT_CONFIGURED") return "AI features are not configured on this server (OPENROUTER_API_KEY or OPENAI_API_KEY missing). You can still do this manually.";
    if (e.code === "EMAIL_NOT_CONFIGURED") return "Outbound email is not configured on this server (SMTP settings missing).";
    if (Array.isArray(e.details) && e.details.length > 0) {
      const reasons = e.details
        .map((d) => (d && typeof d === "object" && "message" in d ? String((d as { message: unknown }).message) : ""))
        .filter(Boolean);
      if (reasons.length > 0) return reasons.join(" ");
    }
    return e.message;
  }
  return e instanceof Error ? e.message : "Something went wrong";
}
