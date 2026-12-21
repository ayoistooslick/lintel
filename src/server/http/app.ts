import { Hono, type Context } from "hono";
import crypto from "node:crypto";
import { config } from "../config";
import { AppError } from "../lib/errors";
import { createLogger } from "../lib/logger";
import { rateLimit } from "../lib/ratelimit";
import { isTrustedProxy } from "../lib/net";
import { requirePermission } from "../lib/guards";
import type { AccountPermissionId } from "../../shared/permissions";
import {
  SESSION_COOKIE,
  getUserByToken,
  parseCookies,
  refreshSessionCookie,
  touchSession,
  type UserRow,
} from "../auth/sessions";
import { registerAuthRoutes } from "../auth/routes";
import { registerAccountRoutes } from "../account/routes";
import { registerInstanceRoutes } from "../instances/routes";
import { registerTournamentRoutes } from "../instances/tournamentRoutes";
import { registerSetupRoutes } from "../setup/routes";
import { registerMaintenanceRoutes } from "../maintenance/routes";
import { registerAdminRoutes } from "../admin/routes";
import { registerMetaRoutes } from "../meta/routes";
import { registerAiRoutes } from "../ai/routes";
import { registerBillingRoutes } from "../billing/routes";
import { registerNotificationRoutes } from "../notifications/routes";

const log = createLogger("http");

export type AppEnv = {
  Variables: {
    user: UserRow | null;
    /** Correlation id for logs and support requests; also returned as X-Request-Id. */
    requestId: string;
  };
  /** `peerAddress` is the real socket address, injected by the HTTP server. */
  Bindings: {
    peerAddress?: string;
  };
};

type HeaderSource = Headers | Record<string, string | undefined>;

function headerGet(headers: HeaderSource, key: string): string | null {
  if (headers instanceof Headers) return headers.get(key);
  return headers[key] ?? headers[key.toLowerCase()] ?? null;
}

function firstForwardedFor(headers: HeaderSource): string | null {
  const fwd = headerGet(headers, "x-forwarded-for");
  if (!fwd) return null;
  const first = fwd.split(",")[0]!.trim();
  return first === "" ? null : first;
}

/**
 * The caller's address, used for rate limiting and audit records.
 *
 * X-Forwarded-For is only believed when the request came from a proxy the
 * operator named in LINTEL_TRUSTED_PROXIES (loopback by default). Otherwise
 * anyone could send their own value and get a fresh rate-limit budget per
 * request. Requests made in-process (tests, direct handler calls) have no
 * socket address and are trusted, since there is nothing to spoof.
 */
export function clientIp(c: Context<AppEnv>, fallback = "unknown"): string {
  const headers = c.req.header();
  const peer = c.env?.peerAddress ?? "";
  if (peer === "") return firstForwardedFor(headers) ?? fallback;
  if (isTrustedProxy(peer, config.trustedProxies)) return firstForwardedFor(headers) ?? peer;
  return peer;
}

/** Reject cross-origin state-changing requests (CSRF defense). */
function enforceSameOrigin(method: string, headers: HeaderSource): void {
  if (["GET", "HEAD", "OPTIONS"].includes(method)) return;
  const origin = headerGet(headers, "origin");
  if (!origin) return; // non-browser clients; cookies are SameSite=Lax anyway
  let originHost: string | null = null;
  try {
    originHost = new URL(origin).host;
  } catch {
    throw new AppError("forbidden", "Invalid Origin header");
  }
  // A tournament hostname is a real origin for the same app: its pages call
  // `/api/*` on that hostname, and the proxy records the original host in
  // X-Forwarded-Host when it forwards the request. Both are accepted; any
  // other origin is not.
  const host = headerGet(headers, "x-forwarded-host")?.split(",")[0]?.trim() || headerGet(headers, "host");
  const expected = new URL(config.baseUrl).host;
  if (originHost !== host && originHost !== expected) {
    throw new AppError("forbidden", "Cross-origin request rejected");
  }
}

/** Security headers for JSON API responses and the SPA shell. */
export function securityHeaders(): Record<string, string> {
  return {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "X-Frame-Options": "DENY",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    ...(config.isProduction
      ? { "Strict-Transport-Security": "max-age=31536000; includeSubDomains" }
      : {}),
    // Start in report-only mode so production traffic can reveal legitimate
    // third-party requirements before an enforcing CSP is introduced.
    "Content-Security-Policy-Report-Only":
      "default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; form-action 'self' https:; script-src 'self' 'unsafe-inline' https:; style-src 'self' 'unsafe-inline' https:; img-src 'self' data: blob: https:; font-src 'self' data: https:; connect-src 'self' https: wss:",
  };
}

/**
 * Map a request to the independently configurable account permission that
 * governs it. Normal reads stay available; restricted actions are refused on
 * the server before the route handler runs.
 */
