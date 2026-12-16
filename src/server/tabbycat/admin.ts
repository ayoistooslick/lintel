import { runInstanceScript, InstanceScriptError } from "./python";
import type { InstanceRow } from "../instances/service";
import { generateTabbycatPassword } from "./credentials";

const MARKER = "LINTEL_ADMIN_JSON:";

export interface AdminAccountResult {
  username: string;
  /** The plaintext Tabbycat password. Returned once for encrypted storage. */
  password: string;
  created: boolean;
  /** True when the password was deliberately replaced by a rotation. */
  rotated: boolean;
}

export interface AdminCredentialCheck {
  ok: boolean;
  username: string;
  accountExists: boolean;
  passwordMatches: boolean;
  isActive: boolean;
  isStaff: boolean;
  isSuperuser: boolean;
  canManageDatabase: boolean;
  error?: string;
}

/**
 * Manage the tournament's own Tabbycat administrator account.
 *
 * The username is always the tournament slug. `ensure` is idempotent: it
 * creates the account when missing and repairs flags when they drifted, but it
 * only sets the password it is given. Lintel stores that same password
 * encrypted, so a routine restart or redeploy never invents a fresh one.
 *
 * `verify` checks the stored password against Django's own password hash and
 * checks the permissions needed for Tabbycat's admin and database tools.
 */
