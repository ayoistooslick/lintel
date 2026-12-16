import { describe, expect, test } from "bun:test";
import { instanceEnv } from "../../src/server/tabbycat/runtime";
import {
  TABBYCAT_SESSION_MAX_AGE_SECONDS,
  renderLintelSettings,
} from "../../src/server/tabbycat/settingsTemplate";
import { tabbycatCookieNames } from "../../src/server/http/cookies";
import { config } from "../../src/server/config";
import { isAppLevelPath } from "../../src/server/http/appLevelPaths";
import { RESERVED_SLUGS } from "../../src/server/instances/service";
import type { InstanceRow } from "../../src/server/instances/service";

const SLUG = "delta-regional-open";

const instance = {
  id: "ins_test",
  slug: SLUG,
  tabbycat_version: "v2.12.1",
  dir: "/tmp/lintel-test-instance",
} as InstanceRow;

/**
 * The bug this pins down: Tabbycat's URLconf already starts with the tournament
 * slug, so Django's script name must be Lintel's mount (/t) alone. If the script
 * name also carries the slug, every URL Django builds repeats it, and a
 * signed-in organiser is sent to /t/<slug>/<slug>/admin/, which 404s.
 */
describe("Django mount and tournament address", () => {
  test("the script name is the mount, so the forwarded path plus it is the public URL", () => {
    const env = instanceEnv(instance);
    expect(env.LINTEL_SCRIPT_NAME).toBe("/t");
    expect(env.LINTEL_PUBLIC_PREFIX).toBe(`/t/${SLUG}`);

    for (const suffix of ["", "admin/", "assistant/", "draw/", "participants/teams/"]) {
      const forwarded = `/${SLUG}/${suffix}`;
      expect(`${env.LINTEL_SCRIPT_NAME}${forwarded}`).toBe(`/t/${SLUG}/${suffix}`);
    }
  });

  test("static and media stay under the tournament's own address", () => {
    const env = instanceEnv(instance);
    expect(env.LINTEL_STATIC_URL).toBe(`/t/${SLUG}/static/`);
    expect(env.LINTEL_MEDIA_URL).toBe(`/t/${SLUG}/media/`);
  });

  test("cookies are named per tournament and scoped to the mount", () => {
    const env = instanceEnv(instance);
    const names = tabbycatCookieNames(SLUG);
    expect(env.LINTEL_SESSION_COOKIE_NAME).toBe(names.session);
    expect(env.LINTEL_CSRF_COOKIE_NAME).toBe(names.csrf);
    expect(names.session).not.toBe(tabbycatCookieNames("another-cup").session);
    expect(env.LINTEL_COOKIE_PATH).toBe("/t");
  });

  test("the generated settings send login and logout to the tournament, not to Lintel", () => {
    const settings = renderLintelSettings();
    expect(settings).toContain("PUBLIC_PREFIX");
    expect(settings).toContain('LOGIN_URL = PUBLIC_PREFIX + "/accounts/login/"');
    expect(settings).toContain('LOGIN_REDIRECT_URL = PUBLIC_PREFIX + "/"');
    expect(settings).toContain('LOGOUT_REDIRECT_URL = PUBLIC_PREFIX + "/"');
    // The script name must never be built from the tournament slug.
    expect(settings).not.toContain("LINTEL_PUBLIC_PREFIX) + \"/\" + os.environ");
  });

  test("sessions are stored in the tournament database for a year and survive browser close", () => {
    const settings = renderLintelSettings();
    expect(settings).toContain('SESSION_ENGINE = "django.contrib.sessions.backends.db"');
    expect(settings).toContain(
      `SESSION_COOKIE_AGE = int(os.environ.get("LINTEL_SESSION_COOKIE_AGE", "${TABBYCAT_SESSION_MAX_AGE_SECONDS}"))`,
    );
    expect(TABBYCAT_SESSION_MAX_AGE_SECONDS).toBe(365 * 24 * 60 * 60);
    expect(settings).toContain("SESSION_EXPIRE_AT_BROWSER_CLOSE = False");
    expect(settings).toContain("SESSION_SAVE_EVERY_REQUEST = True");
    expect(settings).toContain("SESSION_COOKIE_HTTPONLY = True");
    expect(settings).toContain('SESSION_COOKIE_SAMESITE = "Lax"');
    expect(settings).toContain('CSRF_COOKIE_SAMESITE = "Lax"');
    expect(settings).toContain("SESSION_COOKIE_DOMAIN = None");
  });

  test("HTTPS deployments mark Tabbycat session cookies Secure; local HTTP does not", () => {
    const originalBase = config.baseUrl;
    try {
      config.baseUrl = `https://${SLUG}.example.test`;
      expect(instanceEnv(instance).LINTEL_COOKIE_SECURE).toBe("1");
      const settings = renderLintelSettings();
      expect(settings).toContain(
        'SESSION_COOKIE_SECURE = os.environ.get("LINTEL_COOKIE_SECURE", "") == "1"',
      );
      expect(settings).toContain(
        'CSRF_COOKIE_SECURE = os.environ.get("LINTEL_COOKIE_SECURE", "") == "1"',
      );
      config.baseUrl = "http://localhost:3000";
      expect(instanceEnv(instance).LINTEL_COOKIE_SECURE).toBe("0");
    } finally {
      config.baseUrl = originalBase;
    }
  });

  test("the Django signing key depends only on the instance identity and stays stable across restarts", () => {
    const before = instanceEnv(instance).LINTEL_DJANGO_SECRET_KEY;
    const moved = {
      ...instance,
      port: 8299,
      pid: 42,
      status: "running" as const,
      health_status: "healthy" as const,
      dir: "/tmp/another-runtime-directory",
      deploy_stage: "health",
      updated_at: Date.now() + 12345,
    };
    expect(instanceEnv(moved).LINTEL_DJANGO_SECRET_KEY).toBe(before);
    expect(before.length).toBeGreaterThan(20);
  });
});

describe("Tabbycat's root-level pages", () => {
  test("are recognised so they are not mistaken for tournament identifiers", () => {
    for (const path of ["accounts/login/", "summernote/upload_attachment/", "api/", "database/", "jsi18n/"]) {
      expect(isAppLevelPath(path)).toBe(true);
    }
    expect(isAppLevelPath("admin/")).toBe(false);
    expect(isAppLevelPath("delta-regional-open/")).toBe(false);
  });

  test("cannot become tournament identifiers", () => {
    for (const name of ["accounts", "api", "summernote", "database"]) {
      expect(RESERVED_SLUGS.has(name)).toBe(true);
    }
  });
});
