import http from "node:http";
import path from "node:path";
import { createReadStream, existsSync, statSync } from "node:fs";
import { getInstanceBySlug, type InstanceRow } from "../instances/service";
import { parseCookies, SESSION_COOKIE, getUserByToken } from "../auth/sessions";
import { createLogger } from "../lib/logger";

const log = createLogger("proxy");

/**
 * Serve an instance at /t/<slug>/... The prefix is stripped before the
 * request reaches gunicorn (Django runs with FORCE_SCRIPT_NAME=/t/<slug>),
 * except for static asset requests which keep the prefix so WhiteNoise's
 * STATIC_URL match succeeds. Media files are served by Lintel directly.
 */
export async function handleTournamentRequest(req: Request, url: URL): Promise<Response | null> {
  const match = /^\/t\/([a-z0-9-]+)(\/.*)?$/.exec(url.pathname);
  if (!match) return null;
  const slug = match[1]!;
  const rest = match[2] ?? "/";

  const instance = getInstanceBySlug(slug);
  if (!instance) {
    return notFoundResponse(`No tournament is hosted at /t/${slug}/`);
  }

  if (!instance.is_public) {
    const cookies = parseCookies(req.headers.get("cookie") ?? undefined);
    const token = cookies[SESSION_COOKIE];
    const user = token ? getUserByToken(token) : null;
    if (!user) {
      return new Response(
        `<!doctype html><html><body style="font-family:system-ui;background:#0b0f14;color:#e6edf3;display:grid;place-items:center;height:100vh;margin:0"><div style="text-align:center"><h1 style="font-size:20px">Sign in to view this tournament</h1><p><a style="color:#f2a950" href="/auth?returnTo=/t/${slug}/">Sign in to Lintel</a></p></div></body></html>`,
        { status: 401, headers: { "Content-Type": "text/html; charset=utf-8" } },
      );
    }
    if (user.id !== instance.user_id && user.role !== "admin") {
      return notFoundResponse("You do not have access to this tournament");
    }
  }

  // Media: served by Lintel from the instance's persistent media directory.
  if (rest === "/media" || rest.startsWith("/media/")) {
    return serveMedia(instance, rest.replace(/^\/media\/?/, ""));
  }

  if (["stopped", "failed", "deleting", "deleted", "pending"].includes(instance.status) || !instance.pid) {
    return new Response(
      `<!doctype html><html><body style="font-family:system-ui;background:#0b0f14;color:#e6edf3;display:grid;place-items:center;height:100vh;margin:0"><div style="text-align:center"><h1 style="font-size:20px">This tournament is ${instance.status}</h1><p style="opacity:.7">Start it from the Hosting page in Lintel.</p></div></body></html>`,
      { status: 503, headers: { "Content-Type": "text/html; charset=utf-8" } },
    );
  }

  const keepPrefix = rest === "/static" || rest.startsWith("/static/");
  const upstreamPath = keepPrefix ? rest : stripPrefix(rest, `/t/${slug}`);
  return proxyToInstance(req, instance, upstreamPath);
}

function stripPrefix(p: string, prefix: string): string {
  if (p === prefix) return "/";
  if (p.startsWith(prefix + "/")) return p.slice(prefix.length) || "/";
  return p;
}

function notFoundResponse(message: string): Response {
  return new Response(
    `<!doctype html><html><body style="font-family:system-ui;background:#0b0f14;color:#e6edf3;display:grid;place-items:center;height:100vh;margin:0"><div style="text-align:center"><h1 style="font-size:20px">${escapeHtml(message)}</h1></div></body></html>`,
    { status: 404, headers: { "Content-Type": "text/html; charset=utf-8" } },
  );
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[char]!);
}

function serveMedia(instance: InstanceRow, relative: string): Response {
  const mediaRoot = path.join(instance.dir, "data", "media");
  const resolved = path.resolve(mediaRoot, relative);
  if (!resolved.startsWith(mediaRoot + path.sep) && resolved !== mediaRoot) {
    return new Response("Not found", { status: 404 });
  }
  if (!existsSync(resolved) || !statSync(resolved).isFile()) {
    return new Response("Not found", { status: 404 });
  }
  const stream = createReadStream(resolved);
  const web = new ReadableStream<Uint8Array>({
    start(controller) {
      stream.on("data", (chunk) => controller.enqueue(new Uint8Array(chunk as Buffer)));
      stream.on("end", () => controller.close());
      stream.on("error", (err) => controller.error(err));
    },
  });
  return new Response(web, {
    headers: {
      "Content-Type": contentTypeFor(resolved),
      "Content-Length": String(statSync(resolved).size),
      "Cache-Control": "private, max-age=300",
    },
  });
}

