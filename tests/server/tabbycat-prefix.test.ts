import { describe, expect, test } from "bun:test";
import { instanceEnv } from "../../src/server/tabbycat/runtime";
import { renderLintelSettings } from "../../src/server/tabbycat/settingsTemplate";
import { tabbycatCookieNames } from "../../src/server/http/cookies";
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
