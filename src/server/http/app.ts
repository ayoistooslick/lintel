import { Hono } from "hono";
import { config } from "../config";
import { AppError } from "../lib/errors";
import { createLogger } from "../lib/logger";
import { rateLimit } from "../lib/ratelimit";
import {
  SESSION_COOKIE,
  getUserByToken,
  parseCookies,
  touchSession,
  type UserRow,
} from "../auth/sessions";
import { registerAuthRoutes } from "../auth/routes";
import { registerAccountRoutes } from "../account/routes";
import { registerInstanceRoutes } from "../instances/routes";
import { registerSetupRoutes } from "../setup/routes";
import { registerMaintenanceRoutes } from "../maintenance/routes";
import { registerAdminRoutes } from "../admin/routes";
import { registerMetaRoutes } from "../meta/routes";

const log = createLogger("http");

export type AppEnv = {
  Variables: {
    user: UserRow | null;
  };
};

type HeaderSource = Headers | Record<string, string | undefined>;

function headerGet(headers: HeaderSource, key: string): string | null {
  if (headers instanceof Headers) return headers.get(key);
  return headers[key] ?? headers[key.toLowerCase()] ?? null;
}

export function clientIp(headers: HeaderSource, fallback = "unknown"): string {
  const fwd = headerGet(headers, "x-forwarded-for");
  if (fwd) return fwd.split(",")[0]!.trim();
  return fallback;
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
  const host = headerGet(headers, "host");
  const expected = new URL(config.baseUrl).host;
  if (originHost !== host && originHost !== expected) {
    throw new AppError("forbidden", "Cross-origin request rejected");
  }
}

export function createApp(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.use("/api/*", async (c, next) => {
    enforceSameOrigin(c.req.method, c.req.header());
    const token = parseCookies(c.req.header("cookie"))[SESSION_COOKIE];
    const user = token ? getUserByToken(token) : null;
    if (user && token) touchSession(token);
    c.set("user", user);
    await next();
  });

  app.onError((err, c) => {
    if (err instanceof AppError) {
      if (err.code === "rate_limited") {
        c.header("Retry-After", String((err.details as { retryAfterSeconds?: number })?.retryAfterSeconds ?? 60));
      }
      return c.json({ error: { code: err.code, message: err.message, details: err.details } }, err.status as 400);
    }
    log.error("unhandled error", { message: err.message, stack: err.stack, path: c.req.path });
    return c.json({ error: { code: "internal", message: "Internal server error" } }, 500);
  });

  app.notFound((c) => {
    return c.json({ error: { code: "not_found", message: `No route for ${c.req.method} ${c.req.path}` } }, 404);
  });

  // Simple per-IP limiter for the whole API surface (generous).
  app.use("/api/*", async (c, next) => {
    const ip = clientIp(c.req.header());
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
  registerSetupRoutes(app);
  registerMaintenanceRoutes(app);
  registerAdminRoutes(app);

  return app;
}