function contentTypeFor(file: string): string {
  const ext = path.extname(file).toLowerCase();
  const map: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".svg": "image/svg+xml",
    ".pdf": "application/pdf",
    ".txt": "text/plain; charset=utf-8",
    ".csv": "text/csv; charset=utf-8",
    ".zip": "application/zip",
    ".webp": "image/webp",
  };
  return map[ext] ?? "application/octet-stream";
}

function rewriteLocation(location: string, slug: string): string {
  try {
    const parsed = new URL(location, "http://lintel.internal");
    if (parsed.hostname === "lintel.internal" || parsed.hostname === "127.0.0.1") {
      return `/t/${slug}${parsed.pathname.startsWith("/") ? parsed.pathname : `/${parsed.pathname}`}${parsed.search}${parsed.hash}`;
    }
    return location;
  } catch {
    return location;
  }
}

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
]);

export function proxyToInstance(req: Request, instance: InstanceRow, upstreamPath: string): Promise<Response> {
  return new Promise((resolve) => {
    const headers: Record<string, string> = {};
    req.headers.forEach((value, key) => {
      if (!HOP_BY_HOP.has(key.toLowerCase())) headers[key] = value;
    });
    headers["host"] = req.headers.get("host") ?? `127.0.0.1:${instance.port}`;
    headers["x-forwarded-proto"] = req.headers.get("x-forwarded-proto") ?? new URL(req.url).protocol.replace(":", "");
    headers["x-forwarded-prefix"] = `/t/${instance.slug}`;
    // Preserve the original host so Django's CSRF origin check passes.
    if (req.headers.get("origin")) headers["origin"] = req.headers.get("origin")!;

    const proxied = http.request(
      {
        host: "127.0.0.1",
        port: instance.port,
        method: req.method,
        path: upstreamPath + (new URL(req.url).search || ""),
        headers,
      },
      (pres) => {
        const outHeaders: Record<string, string> = {};
        for (let i = 0; i < pres.rawHeaders.length; i += 2) {
          const key = pres.rawHeaders[i]!;
          if (HOP_BY_HOP.has(key.toLowerCase())) continue;
          if (key.toLowerCase() === "set-cookie") continue;
          const value = pres.rawHeaders[i + 1]!;
          outHeaders[key] = key.toLowerCase() === "location" ? rewriteLocation(value, instance.slug) : value;
        }
        const setCookies = pres.headers["set-cookie"];
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            pres.on("data", (chunk) => controller.enqueue(new Uint8Array(chunk as Buffer)));
            pres.on("end", () => controller.close());
            pres.on("error", (err) => controller.error(err));
          },
        });
        const response = new Response(stream, { status: pres.statusCode ?? 502, headers: outHeaders });
        if (setCookies) {
          for (const cookie of setCookies) response.headers.append("set-cookie", cookie);
        }
        resolve(response);
      },
    );

    proxied.on("error", (err) => {
      log.warn("proxy error", { instance: instance.slug, message: err.message });
      resolve(
        new Response(
          `<!doctype html><html><body style="font-family:system-ui;background:#0b0f14;color:#e6edf3;display:grid;place-items:center;height:100vh;margin:0"><div style="text-align:center"><h1 style="font-size:20px">The tournament server is not responding</h1><p style="opacity:.7">${escapeHtml(err.message)}</p></div></body></html>`,
          { status: 502, headers: { "Content-Type": "text/html; charset=utf-8" } },
        ),
      );
    });

    if (req.body) {
      const reader = req.body.getReader();
      const pump = async () => {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          proxied.write(Buffer.from(value));
        }
        proxied.end();
      };
      void pump().catch(() => proxied.end());
    } else {
      proxied.end();
    }
  });
}
