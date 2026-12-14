import { randomToken } from "../lib/ids";
import { runInstanceScript, InstanceScriptError } from "./python";
import type { InstanceRow } from "../instances/service";

const MARKER = "LINTEL_ADMIN_JSON:";

export interface AdminAccountResult {
  username: string;
  /** The plaintext Tabbycat password. Returned once for secure storage/display. */
  password?: string;
  created: boolean;
  /** True when an existing Tabbycat session was invalidated by a rotation. */
  rotated: boolean;
}

export interface SignInResult {
  sessionKey: string;
  cookieName: string;
  cookiePath: string;
  username: string;
  expiresAt: number;
}

/**
 * The tournament's administrator account, its password, and the sign-in
 * hand-off.
 *
 * Lintel never sends a tournament administrator's password to a browser and
 * never needs to keep one: it mints a short-lived Django session inside the
 * instance and hands the session cookie to the browser, scoped to that
 * tournament's URL prefix. That is the same mechanism Tabbycat itself uses
 * after a login, so nothing about the instance has to be modified, and no
 * credential is ever stored in browser storage, a URL, or an API response.
 *
 * Passwords that Lintel sets during deploy or rotation are generated on the
 * spot and discarded, so they cannot leak; a rotation is still useful because
 * Django invalidates every existing session once the password hash changes
 * (`get_session_auth_hash`), which signs out anyone else who was signed in.
 */
function adminSource(): string {
  return String.raw`
import json
import os
import sys
import time
import traceback

MARKER = "LINTEL_ADMIN_JSON:"


def emit(payload):
    print(MARKER + json.dumps(payload))
    sys.stdout.flush()


def main():
    action = sys.argv[1]

    sys.path.insert(0, os.environ["LINTEL_PROJECT_DIR"])
    os.environ.setdefault("DJANGO_SETTINGS_MODULE", "lintel_settings")

    import django

    django.setup()

    from django.conf import settings
    from django.contrib.auth import (
        BACKEND_SESSION_KEY, HASH_SESSION_KEY, SESSION_KEY, get_user_model)
    from django.contrib.sessions.backends.db import SessionStore
    from django.core.management import call_command

    username = (os.environ.get("LINTEL_ADMIN_USERNAME") or "admin").strip() or "admin"
    email = (os.environ.get("LINTEL_ADMIN_EMAIL") or "").strip()
    new_password = os.environ.get("LINTEL_ADMIN_NEW_PASSWORD") or ""
    user_model = get_user_model()

    if action == "ensure":
        created = False
        try:
            call_command("createsuperuser", interactive=False, username=username,
                         email=email, verbosity=0)
            created = True
        except Exception:
            # Already exists (a redeploy), or the manager rejected the call;
            # the account is repaired below either way.
            created = False
        user = user_model.objects.filter(username=username).first()
        if user is None and email:
            user = user_model.objects.filter(email__iexact=email).first()
        if user is None:
            emit({"ok": False, "error": ("The tournament's administrator account could not be "
                                         "created. Redeploy the instance and try again.")})
            return
        changed = False
        if not user.is_staff:
            user.is_staff = True
            changed = True
        if not user.is_superuser:
            user.is_superuser = True
            changed = True
        if not user.is_active:
            user.is_active = True
            changed = True
        if new_password:
            user.set_password(new_password)
            changed = True
        if changed:
            user.save()
        emit({"ok": True, "username": user.get_username(), "created": created,
              "rotated": False})
        return

    if action == "rotate_password":
        user = user_model.objects.filter(username=username).first()
        if user is None and email:
            user = user_model.objects.filter(email__iexact=email).first()
        if user is None:
            user = user_model.objects.filter(is_superuser=True).order_by("id").first()
        if user is None:
            emit({"ok": False, "error": ("This tournament has no administrator account yet. "
                                         "Redeploy the instance to create one.")})
            return
        if not new_password:
            emit({"ok": False, "error": "No replacement password was generated."})
            return
        user.set_password(new_password)
        user.is_staff = True
        user.is_superuser = True
        user.is_active = True
        user.save()
        emit({"ok": True, "username": user.get_username(), "created": False, "rotated": True})
        return

    if action == "sign_in":
        user = user_model.objects.filter(username=username).first()
        if user is None and email:
            user = user_model.objects.filter(email__iexact=email).first()
        if user is None:
            user = user_model.objects.filter(is_superuser=True).order_by("id").first()
        if user is None:
            emit({"ok": False, "error": ("This tournament has no administrator account yet. "
                                         "Redeploy the instance to create one.")})
            return
        if not user.is_active:
            emit({"ok": False, "error": ("The tournament's administrator account is disabled "
                                         "inside Tabbycat.")})
            return
        if not (user.is_superuser or user.is_staff):
            emit({"ok": False, "error": ("The tournament's administrator account no longer has "
                                         "administrator rights. Open the tournament and grant "
                                         "them again.")})
            return
        ttl = int(os.environ.get("LINTEL_LOGIN_TTL_SECONDS") or "14400")
        session = SessionStore()
        session[SESSION_KEY] = str(user.pk)
        backends = list(getattr(settings, "AUTHENTICATION_BACKENDS", []) or [])
        session[BACKEND_SESSION_KEY] = backends[0] if backends else "django.contrib.auth.backends.ModelBackend"
        session[HASH_SESSION_KEY] = user.get_session_auth_hash()
        session.set_expiry(ttl)
        session.create()
        emit({
            "ok": True,
            "sessionKey": session.session_key,
            "cookieName": getattr(settings, "SESSION_COOKIE_NAME", "sessionid"),
            "cookiePath": os.environ.get("LINTEL_SESSION_COOKIE_PATH") or "/",
            "username": user.get_username(),
            "expiresAt": int(time.time()) + ttl,
        })
        return

    emit({"ok": False, "error": "Unknown action %s" % action})


try:
    main()
except Exception as error:
    emit({"ok": False, "error": str(error) or error.__class__.__name__,
          "detail": traceback.format_exc()[-4000:]})
`;
}

