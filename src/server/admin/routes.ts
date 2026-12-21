import { z } from "zod";
import type { Hono } from "hono";
import { statfsSync } from "node:fs";
import { config } from "../config";
import { getDb, now, parseJson } from "../db";
import { randomToken } from "../lib/ids";
import { hashToken } from "../lib/crypto";
import { conflict, forbidden, notFound, validationFailed } from "../lib/errors";
import { recordAudit } from "../lib/audit";
import { requireAdmin, parseBody } from "../lib/guards";
import { clientIp, type AppEnv } from "../http/app";
import { listAllInstances, toInstanceDto } from "../instances/service";
import { checkPrerequisites } from "../tabbycat/prereqs";
import { isVersionReady } from "../tabbycat/prepare";
import { toJobDto, type JobRow } from "../jobs/queue";
import { effectiveAccountStatus, type UserRow } from "../auth/sessions";
import { grantComplimentaryAccess, revokeComplimentaryAccess, subscriptionSummary } from "../billing/grants";
import { ACCOUNT_PERMISSION_IDS, parseRestrictions, type AccountPermissionId } from "../../shared/permissions";
import { publicAppUrl } from "../email/service";
import type { AuditEventDto, SystemStatusDto } from "../../shared/types";

interface InvitationRow {
  id: string;
  email: string;
  label: string;
  token_hash: string;
  created_by: string | null;
  created_at: number;
  expires_at: number;
  used_at: number | null;
  used_by_user_id: string | null;
  revoked_at: number | null;
  revoked_by: string | null;
  complimentary_days: number;
  complimentary_reason: string;
  complimentary_access: number;
}

type InvitationStatus = "pending" | "accepted" | "expired" | "revoked";

function invitationStatus(row: Pick<InvitationRow, "used_at" | "revoked_at" | "expires_at">, ts = now()): InvitationStatus {
  if (row.revoked_at) return "revoked";
  if (row.used_at) return "accepted";
  if (Number(row.expires_at) <= ts) return "expired";
  return "pending";
}

function invitationDto(row: InvitationRow) {
  return {
    id: row.id,
    email: row.email || null,
    label: row.label,
    note: row.complimentary_reason || "",
    status: invitationStatus(row),
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    usedAt: row.used_at,
    usedByUserId: row.used_by_user_id,
    revokedAt: row.revoked_at,
    complimentaryAccess: Number(row.complimentary_access ?? 1) === 1,
    complimentaryDays: Number(row.complimentary_days ?? 0),
    createdBy: row.created_by,
  };
}

async function adminUserDto(row: UserRow) {
  const sub = await subscriptionSummary(row.id);
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
    disabled: Number(row.disabled ?? 0) === 1,
    accountStatus: effectiveAccountStatus(row),
    statusReason: row.status_reason ?? "",
    suspendedUntil: row.suspended_until ?? null,
    restrictions: parseRestrictions(row.restrictions),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    emailVerified: Boolean(row.email_verified_at),
    emailVerifiedAt: row.email_verified_at ?? null,
    plan: row.plan ?? "free",
    subscription: sub,
  };
}

async function countActiveAdmins(): Promise<number> {
  const row = await getDb().get<{ c: number }>(
    `SELECT COUNT(*) AS c FROM users
     WHERE role = 'admin' AND disabled = 0
       AND COALESCE(account_status, 'active') = 'active'`,
  );
  return Number(row?.c ?? 0);
}

async function assertLastAdminSafe(target: { id: string; role: string }, action: string): Promise<void> {
  if (target.role !== "admin") return;
  const activeAdmins = await countActiveAdmins();
  if (activeAdmins <= 1) {
    throw forbidden(`The last active administrator cannot be ${action}. Add or promote another administrator first.`);
  }
}