export function requiredPermissionForRequest(method: string, path: string): AccountPermissionId | null {
  const upper = method.toUpperCase();
  if (upper === "GET" || upper === "HEAD" || upper === "OPTIONS") {
    if (/^\/api\/instances\/[^/]+\/tabbycat-credentials/.test(path)) return "tournament.manage";
    return null;
  }
  if (path === "/api/ai/chat") return "assistant.use";
  if (path === "/api/instances" && upper === "POST") return "tournament.create";
  if (
    /^\/api\/(backups|schedules)(\/|$)/.test(path) ||
    /^\/api\/instances\/[^/]+\/(backups|tasks|health-check|diagnostics|updates|update|schedules)(\/|$)/.test(path)
  ) {
    return "maintenance.use";
  }
  if (
    /^\/api\/(setup|uploads)(\/|$)/.test(path) ||
    /^\/api\/instances\/[^/]+\/(setup|uploads|tournament-settings|tournament|institutions|teams|adjudicators|venues|rounds|motions|draw|standings)(\/|$)/.test(path)
  ) {
    return "tournament.content";
  }
  if (/^\/api\/instances(\/|$)/.test(path)) return "tournament.manage";
  return null;
}

export function createApp(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  // One structured log line per API request, with a correlation id. A caller
  // may supply an id, but only a short safe token is accepted. Paths are logged
  // without their query string so tokens in query parameters never reach logs.
  app.use("/api/*", async (c, next) => {
    const supplied = (c.req.header("x-request-id") ?? "").trim();
    const requestId = /^[A-Za-z0-9._-]{1,64}$/.test(supplied) ? supplied : `req_${crypto.randomUUID()}`;
    c.set("requestId", requestId);
    c.header("X-Request-Id", requestId);
    const startedAt = Date.now();
    await next();
    const status = c.res.status;
    const meta = {
      requestId,
      method: c.req.method,
      path: c.req.path,
      status,
      durationMs: Date.now() - startedAt,
      userId: c.get("user")?.id ?? null,
    };
    if (status >= 500) log.error("api request failed", meta);
    else if (status >= 400) log.warn("api request rejected", meta);
    else log.info("api request completed", meta);
  });

  app.use("/api/*", async (c, next) => {
    enforceSameOrigin(c.req.method, c.req.header());
    const token = parseCookies(c.req.header("cookie"))[SESSION_COOKIE];
    const user = token ? await getUserByToken(token) : null;
    if (user && token) void touchSession(token).catch(() => undefined);
    c.set("user", user);
    await next();
    if (user && token && !c.res.headers.has("set-cookie")) {
      // Keep the persistent cookie fresh for the browser's 400-day cap. The
      // session row itself has no routine expiry, so deployments and idle
      // periods do not sign the user out. Logout and password change set their
      // own Set-Cookie header, so never overwrite those.
      c.res.headers.set("Set-Cookie", refreshSessionCookie(token));
    }
  });

  // Independent permission restrictions are enforced server-side for every
  // restricted action, regardless of what the frontend shows or hides.
  app.use("/api/*", async (c, next) => {
    const user = c.get("user");
    if (!user) return next();
    const permission = requiredPermissionForRequest(c.req.method, c.req.path);
    if (permission) requirePermission(c, permission);
    return next();
  });

  app.use("/api/*", async (c, next) => {
    await next();
    for (const [key, value] of Object.entries(securityHeaders())) {
      if (!c.res.headers.has(key)) c.res.headers.set(key, value);
    }
  });

  app.onError((err, c) => {
    if (err instanceof AppError) {
      if (err.code === "rate_limited") {
        c.header("Retry-After", String((err.details as { retryAfterSeconds?: number })?.retryAfterSeconds ?? 60));
      }
      return c.json({ error: { code: err.code, message: err.message, details: err.details } }, err.status as 400);
    }
    log.error("unhandled error", {
      requestId: c.get("requestId") ?? null,
      message: err.message,
      stack: err.stack,
      path: c.req.path,
    });
    return c.json({ error: { code: "internal", message: "Internal server error" } }, 500);
  });

  app.notFound((c) => {
    return c.json({ error: { code: "not_found", message: `No route for ${c.req.method} ${c.req.path}` } }, 404);
  });

  // Simple per-IP limiter for the whole API surface (generous).
  app.use("/api/*", async (c, next) => {
    const ip = clientIp(c);
    const result = rateLimit(`api:${ip}`, 600, 60_000);
    if (!result.ok) {
      throw new AppError("rate_limited", "Too many requests", { retryAfterSeconds: result.retryAfterSeconds });
    }
    await next();
  });

  registerMetaRoutes(app);
  registerAuthRoutes(app);
  registerAccountRoutes(app);
  registerInstanceRoutes(app);
  registerTournamentRoutes(app);
  registerSetupRoutes(app);
  registerMaintenanceRoutes(app);
  registerAdminRoutes(app);
  registerAiRoutes(app);
  registerBillingRoutes(app);
  registerNotificationRoutes(app);

  return app;
}