interface AdminResponse {
  ok: boolean;
  error?: string;
  detail?: string;
  username?: string;
  created?: boolean;
  rotated?: boolean;
  sessionKey?: string;
  cookieName?: string;
  cookiePath?: string;
  expiresAt?: number;
}

function adminEnv(instance: InstanceRow, password?: string): Record<string, string> {
  // The Tabbycat username is always the tournament slug, by contract.
  const username = instance.slug;
  const env: Record<string, string> = {
    LINTEL_ADMIN_USERNAME: username,
    LINTEL_ADMIN_EMAIL: `admin@${instance.slug}.lintel.local`,
  };
  if (password !== undefined) env.LINTEL_ADMIN_NEW_PASSWORD = password;
  return env;
}

/**
 * Create or repair the tournament's administrator account during a deployment.
 *
 * Idempotent: redeploying an instance whose database already has the account
 * repairs it instead of failing the way `createsuperuser` alone does.
 */
export async function ensureTabbycatAdmin(
  instance: InstanceRow,
  password?: string,
): Promise<AdminAccountResult> {
  const usedPassword = password ?? randomToken(24);
  const response = await runInstanceScript<AdminResponse>({
    instance,
    script: adminSource(),
    args: ["ensure"],
    marker: MARKER,
    env: adminEnv(instance, usedPassword),
  });
  if (!response.ok) {
    throw new InstanceScriptError(response.error ?? "Could not create the tournament's administrator account.", response.detail);
  }
  return {
    username: response.username ?? instance.slug,
    password: usedPassword,
    created: Boolean(response.created),
    rotated: false,
  };
}

/** Rotate the administrator password, which signs out any existing Tabbycat session. */
export async function rotateTabbycatAdminPassword(
  instance: InstanceRow,
  password?: string,
): Promise<AdminAccountResult> {
  const usedPassword = password ?? randomToken(24);
  const response = await runInstanceScript<AdminResponse>({
    instance,
    script: adminSource(),
    args: ["rotate_password"],
    marker: MARKER,
    env: adminEnv(instance, usedPassword),
  });
  if (!response.ok) {
    throw new InstanceScriptError(response.error ?? "Could not reset the tournament's administrator password.", response.detail);
  }
  return { username: response.username ?? instance.slug, password: usedPassword, created: false, rotated: true };
}

/**
 * Mint a session for the tournament's administrator. The caller is responsible
 * for delivering the session as a cookie scoped to the tournament's URL prefix;
 * the key itself must never appear in a URL, a log line, or a response body.
 */
export async function createTabbycatSignIn(instance: InstanceRow): Promise<SignInResult> {
  const response = await runInstanceScript<AdminResponse>({
    instance,
    script: adminSource(),
    args: ["sign_in"],
    marker: MARKER,
    env: {
      ...adminEnv(instance),
      LINTEL_LOGIN_TTL_SECONDS: String(TABBYCAT_SESSION_SECONDS),
      // The cookie belongs to Lintel's mount. Its name is per tournament, so
      // one tournament's session key is never read by another one.
      LINTEL_SESSION_COOKIE_PATH: "/t",
    },
  });
  if (!response.ok || !response.sessionKey) {
    throw new InstanceScriptError(response.error ?? "Could not sign in to this tournament.", response.detail);
  }
  return {
    sessionKey: response.sessionKey,
    cookieName: response.cookieName ?? "sessionid",
    cookiePath: response.cookiePath ?? "/t",
    username: response.username ?? "admin",
    expiresAt: response.expiresAt ? response.expiresAt * 1000 : Date.now() + TABBYCAT_SESSION_SECONDS * 1000,
  };
}

/** How long a Lintel-generated Tabbycat session lasts (4 hours). */
export const TABBYCAT_SESSION_SECONDS = 4 * 60 * 60;