export function registerAdminRoutes(app: Hono<AppEnv>) {
  app.get("/api/admin/overview", async (c) => {
    requireAdmin(c);
    const db = getDb();
    const [instanceStatuses, jobStatuses, failedJobs, recentAudit, userStatuses, pendingInvites, unhealthy] =
      await Promise.all([
        db.all<{ status: string; c: number }>(
          "SELECT status, COUNT(*) AS c FROM instances WHERE deleted_at IS NULL GROUP BY status",
        ),
        db.all<{ status: string; c: number }>("SELECT status, COUNT(*) AS c FROM jobs GROUP BY status"),
        db.all<JobRow>("SELECT * FROM jobs WHERE status = 'failed' ORDER BY finished_at DESC LIMIT 10"),
        db.all<AuditEventDto & { meta: string }>("SELECT * FROM audit_events ORDER BY id DESC LIMIT 20"),
        db.all<{ status: string; c: number }>(
          "SELECT COALESCE(account_status, 'active') AS status, COUNT(*) AS c FROM users GROUP BY COALESCE(account_status, 'active')",
        ),
        db.all<InvitationRow>(
          "SELECT * FROM invitations WHERE used_at IS NULL AND revoked_at IS NULL AND expires_at > ?",
          now(),
        ),
        db.all<{ id: string; slug: string; health_status: string; health_message: string }>(
          "SELECT id, slug, health_status, health_message FROM instances WHERE deleted_at IS NULL AND health_status != 'healthy' AND status = 'running'",
        ),
      ]);
    const userCount = userStatuses.reduce((acc, r) => acc + Number(r.c), 0);

    return c.json({
      counts: {
        users: userCount,
        usersByStatus: Object.fromEntries(userStatuses.map((r) => [r.status, Number(r.c)])),
        pendingInvitations: pendingInvites.length,
        instances: instanceStatuses.reduce((acc, r) => acc + Number(r.c), 0),
        instancesByStatus: Object.fromEntries(instanceStatuses.map((r) => [r.status, Number(r.c)])),
        jobsByStatus: Object.fromEntries(jobStatuses.map((r) => [r.status, Number(r.c)])),
      },
      failedJobs: failedJobs.map(toJobDto),
      unhealthyInstances: unhealthy,
      recentAudit: recentAudit.map((e) => ({ ...e, meta: parseJson(e.meta, {}) })),
    });
  });

  // Read-only operational inventory. Tournament creation and management stay
  // in the user-facing hosting area, never in the admin dashboard.
  app.get("/api/admin/instances", async (c) => {
    requireAdmin(c);
    const rows = await listAllInstances(500);
    const owners = new Map(
      (await getDb().all<{ id: string; email: string }>("SELECT id, email FROM users")).map((u) => [u.id, u.email]),
    );
    return c.json({
      instances: rows.map((r) => ({ ...toInstanceDto(r), userEmail: owners.get(r.user_id) ?? "unknown" })),
    });
  });

  app.get("/api/admin/users", async (c) => {
    requireAdmin(c);
    const q = (c.req.query("q") ?? "").trim().toLowerCase();
    const statusFilter = (c.req.query("status") ?? "").trim().toLowerCase();
    const roleFilter = (c.req.query("role") ?? "").trim().toLowerCase();
    const planFilter = (c.req.query("plan") ?? "").trim().toLowerCase();
    const verifiedFilter = (c.req.query("verified") ?? "").trim().toLowerCase();

    const rows = await getDb().all<UserRow>("SELECT * FROM users ORDER BY created_at DESC LIMIT 1000");
    const users = [];
    for (const row of rows) {
      const dto = await adminUserDto(row);
      if (q && !`${dto.email} ${dto.name} ${dto.id}`.toLowerCase().includes(q)) continue;
      if (statusFilter && dto.accountStatus !== statusFilter) continue;
      if (roleFilter && dto.role !== roleFilter) continue;
      if (planFilter && (dto.subscription?.planId ?? dto.plan) !== planFilter) continue;
      if (verifiedFilter === "true" && !dto.emailVerified) continue;
      if (verifiedFilter === "false" && dto.emailVerified) continue;
      users.push(dto);
    }
    return c.json({ users });
  });

  app.get("/api/admin/users/:id", async (c) => {
    requireAdmin(c);
    const targetId = c.req.param("id");
    const row = await getDb().get<UserRow>("SELECT * FROM users WHERE id = ?", targetId);
    if (!row) throw notFound("User not found");
    const user = await adminUserDto(row);
    const [invitations, activity, payments, instanceCount] = await Promise.all([
      getDb().all<InvitationRow>(
        `SELECT * FROM invitations
         WHERE lower(email) = lower(?) OR used_by_user_id = ?
         ORDER BY created_at DESC LIMIT 100`,
        row.email,
        row.id,
      ),
      getDb().all<AuditEventDto & { meta: string }>(
        `SELECT * FROM audit_events
         WHERE target_id = ? OR actor_id = ?
         ORDER BY id DESC LIMIT 100`,
        row.id,
        row.id,
      ),
      getDb().all<{
        id: string;
        paystack_reference: string;
        amount_minor: number;
        currency: string;
        status: string;
        paid_at: number | null;
        created_at: number;
      }>(
        "SELECT id, paystack_reference, amount_minor, currency, status, paid_at, created_at FROM billing_payments WHERE user_id = ? ORDER BY created_at DESC LIMIT 50",
        row.id,
      ),
      getDb().get<{ c: number }>("SELECT COUNT(*) AS c FROM instances WHERE user_id = ? AND deleted_at IS NULL", row.id),
    ]);
    return c.json({
      user,
      subscription: user.subscription,
      invitations: invitations.map(invitationDto),
      activity: activity.map((e) => ({ ...e, meta: parseJson(e.meta, {}) })),
      payments: payments.map((p) => ({
        id: p.id,
        reference: p.paystack_reference,
        amountMinor: Number(p.amount_minor),
        currency: p.currency,
        status: p.status,
        paidAt: p.paid_at,
        createdAt: p.created_at,
      })),
      tournamentCount: Number(instanceCount?.c ?? 0),
    });
  });

  // Compatibility endpoint for role/disabled updates. Account state changes
  // use the explicit status endpoint below; both enforce the same guards.
  app.patch("/api/admin/users/:id", async (c) => {
    const admin = requireAdmin(c);
    const targetId = c.req.param("id");
    const body = parseBody(
      z.object({
        role: z.enum(["user", "admin"]).optional(),
        disabled: z.boolean().optional(),
        reason: z.string().trim().max(500).optional(),
      }),
      await c.req.json().catch(() => ({})),
    );
    const target = await getDb().get<UserRow>("SELECT * FROM users WHERE id = ?", targetId);
    if (!target) throw notFound("User not found");

    if (target.id === admin.id) {
      if (body.role && body.role !== "admin") throw forbidden("You cannot remove your own administrator role");
      if (body.disabled === true) throw forbidden("You cannot disable your own account");
    }
    if (body.role && body.role !== target.role) {
      if (target.role === "admin" && body.role !== "admin") {
        await assertLastAdminSafe(target, "demoted");
      }
      await getDb().run("UPDATE users SET role = ?, updated_at = ? WHERE id = ?", body.role, now(), targetId);
    }
    const ts = now();
    if (body.disabled !== undefined) {
      if (body.disabled) {
        await assertLastAdminSafe(target, "banned");
        await getDb().run(
          `UPDATE users SET disabled = 1, account_status = 'banned', status_reason = ?, status_updated_at = ?, suspended_until = NULL, updated_at = ? WHERE id = ?`,
          body.reason || "Banned by administrator",
          ts,
          ts,
          targetId,
        );
        await getDb().run("DELETE FROM sessions WHERE user_id = ?", targetId);
      } else {
        await getDb().run(
          `UPDATE users SET disabled = 0, account_status = 'active', status_reason = ?, status_updated_at = ?, suspended_until = NULL, updated_at = ? WHERE id = ?`,
          body.reason || "",
          ts,
          ts,
          targetId,
        );
      }
    }
    recordAudit({
      actorId: admin.id,
      actorEmail: admin.email,
      action: "admin.update_user",
      targetType: "user",
      targetId,
      ip: clientIp(c),
      meta: { ...body },
    });
    const updated = await getDb().get<UserRow>("SELECT * FROM users WHERE id = ?", targetId);
    return c.json({ ok: true, user: updated ? await adminUserDto(updated) : null });
  });

  const statusSchema = z.object({
    status: z.enum(["active", "suspended", "banned"]),
    reason: z.string().trim().max(500).optional(),
    suspendedUntil: z.number().int().positive().nullable().optional(),
    durationDays: z.number().int().min(1).max(3650).optional(),
  });

  app.post("/api/admin/users/:id/status", async (c) => {
    const admin = requireAdmin(c);
    const targetId = c.req.param("id");
    const body = parseBody(statusSchema, await c.req.json().catch(() => ({})));
    const target = await getDb().get<UserRow>("SELECT * FROM users WHERE id = ?", targetId);
    if (!target) throw notFound("User not found");
    const previous = effectiveAccountStatus(target);
    if (target.id === admin.id && body.status !== "active") {
      throw forbidden("You cannot suspend or ban your own administrator account");
    }
    if (body.status === "banned" || body.status === "suspended") {
      if (!body.reason || body.reason.trim() === "") {
        throw validationFailed("A reason is required to suspend or ban an account");
      }
      await assertLastAdminSafe(target, body.status === "banned" ? "banned" : "suspended");
    }
    const ts = now();
    let suspendedUntil: number | null = null;
    if (body.status === "suspended") {
      if (body.suspendedUntil !== undefined && body.suspendedUntil !== null) suspendedUntil = body.suspendedUntil;
      else if (body.durationDays) suspendedUntil = ts + body.durationDays * 24 * 60 * 60 * 1000;
      if (suspendedUntil !== null && suspendedUntil <= ts) {
        throw validationFailed("The suspension end date must be in the future");
      }
    }
    await getDb().run(
      `UPDATE users
       SET account_status = ?, disabled = ?, status_reason = ?, status_updated_at = ?, suspended_until = ?, updated_at = ?
       WHERE id = ?`,
      body.status,
      body.status === "banned" ? 1 : 0,
      body.reason?.trim() ?? "",
      ts,
      suspendedUntil,
      ts,
      targetId,
    );
    if (body.status !== "active") {
      await getDb().run("DELETE FROM sessions WHERE user_id = ?", targetId);
    }
    const action =
      body.status === "banned"
        ? "admin.user.ban"
        : body.status === "suspended"
          ? "admin.user.suspend"
          : previous === "banned"
            ? "admin.user.unban"
            : previous === "suspended"
              ? "admin.user.restore"
              : "admin.user.status";
    recordAudit({
      actorId: admin.id,
      actorEmail: admin.email,
      action,
      targetType: "user",
      targetId,
      ip: clientIp(c),
      meta: {
        from: previous,
        to: body.status,
        reason: body.reason?.trim() ?? "",
        suspendedUntil,
      },
    });
    const updated = await getDb().get<UserRow>("SELECT * FROM users WHERE id = ?", targetId);
    return c.json({ ok: true, user: updated ? await adminUserDto(updated) : null });
  });

  app.patch("/api/admin/users/:id/restrictions", async (c) => {
    const admin = requireAdmin(c);
    const targetId = c.req.param("id");
    const body = parseBody(
      z.object({
        restrictions: z.array(z.string()).max(ACCOUNT_PERMISSION_IDS.length),
        reason: z.string().trim().max(500).optional(),
      }),
      await c.req.json().catch(() => ({})),
    );
    const invalid = body.restrictions.filter((id) => !ACCOUNT_PERMISSION_IDS.includes(id as AccountPermissionId));
    if (invalid.length > 0) throw validationFailed(`Unknown permission: ${invalid.join(", ")}`);
    const target = await getDb().get<UserRow>("SELECT * FROM users WHERE id = ?", targetId);
    if (!target) throw notFound("User not found");
    const clean = [...new Set(body.restrictions)] as AccountPermissionId[];
    await getDb().run(
      "UPDATE users SET restrictions = ?, updated_at = ? WHERE id = ?",
      JSON.stringify(clean),
      now(),
      targetId,
    );
    recordAudit({
      actorId: admin.id,
      actorEmail: admin.email,
      action: "admin.user.restrictions",
      targetType: "user",
      targetId,
      ip: clientIp(c),
      meta: { restrictions: clean, reason: body.reason?.trim() ?? "" },
    });
    const updated = await getDb().get<UserRow>("SELECT * FROM users WHERE id = ?", targetId);
    return c.json({ ok: true, user: updated ? await adminUserDto(updated) : null });
  });

  app.delete("/api/admin/users/:id/restrictions", async (c) => {
    const admin = requireAdmin(c);
    const targetId = c.req.param("id");
    const target = await getDb().get<UserRow>("SELECT * FROM users WHERE id = ?", targetId);
    if (!target) throw notFound("User not found");
    await getDb().run("UPDATE users SET restrictions = '[]', updated_at = ? WHERE id = ?", now(), targetId);
    recordAudit({
      actorId: admin.id,
      actorEmail: admin.email,
      action: "admin.user.restore_permissions",
      targetType: "user",
      targetId,
      ip: clientIp(c),
      meta: { restored: true },
    });
    const updated = await getDb().get<UserRow>("SELECT * FROM users WHERE id = ?", targetId);
    return c.json({ ok: true, user: updated ? await adminUserDto(updated) : null });
  });

  app.post("/api/admin/users/:id/complimentary", async (c) => {
    const admin = requireAdmin(c);
    const targetId = c.req.param("id");
    const body = parseBody(
      z.object({
        days: z.number().int().min(0).max(3650).nullable().optional(),
        reason: z.string().trim().max(500).optional(),
      }),
      await c.req.json().catch(() => ({})),
    );
    const target = await getDb().get<UserRow>("SELECT * FROM users WHERE id = ?", targetId);
    if (!target) throw notFound("User not found");
    const grant = await grantComplimentaryAccess({
      userId: targetId,
      grantedBy: admin.id,
      days: body.days ?? 0,
      reason: body.reason?.trim() || "Administrator granted complimentary access",
    });
    recordAudit({
      actorId: admin.id,
      actorEmail: admin.email,
      action: "admin.user.complimentary_grant",
      targetType: "user",
      targetId,
      ip: clientIp(c),
      meta: { days: body.days ?? 0, reason: body.reason?.trim() ?? "", expiresAt: grant.expiresAt },
    });
    const updated = await getDb().get<UserRow>("SELECT * FROM users WHERE id = ?", targetId);
    return c.json({
      ok: true,
      expiresAt: grant.expiresAt,
      subscription: await subscriptionSummary(targetId),
      user: updated ? await adminUserDto(updated) : null,
    });
  });

  app.delete("/api/admin/users/:id/complimentary", async (c) => {
    const admin = requireAdmin(c);
    const targetId = c.req.param("id");
    const target = await getDb().get<UserRow>("SELECT * FROM users WHERE id = ?", targetId);
    if (!target) throw notFound("User not found");
    await revokeComplimentaryAccess(targetId);
    recordAudit({
      actorId: admin.id,
      actorEmail: admin.email,
      action: "admin.user.complimentary_revoke",
      targetType: "user",
      targetId,
      ip: clientIp(c),
      meta: { reason: String((await c.req.json().catch(() => ({})))?.reason ?? "") },
    });
    const updated = await getDb().get<UserRow>("SELECT * FROM users WHERE id = ?", targetId);
    return c.json({
      ok: true,
      subscription: await subscriptionSummary(targetId),
      user: updated ? await adminUserDto(updated) : null,
    });
  });

  app.get("/api/admin/audit", async (c) => {
    requireAdmin(c);
    const limit = Math.min(Number(c.req.query("limit") ?? 100), 500);
    const action = c.req.query("action");
    const rows = action
      ? await getDb().all<AuditEventDto & { meta: string }>(
          "SELECT * FROM audit_events WHERE action LIKE ? ORDER BY id DESC LIMIT ?",
          `${action}%`,
          limit,
        )
      : await getDb().all<AuditEventDto & { meta: string }>(
          "SELECT * FROM audit_events ORDER BY id DESC LIMIT ?",
          limit,
        );
    return c.json({ events: rows.map((e) => ({ ...e, meta: parseJson(e.meta, {}) })) });
  });

  app.get("/api/admin/jobs", async (c) => {
    requireAdmin(c);
    const status = c.req.query("status");
    const limit = Math.min(Number(c.req.query("limit") ?? 100), 500);
    const rows = status
      ? await getDb().all<JobRow>("SELECT * FROM jobs WHERE status = ? ORDER BY created_at DESC LIMIT ?", status, limit)
      : await getDb().all<JobRow>("SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?", limit);
    return c.json({ jobs: rows.map(toJobDto) });
  });

  // Billing visibility for support and reconciliation. Provider secrets,
  // authorization codes, email tokens and raw webhook bodies are never returned.
  app.get("/api/admin/billing", async (c) => {
    requireAdmin(c);
    const db = getDb();
    const [subscriptions, payments, webhookEvents, plans, subCounts, payCounts, webhookCount] =
      await Promise.all([
        db.all<any>(
          `SELECT s.id, s.user_id, u.email, u.name, s.plan_id, s.currency, s.amount_minor, s.status,
                  s.payment_method, s.mandate_status, s.source, s.current_period_start,
                  s.current_period_end, s.next_payment_date, s.cancel_at_period_end, s.canceled_at,
                  s.grace_until, s.updated_at
           FROM billing_subscriptions s
           LEFT JOIN users u ON u.id = s.user_id
           ORDER BY s.updated_at DESC LIMIT 200`,
        ),
        db.all<any>(
          `SELECT p.id, p.user_id, u.email, p.paystack_reference, p.amount_minor, p.currency,
                  p.status, p.failure_reason, p.paid_at, p.created_at
           FROM billing_payments p
           LEFT JOIN users u ON u.id = p.user_id
           ORDER BY p.created_at DESC LIMIT 100`,
        ),
        db.all<any>(
          `SELECT id, event_type, paystack_reference, processed_at, processed_at AS created_at
           FROM billing_webhook_events ORDER BY processed_at DESC LIMIT 100`,
        ),
        db.all<any>(
          `SELECT id, currency, amount_minor, interval, name, paystack_plan_code,
                  last_error, last_error_at, created_at, updated_at
           FROM billing_plans ORDER BY currency, amount_minor`,
        ),
        db.all<{ status: string; c: number }>(
          "SELECT status, COUNT(*) AS c FROM billing_subscriptions GROUP BY status",
        ),
        db.all<{ status: string; c: number }>(
          "SELECT status, COUNT(*) AS c FROM billing_payments GROUP BY status",
        ),
        db.get<{ c: number }>("SELECT COUNT(*) AS c FROM billing_webhook_events"),
      ]);
    return c.json({
      counts: {
        subscriptionsByStatus: Object.fromEntries(subCounts.map((r) => [r.status, Number(r.c)])),
        paymentsByStatus: Object.fromEntries(payCounts.map((r) => [r.status, Number(r.c)])),
        webhookEvents: Number(webhookCount?.c ?? 0),
      },
      plans: plans.map((plan) => ({
        id: plan.id,
        currency: plan.currency,
        amountMinor: Number(plan.amount_minor),
        interval: plan.interval,
        name: plan.name,
        available: Boolean(plan.paystack_plan_code) && !plan.last_error,
        error: plan.last_error || null,
        errorAt: plan.last_error_at ?? null,
        updatedAt: plan.updated_at,
      })),
      subscriptions: subscriptions.map((s) => ({
        id: s.id,
        userId: s.user_id,
        email: s.email ?? null,
        name: s.name ?? null,
        planId: s.plan_id,
        currency: s.currency,
        amountMinor: Number(s.amount_minor),
        status: s.status,
        paymentMethod: s.payment_method,
        mandateStatus: s.mandate_status,
        source: s.source ?? "paid",
        currentPeriodStart: s.current_period_start,
        currentPeriodEnd: s.current_period_end,
        nextPaymentDate: s.next_payment_date,
        cancelAtPeriodEnd: Boolean(s.cancel_at_period_end),
        canceledAt: s.canceled_at,
        graceUntil: s.grace_until,
        updatedAt: s.updated_at,
      })),
      payments: payments.map((p) => ({
        id: p.id,
        userId: p.user_id,
        email: p.email ?? null,
        reference: p.paystack_reference,
        amountMinor: Number(p.amount_minor),
        currency: p.currency,
        status: p.status,
        failureReason: p.failure_reason || null,
        paidAt: p.paid_at,
        createdAt: p.created_at,
      })),
      webhookEvents: webhookEvents.map((e) => ({
        id: e.id,
        eventType: e.event_type,
        reference: e.paystack_reference,
        processedAt: e.processed_at,
      })),
    });
  });

  app.get("/api/admin/system", async (c) => {
    requireAdmin(c);
    const db = getDb();
    let diskFree: number | null = null;
    try {
      const stats = statfsSync(config.dataDir);
      diskFree = Number(stats.bavail) * Number(stats.bsize);
    } catch {
      diskFree = null;
    }
    const hostOk = await import("../tabbycat/postgres").then((m) => m.isPostgresAvailableForHosting());
    const [users, instances, runningInstances, jobs] = await Promise.all([
      db.get<{ c: number }>("SELECT COUNT(*) AS c FROM users"),
      db.get<{ c: number }>("SELECT COUNT(*) AS c FROM instances WHERE deleted_at IS NULL"),
      db.get<{ c: number }>("SELECT COUNT(*) AS c FROM instances WHERE status = 'running' AND deleted_at IS NULL"),
      db.get<{ c: number }>("SELECT COUNT(*) AS c FROM jobs"),
    ]);
    const payload: SystemStatusDto = {
      prerequisites: await checkPrerequisites(true),
      versions: await Promise.all(
        config.tabbycatVersions.map(async (tag) => ({ tag, cached: await isVersionReady(tag) })),
      ),
      counts: {
        users: Number(users?.c ?? 0),
        instances: Number(instances?.c ?? 0),
        runningInstances: Number(runningInstances?.c ?? 0),
        jobs: Number(jobs?.c ?? 0),
      },
      dataDir: config.dataDir,
      diskFreeBytes: diskFree,
      hostingAvailable: hostOk,
    };
    return c.json(payload);
  });

  const invitationSchema = z.object({
    email: z
      .string()
      .trim()
      .max(254)
      .optional()
      .transform((v) => (v ? v.toLowerCase() : "")),
    label: z.string().trim().max(120).optional().default(""),
    note: z.string().trim().max(500).optional().default(""),
    complimentaryAccess: z.boolean().optional().default(true),
    complimentaryDays: z.number().int().min(0).max(3650).nullable().optional(),
    expiresAt: z.number().int().positive().nullable().optional(),
    expiresInDays: z.number().int().min(1).max(365).optional(),
  });

  app.post("/api/admin/invitations", async (c) => {
    const admin = requireAdmin(c);
    const body = parseBody(invitationSchema, await c.req.json().catch(() => ({})));
    const email = body.email ?? "";
    if (email !== "" && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      throw validationFailed("Enter a valid recipient email address, or leave it blank for an unrestricted invitation");
    }
    const ts = now();
    let expiresAt: number;
    if (body.expiresAt) {
      if (body.expiresAt <= ts) throw validationFailed("The invitation expiry must be in the future");
      expiresAt = body.expiresAt;
    } else {
      expiresAt = ts + (body.expiresInDays ?? 7) * 24 * 60 * 60 * 1000;
    }
    const rawToken = randomToken(32);
    const tokenHash = hashToken(rawToken);
    const id = `inv_${randomToken(9)}`;
    await getDb().run(
      `INSERT INTO invitations
         (id, email, label, token_hash, created_by, created_at, expires_at, complimentary_days, complimentary_reason, complimentary_access)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      email,
      body.label ?? "",
      tokenHash,
      admin.id,
      ts,
      expiresAt,
      body.complimentaryDays ?? 0,
      body.note ?? "",
      body.complimentaryAccess ? 1 : 0,
    );
    const link = `${publicAppUrl()}/auth?invite=${encodeURIComponent(rawToken)}`;
    recordAudit({
      actorId: admin.id,
      actorEmail: admin.email,
      action: "admin.invitation.create",
      targetType: "invitation",
      targetId: id,
      ip: clientIp(c),
      meta: {
        email: email || null,
        label: body.label ?? "",
        complimentaryDays: body.complimentaryDays ?? 0,
        complimentaryAccess: body.complimentaryAccess,
        expiresAt,
      },
    });
    const row = await getDb().get<InvitationRow>("SELECT * FROM invitations WHERE id = ?", id);
    return c.json({ id, link, invitation: invitationDto(row!) }, 201);
  });

  app.get("/api/admin/invitations", async (c) => {
    requireAdmin(c);
    const statusFilter = (c.req.query("status") ?? "").trim().toLowerCase();
    const rows = await getDb().all<InvitationRow>("SELECT * FROM invitations ORDER BY created_at DESC LIMIT 500");
    const invitations = rows.map(invitationDto).filter((inv) => !statusFilter || inv.status === statusFilter);
    return c.json({ invitations });
  });

  app.post("/api/admin/invitations/:id/revoke", async (c) => {
    const admin = requireAdmin(c);
    const id = c.req.param("id");
    const row = await getDb().get<InvitationRow>("SELECT * FROM invitations WHERE id = ?", id);
    if (!row) throw notFound("Invitation not found");
    if (row.used_at) throw conflict("This invitation has already been accepted");
    if (row.revoked_at) return c.json({ ok: true, invitation: invitationDto(row) });
    const ts = now();
    if (Number(row.expires_at) <= ts) throw conflict("This invitation has already expired");
    await getDb().run(
      "UPDATE invitations SET revoked_at = ?, revoked_by = ? WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL",
      ts,
      admin.id,
      id,
    );
    const reason = String((await c.req.json().catch(() => ({})))?.reason ?? "").trim();
    recordAudit({
      actorId: admin.id,
      actorEmail: admin.email,
      action: "admin.invitation.revoke",
      targetType: "invitation",
      targetId: id,
      ip: clientIp(c),
      meta: { email: row.email || null, label: row.label, reason },
    });
    const updated = await getDb().get<InvitationRow>("SELECT * FROM invitations WHERE id = ?", id);
    return c.json({ ok: true, invitation: invitationDto(updated!) });
  });
}