function adminSource(): string {
  return String.raw`
import json
import os
import sys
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

    from django.contrib.auth import get_user_model

    username = (os.environ.get("LINTEL_ADMIN_USERNAME") or "").strip()
    email = (os.environ.get("LINTEL_ADMIN_EMAIL") or "").strip()
    password = os.environ.get("LINTEL_ADMIN_PASSWORD") or ""
    user_model = get_user_model()

    if not username:
        emit({"ok": False, "error": "The tournament slug is missing, so no Tabbycat username can be set."})
        return

    def create_account():
        """Create a superuser with the exact slug username, using supported managers."""
        try:
            return user_model.objects.create_superuser(
                username=username, email=email, password=password)
        except Exception:
            pass
        try:
            created_user = user_model.objects.create_user(
                username=username, email=email, password=password)
        except Exception:
            created_user = user_model(username=username, email=email)
            created_user.set_password(password)
            created_user.save()
        created_user.is_staff = True
        created_user.is_superuser = True
        created_user.is_active = True
        created_user.save()
        return created_user

    def find_or_create(allow_create):
        user = user_model.objects.filter(username=username).first()
        if user is not None:
            return user, False
        # Older installs sometimes used the synthetic e-mail with a different
        # username. Moving that account to the slug preserves its ownership.
        if email:
            legacy = user_model.objects.filter(email__iexact=email).first()
            if legacy is not None and not user_model.objects.filter(username=username).exists():
                legacy.username = username
                legacy.save(update_fields=["username"])
                return legacy, False
        if not allow_create:
            return None, False
        return create_account(), True

    if action in ("ensure", "rotate_password"):
        if not password:
            emit({"ok": False, "error": "No Tabbycat password was supplied, so nothing was changed."})
            return
        user, created = find_or_create(True)
        if user is None:
            emit({"ok": False, "error": "The tournament's administrator account could not be created."})
            return
        # Only write the row when something actually needs repair. Saving an
        # unchanged account on every deploy is unnecessary work and could fire
        # account signals on routine restarts/rebuilds.
        changed_fields = []
        if user.get_username() != username:
            user.username = username
            changed_fields.append("username")
        if not user.is_staff:
            user.is_staff = True
            changed_fields.append("is_staff")
        if not user.is_superuser:
            user.is_superuser = True
            changed_fields.append("is_superuser")
        if not user.is_active:
            user.is_active = True
            changed_fields.append("is_active")
        if not user.check_password(password):
            user.set_password(password)
            changed_fields.append("password")
        if changed_fields:
            user.save(update_fields=changed_fields)
        if not user.check_password(password):
            emit({"ok": False, "error": "Tabbycat did not accept the new administrator password."})
            return
        emit({"ok": True, "username": user.get_username(), "created": created,
              "rotated": action == "rotate_password"})
        return

    if action == "verify":
        user = user_model.objects.filter(username=username).first()
        password_matches = bool(user is not None and password and user.check_password(password))
        is_active = bool(user is not None and user.is_active)
        is_staff = bool(user is not None and user.is_staff)
        is_superuser = bool(user is not None and user.is_superuser)
        can_manage_database = bool(
            user is not None and (
                is_superuser or (
                    user.has_perm("auth.change_user") and
                    user.has_perm("tournaments.change_tournament")
                )
            )
        )
        ok = bool(user is not None and password_matches and is_active and
                  is_staff and is_superuser and can_manage_database)
        error = ""
        if user is None:
            error = "Tabbycat has no administrator account with this username."
        elif not password_matches:
            error = "The stored password does not match the Tabbycat administrator account."
        elif not (is_active and is_staff and is_superuser and can_manage_database):
            error = "The Tabbycat account exists, but it does not have administrator permissions."
        emit({
            "ok": ok,
            "username": username,
            "accountExists": bool(user is not None),
            "passwordMatches": password_matches,
            "isActive": is_active,
            "isStaff": is_staff,
            "isSuperuser": is_superuser,
            "canManageDatabase": can_manage_database,
            "error": error,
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
  accountExists?: boolean;
  passwordMatches?: boolean;
  isActive?: boolean;
  isStaff?: boolean;
  isSuperuser?: boolean;
  canManageDatabase?: boolean;
}

function adminEnv(instance: InstanceRow, password?: string): Record<string, string> {
  // The Tabbycat username is always the tournament slug, by contract.
  const username = instance.slug;
  const env: Record<string, string> = {
    LINTEL_ADMIN_USERNAME: username,
    LINTEL_ADMIN_EMAIL: `admin@${instance.slug}.lintel.local`,
  };
  if (password !== undefined) env.LINTEL_ADMIN_PASSWORD = password;
  return env;
}

/**
 * Create or repair the tournament's administrator account during a deployment.
 *
 * The caller supplies the tournament's stored password, or a newly generated
 * unique one on first deployment. An existing stored password is never
 * replaced here.
 */
export async function ensureTabbycatAdmin(
  instance: InstanceRow,
  password: string,
): Promise<AdminAccountResult> {
  if (!password) throw new InstanceScriptError("No Tabbycat password was supplied during deployment.");
  const response = await runInstanceScript<AdminResponse>({
    instance,
    script: adminSource(),
    args: ["ensure"],
    marker: MARKER,
    env: adminEnv(instance, password),
  });
  if (!response.ok) {
    throw new InstanceScriptError(response.error ?? "Could not create the tournament's administrator account.", response.detail);
  }
  return {
    username: response.username ?? instance.slug,
    password,
    created: Boolean(response.created),
    rotated: false,
  };
}

/** Deliberately replace the password. This signs out existing Tabbycat sessions. */
export async function rotateTabbycatAdminPassword(
  instance: InstanceRow,
  password: string = generateTabbycatPassword(),
): Promise<AdminAccountResult> {
  const response = await runInstanceScript<AdminResponse>({
    instance,
    script: adminSource(),
    args: ["rotate_password"],
    marker: MARKER,
    env: adminEnv(instance, password),
  });
  if (!response.ok) {
    throw new InstanceScriptError(response.error ?? "Could not reset the tournament's administrator password.", response.detail);
  }
  return {
    username: response.username ?? instance.slug,
    password,
    created: Boolean(response.created),
    rotated: true,
  };
}

/** Check the stored password and administrator permissions inside Tabbycat. */
export async function verifyTabbycatAdminCredentials(
  instance: InstanceRow,
  password: string,
): Promise<AdminCredentialCheck> {
  const response = await runInstanceScript<AdminResponse>({
    instance,
    script: adminSource(),
    args: ["verify"],
    marker: MARKER,
    env: adminEnv(instance, password),
  });
  return {
    ok: Boolean(response.ok),
    username: response.username ?? instance.slug,
    accountExists: Boolean(response.accountExists),
    passwordMatches: Boolean(response.passwordMatches),
    isActive: Boolean(response.isActive),
    isStaff: Boolean(response.isStaff),
    isSuperuser: Boolean(response.isSuperuser),
    canManageDatabase: Boolean(response.canManageDatabase),
    ...(response.ok ? {} : { error: response.error ?? "Tabbycat rejected the stored credentials." }),
  };
}
