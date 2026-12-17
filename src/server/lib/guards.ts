import type { Context } from "hono";
import { AppError, forbidden, unauthorized, validationFailed } from "./errors";
import { effectiveAccountStatus, type UserRow } from "../auth/sessions";
import type { AppEnv } from "../http/app";
import { z } from "zod";
import { parseRestrictions, type AccountPermissionId } from "../../shared/permissions";

export function currentUser(c: Context<AppEnv>): UserRow {
  const user = c.get("user");
  if (!user) throw unauthorized();
  // New accounts stay in the verification flow until the address is proved.
  // Every normal API route goes through this guard, so frontend visibility is
  // never the authorization boundary.
  if (user.email_verified_at === null || user.email_verified_at === undefined) {
    throw new AppError(
      "email_verification_required",
      "Verify your email address before using this feature.",
      { emailVerified: false },
    );
  }
  const status = effectiveAccountStatus(user);
  if (status === "banned") {
    throw new AppError("account_banned", "This account has been banned.", { accountStatus: status });
  }
  if (status === "suspended") {
    throw new AppError("account_suspended", "This account is temporarily suspended.", {
      accountStatus: status,
      suspendedUntil: user.suspended_until ?? null,
    });
  }
  return user;
}

export function requireAdmin(c: Context<AppEnv>): UserRow {
  const user = currentUser(c);
  if (user.role !== "admin") throw forbidden("Administrator access required");
  const status = effectiveAccountStatus(user);
  if (status !== "active") throw forbidden("Administrator access requires an active account");
  return user;
}

/** Server-side permission restriction check for normal account features. */
export function requirePermission(c: Context<AppEnv>, permission: AccountPermissionId): UserRow {
  const user = currentUser(c);
  if (accountRestrictions(user).includes(permission)) {
    throw new AppError(
      "permission_restricted",
      "An administrator has restricted this permission on your account.",
      { permission },
    );
  }
  return user;
}

export function accountRestrictions(user: Pick<UserRow, "restrictions">): AccountPermissionId[] {
  return parseRestrictions(user.restrictions);
}

export function parseBody<T extends z.ZodTypeAny>(schema: T, data: unknown): z.infer<T> {
  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    throw validationFailed(
      "Request validation failed",
      parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
    );
  }
  return parsed.data;
}

export const emailSchema = z
  .string()
  .trim()
  .min(3)
  .max(254)
  .email("Enter a valid email address")
  .transform((v) => v.toLowerCase());

export const passwordSchema = z
  .string()
  .min(8, "Password must be at least 8 characters")
  .max(200, "Password is too long");
