import type { Context } from "hono";
import { forbidden, unauthorized, validationFailed } from "./errors";
import type { UserRow } from "../auth/sessions";
import type { AppEnv } from "../http/app";
import { z } from "zod";

export function currentUser(c: Context<AppEnv>): UserRow {
  const user = c.get("user");
  if (!user) throw unauthorized();
  return user;
}

export function requireAdmin(c: Context<AppEnv>): UserRow {
  const user = currentUser(c);
  if (user.role !== "admin") throw forbidden("Administrator access required");
  return user;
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
