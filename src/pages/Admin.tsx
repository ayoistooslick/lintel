import { useEffect, useState } from "react";
import { Copy, RefreshCw, Search, UserCog } from "../components/icons";
import { api, useApi, type AuditEventDto, type JobDto, type SystemStatusDto } from "../lib/api";
import { useAuth } from "../lib/auth";
import { Badge, Button, Card, ErrorBanner, Field, Input, Modal, Select, Spinner, timeAgo } from "../components/ui";
import { reportActionError, toast } from "../components/Toast";
import { ACCOUNT_PERMISSION_DEFINITIONS } from "../shared/permissions";

interface Overview {
  counts: {
    users: number;
    usersByStatus?: Record<string, number>;
    pendingInvitations?: number;
    instances: number;
    instancesByStatus: Record<string, number>;
    jobsByStatus: Record<string, number>;
  };
  failedJobs: JobDto[];
  recentAudit: AuditEventDto[];
}

interface SubscriptionSummary {
  status: string;
  planId: string;
  planName: string;
  active: boolean;
  source: string | null;
  currentPeriodEnd: number | null;
  grantExpiresAt: number | null;
  cancelAtPeriodEnd: boolean;
}

interface AdminUser {
  id: string;
  email: string;
  name: string;
  role: "user" | "admin";
  disabled: boolean;
  accountStatus: "active" | "suspended" | "banned";
  statusReason: string;
  suspendedUntil: number | null;
  restrictions: string[];
  createdAt: number;
  updatedAt: number;
  emailVerified: boolean;
  emailVerifiedAt: number | null;
  plan: string;
  subscription: SubscriptionSummary | null;
}

interface InvitationDto {
  id: string;
  email: string | null;
  label: string;
  note: string;
  status: "pending" | "accepted" | "expired" | "revoked";
  createdAt: number;
  expiresAt: number;
  usedAt: number | null;
  usedByUserId: string | null;
  revokedAt: number | null;
  complimentaryAccess: boolean;
  complimentaryDays: number;
  createdBy: string | null;
}

interface UserDetail {
  user: AdminUser;
  subscription: SubscriptionSummary | null;
  invitations: InvitationDto[];
  activity: (AuditEventDto & { meta?: Record<string, unknown> })[];
  payments: { id: string; reference: string; amountMinor: number; currency: string; status: string; paidAt: number | null; createdAt: number }[];
  tournamentCount: number;
}

const TABS = ["Overview", "Users", "Invitations", "Billing", "Audit", "System"] as const;

const statusTone: Record<string, "success" | "warning" | "danger" | "neutral" | "info"> = {
  active: "success",
  pending: "info",
  suspended: "warning",
  banned: "danger",
  accepted: "success",
  expired: "neutral",
  revoked: "danger",
};

export function AdminPage() {
  const [tab, setTab] = useState<(typeof TABS)[number]>("Overview");
  const overview = useApi<Overview>("/api/admin/overview", { pollMs: 10000 });
  const audit = useApi<{ events: AuditEventDto[] }>("/api/admin/audit?limit=100", { pollMs: 15000 });
  const system = useApi<SystemStatusDto>("/api/admin/system");

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">Admin console</h1>
        <p className="mt-1 text-sm text-haze">
          Accounts, invitations, permission restrictions and audit history. Tournaments are managed from the normal hosting pages.
        </p>
      </div>

      <div className="flex flex-wrap gap-1 rounded-lg border border-line bg-ink-900/60 p-1" role="tablist" aria-label="Admin sections">
        {TABS.map((t) => (
          <button
            key={t}
            role="tab"
            aria-selected={tab === t}
            onClick={() => setTab(t)}
            className={`rounded-md px-3 py-1.5 text-sm transition-colors ${tab === t ? "bg-ink-750 text-mist" : "text-haze hover:text-mist"}`}
          >
            {t}
          </button>
        ))}
      </div>

      {tab === "Overview" && (
        <div className="space-y-4">
          {overview.error && <ErrorBanner message={overview.error} />}
          {overview.loading && <Spinner label="Loading overview…" />}
          {overview.data && (
            <>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <Stat label="Registered users" value={overview.data.counts.users} />
                <Stat label="Active accounts" value={overview.data.counts.usersByStatus?.active ?? 0} tone="success" />
                <Stat
                  label="Suspended or banned"
                  value={(overview.data.counts.usersByStatus?.suspended ?? 0) + (overview.data.counts.usersByStatus?.banned ?? 0)}
                  tone={(overview.data.counts.usersByStatus?.banned ?? 0) > 0 ? "danger" : "neutral"}
                />
                <Stat label="Pending invitations" value={overview.data.counts.pendingInvitations ?? 0} />
              </div>

              <Card title="Recent failed jobs">
                {overview.data.failedJobs.length === 0 ? (
                  <p className="text-sm text-haze">No failed jobs.</p>
                ) : (
                  <div className="space-y-1">
                    {overview.data.failedJobs.map((job) => (
                      <div key={job.id} className="rounded-md px-2 py-1.5 text-sm odd:bg-ink-900/40">
                        <div className="flex items-center justify-between gap-2">
                          <span className="mono text-xs">{job.type}</span>
                          <span className="text-xs text-faint">{timeAgo(job.finishedAt ?? job.createdAt)}</span>
                        </div>
                        {job.error && <div className="mt-0.5 truncate text-xs text-rose-500">{job.error}</div>}
                      </div>
                    ))}
                  </div>
                )}
              </Card>

              <Card title="Recent administrative and account activity">
                <AuditTable events={overview.data.recentAudit} />
              </Card>
            </>
          )}
        </div>
      )}

      {tab === "Users" && <UsersPanel />}
      {tab === "Invitations" && <InvitationsPanel />}
      {tab === "Billing" && <BillingPanel />}

      {tab === "Audit" && (
        <Card
          title="Audit trail"
          actions={
            <Button variant="secondary" size="sm" onClick={() => audit.refresh()}>
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" /> Refresh
            </Button>
          }
        >
          {audit.loading && <Spinner />}
          <AuditTable events={audit.data?.events ?? []} />
        </Card>
      )}

      {tab === "System" && (
        <div className="grid gap-4 lg:grid-cols-2">
          <Card title="Hosting prerequisites">
            {system.loading && <Spinner />}
            <div className="space-y-1.5">
              {(system.data?.prerequisites ?? []).map((p) => (
                <div key={p.name} className="flex items-center justify-between gap-2 text-sm">
                  <span className="mono text-xs">{p.name}</span>
                  <span className="flex items-center gap-2">
                    <span className="min-w-0 break-words text-xs text-haze">{p.detail}</span>
                    <Badge tone={p.ok ? "success" : "danger"}>{p.ok ? "ok" : "missing"}</Badge>
                  </span>
                </div>
              ))}
            </div>
          </Card>
          <Card title="Runtime">
            <div className="space-y-1.5 text-sm">
              <div className="flex justify-between">
                <span className="text-haze">Data directory</span>
                <span className="mono text-xs">{system.data?.dataDir}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-haze">Free disk</span>
                <span className="mono text-xs">
                  {system.data?.diskFreeBytes != null ? `${(system.data.diskFreeBytes / 1024 ** 3).toFixed(1)} GB` : "unknown"}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-haze">Configured versions</span>
                <span className="mono text-xs">
                  {(system.data?.versions ?? []).map((v) => `${v.tag}${v.cached ? " (cached)" : ""}`).join(", ")}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-haze">Total jobs</span>
                <span className="mono text-xs">{system.data?.counts.jobs ?? "-"}</span>
              </div>
            </div>
          </Card>
        </div>
      )}
    </div>
  );
}

interface AdminBilling {
  counts: {
    subscriptionsByStatus: Record<string, number>;
    paymentsByStatus: Record<string, number>;
    webhookEvents: number;
  };
  plans: {
    id: string;
    currency: string;
    amountMinor: number;
    interval: string;
    name: string;
    available: boolean;
    error: string | null;
    errorAt: number | null;
    updatedAt: number;
  }[];
  subscriptions: {
    id: string;
    userId: string;
    email: string | null;
    name: string | null;
    currency: string;
    amountMinor: number;
    status: string;
    paymentMethod: string;
    mandateStatus: string | null;
    source: string;
    currentPeriodEnd: number | null;
    cancelAtPeriodEnd: boolean;
    updatedAt: number;
  }[];
  payments: {
    id: string;
    userId: string | null;
    email: string | null;
    reference: string;
    amountMinor: number;
    currency: string;
    status: string;
    failureReason: string | null;
    paidAt: number | null;
    createdAt: number;
  }[];
  webhookEvents: { id: string; eventType: string; reference: string | null; processedAt: number }[];
}

function formatAdminAmount(amountMinor: number, currency: string): string {
  const major = amountMinor / 100;
  if (currency === "NGN") return `₦${major.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return `${currency} ${major.toFixed(2)}`;
}

function BillingPanel() {
  const billing = useApi<AdminBilling>("/api/admin/billing", { pollMs: 15000 });
  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm text-haze">
          Subscription state, payments and processed Paystack webhooks. Raw provider payloads and credentials are not shown.
        </p>
        <Button variant="secondary" size="sm" onClick={() => billing.refresh()}>
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" /> Refresh
        </Button>
      </div>
      {billing.error && <ErrorBanner message={billing.error} />}
      {billing.loading && <Spinner label="Loading billing…" />}
      {billing.data && (
        <>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Stat label="Active subscriptions" value={billing.data.counts.subscriptionsByStatus.active ?? 0} tone="success" />
            <Stat label="Past due" value={billing.data.counts.subscriptionsByStatus.past_due ?? 0} tone={(billing.data.counts.subscriptionsByStatus.past_due ?? 0) > 0 ? "danger" : "neutral"} />
            <Stat label="Successful payments" value={billing.data.counts.paymentsByStatus.success ?? 0} />
            <Stat label="Webhook events" value={billing.data.counts.webhookEvents} />
          </div>
          <Card title="Subscriptions">
            {billing.data.subscriptions.length === 0 ? (
              <p className="text-sm text-haze">No subscriptions yet.</p>
            ) : (
              <div className="space-y-1.5">
                {billing.data.subscriptions.map((sub) => (
                  <div key={sub.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md px-2 py-1.5 text-sm odd:bg-ink-900/40">
                    <div className="min-w-0">
                      <div className="truncate text-mist">{sub.email ?? "Unknown account"}</div>
                      <div className="text-xs text-haze">
                        {formatAdminAmount(sub.amountMinor, sub.currency)} · {sub.source} · {sub.paymentMethod}
                        {sub.mandateStatus ? ` (${sub.mandateStatus})` : ""}
                        {sub.currentPeriodEnd ? ` · ends ${new Date(sub.currentPeriodEnd).toLocaleDateString()}` : ""}
                      </div>
                    </div>
                    <Badge tone={sub.status === "active" ? "success" : sub.status === "past_due" ? "warning" : sub.status === "pending" ? "info" : "neutral"}>
                      {sub.status}{sub.cancelAtPeriodEnd ? " · cancels" : ""}
                    </Badge>
                  </div>
                ))}
              </div>
            )}
          </Card>
          <Card title="Recent payments">
            {billing.data.payments.length === 0 ? (
              <p className="text-sm text-haze">No payments yet.</p>
            ) : (
              <div className="space-y-1.5">
                {billing.data.payments.map((payment) => (
                  <div key={payment.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md px-2 py-1.5 text-sm odd:bg-ink-900/40">
                    <div className="min-w-0">
                      <div className="truncate text-mist">{payment.email ?? "Deleted account"}</div>
                      <div className="mono truncate text-xs text-haze">{payment.reference}</div>
                    </div>
                    <div className="shrink-0 text-right">
                      <div className="text-mist">{formatAdminAmount(payment.amountMinor, payment.currency)}</div>
                      <div className="text-xs text-haze">
                        {payment.status} · {timeAgo(payment.paidAt ?? payment.createdAt)}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </Card>
          <Card title="Recent webhook events">
            {billing.data.webhookEvents.length === 0 ? (
              <p className="text-sm text-haze">No webhook events yet.</p>
            ) : (
              <div className="space-y-1">
                {billing.data.webhookEvents.map((event) => (
                  <div key={event.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md px-2 py-1.5 text-sm odd:bg-ink-900/40">
                    <span className="mono text-xs">{event.eventType}</span>
                    <span className="truncate text-xs text-haze">{event.reference ?? event.id}</span>
                    <span className="text-xs text-faint">{timeAgo(event.processedAt)}</span>
                  </div>
                ))}
              </div>
            )}
          </Card>
          <Card title="Payment plans">
            <div className="space-y-1.5">
              {billing.data.plans.map((plan) => (
                <div key={plan.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md px-2 py-1.5 text-sm odd:bg-ink-900/40">
                  <span className="text-mist">
                    {plan.name} · {formatAdminAmount(plan.amountMinor, plan.currency)} / {plan.interval}
                  </span>
                  <Badge tone={plan.available ? "success" : "danger"}>
                    {plan.available ? "ready" : plan.error ? "error" : "not ready"}
                  </Badge>
                </div>
              ))}
            </div>
          </Card>
        </>
      )}
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value: number; tone?: "success" | "danger" | "neutral" }) {
  const color = tone === "success" ? "text-moss-500" : tone === "danger" ? "text-rose-500" : "text-mist";
  return (
    <div className="panel p-4">
      <div className="label-caps">{label}</div>
      <div className={`mt-1 text-2xl font-semibold ${color}`}>{value}</div>
    </div>
  );
}

function AuditTable({ events }: { events: AuditEventDto[] }) {
  if (events.length === 0) return <p className="text-sm text-haze">No audit events.</p>;
  return (
    <>
      <div className="space-y-1.5 md:hidden">
        {events.map((e) => (
          <div key={e.id} className="min-w-0 rounded-md border border-line bg-ink-900/50 p-2.5 text-xs">
            <div className="flex min-w-0 items-center justify-between gap-2">
              <span className="mono break-words text-mist">{e.action}</span>
              <span className="shrink-0 text-haze">{timeAgo(e.ts)}</span>
            </div>
            <div className="mt-1 break-words text-haze">
              {e.actorEmail || "system"} · {e.targetType} {e.targetId}
            </div>
          </div>
        ))}
      </div>
      <div className="hidden overflow-x-auto md:block">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-line text-left text-xs text-haze">
              <th className="py-2 pr-3">When</th>
              <th className="py-2 pr-3">Admin / actor</th>
              <th className="py-2 pr-3">Action</th>
              <th className="py-2 pr-3">Affected account</th>
            </tr>
          </thead>
          <tbody>
            {events.map((e) => (
              <tr key={e.id} className="border-b border-line/50">
                <td className="py-2 pr-3 text-xs text-haze">{timeAgo(e.ts)}</td>
                <td className="py-2 pr-3 text-xs">{e.actorEmail || "system"}</td>
                <td className="py-2 pr-3 mono text-xs">{e.action}</td>
                <td className="py-2 pr-3 text-xs text-haze">
                  {e.targetType} {e.targetId}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function accountStatusBadge(user: AdminUser) {
  return (
    <Badge tone={user.accountStatus === "active" ? "success" : user.accountStatus === "suspended" ? "warning" : "danger"}>
      {user.accountStatus}
    </Badge>
  );
}

function UsersPanel() {
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const [role, setRole] = useState("");
  const [verified, setVerified] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [appliedQuery, setAppliedQuery] = useState("");
  const [nonce, setNonce] = useState(0);

  const params = new URLSearchParams();
  if (appliedQuery.trim()) params.set("q", appliedQuery.trim());
  if (status) params.set("status", status);
  if (role) params.set("role", role);
  if (verified) params.set("verified", verified);
  const listPath = `/api/admin/users${params.toString() ? `?${params.toString()}` : ""}`;
  const users = useApi<{ users: AdminUser[] }>(`${listPath}${listPath.includes("?") ? "&" : "?"}v=${nonce}`);

  const submitSearch = (e: React.FormEvent) => {
    e.preventDefault();
    setAppliedQuery(query);
  };

  const refreshAll = () => {
    users.refresh();
    setNonce((n) => n + 1);
  };

  return (
    <div className="space-y-4">
      <Card title="Find accounts">
        <form onSubmit={submitSearch} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
          <div className="lg:col-span-2">
            <Field label="Search">
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Email, name or account id"
                aria-label="Search users"
              />
            </Field>
          </div>
          <Field label="Account status">
            <Select value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Filter by account status">
              <option value="">All</option>
              <option value="active">Active</option>
              <option value="suspended">Suspended</option>
              <option value="banned">Banned</option>
            </Select>
          </Field>
          <Field label="Role">
            <Select value={role} onChange={(e) => setRole(e.target.value)} aria-label="Filter by role">
              <option value="">All</option>
              <option value="user">User</option>
              <option value="admin">Administrator</option>
            </Select>
          </Field>
          <Field label="Email verified">
            <Select value={verified} onChange={(e) => setVerified(e.target.value)} aria-label="Filter by verification">
              <option value="">All</option>
              <option value="true">Verified</option>
              <option value="false">Unverified</option>
            </Select>
          </Field>
          <div className="flex items-end gap-2 sm:col-span-2 lg:col-span-5">
            <Button type="submit" size="sm">
              <Search className="h-3.5 w-3.5" aria-hidden="true" /> Search
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => {
                setQuery("");
                setAppliedQuery("");
                setStatus("");
                setRole("");
                setVerified("");
              }}
            >
              Clear filters
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={refreshAll}>
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" /> Refresh
            </Button>
          </div>
        </form>
      </Card>

      <Card title={`Registered users (${users.data?.users.length ?? 0})`}>
        {users.error && <ErrorBanner message={users.error} />}
        {users.loading && <Spinner />}
        <div className="space-y-2 md:hidden">
          {(users.data?.users ?? []).map((u) => (
            <button
              key={u.id}
              type="button"
              onClick={() => setSelectedId(u.id)}
              className="block w-full min-w-0 rounded-md border border-line bg-ink-900/50 p-3 text-left text-sm hover:border-signal/40"
            >
              <div className="break-words font-medium text-mist">{u.email}</div>
              <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-haze">
                <span>{u.name || "No name"}</span>
                <Badge tone={u.role === "admin" ? "warning" : "neutral"}>{u.role}</Badge>
                {accountStatusBadge(u)}
                <Badge tone={u.emailVerified ? "success" : "danger"}>{u.emailVerified ? "verified" : "unverified"}</Badge>
              </div>
              <div className="mt-1 text-xs text-haze">
                {u.subscription?.planName ?? u.plan} · {u.subscription?.status ?? "no subscription"} · joined {timeAgo(u.createdAt)}
              </div>
            </button>
          ))}
          {users.data && users.data.users.length === 0 && <p className="text-sm text-haze">No accounts match these filters.</p>}
        </div>
        <div className="hidden overflow-x-auto md:block">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-line text-left text-xs text-haze">
                <th className="py-2 pr-3">Email</th>
                <th className="py-2 pr-3">Name</th>
                <th className="py-2 pr-3">Role</th>
                <th className="py-2 pr-3">Account status</th>
                <th className="py-2 pr-3">Verified</th>
                <th className="py-2 pr-3">Plan</th>
                <th className="py-2 pr-3">Subscription</th>
                <th className="py-2 pr-3">Created</th>
                <th className="py-2 pr-3">Actions</th>
              </tr>
            </thead>
            <tbody>
              {(users.data?.users ?? []).map((u) => (
                <tr key={u.id} className="border-b border-line/50">
                  <td className="py-2 pr-3 text-xs">{u.email}</td>
                  <td className="py-2 pr-3 text-xs">{u.name || "—"}</td>
                  <td className="py-2 pr-3">
                    <Badge tone={u.role === "admin" ? "warning" : "neutral"}>{u.role}</Badge>
                  </td>
                  <td className="py-2 pr-3">{accountStatusBadge(u)}</td>
                  <td className="py-2 pr-3">
                    <Badge tone={u.emailVerified ? "success" : "danger"}>{u.emailVerified ? "verified" : "unverified"}</Badge>
                  </td>
                  <td className="py-2 pr-3 text-xs">{u.subscription?.planName ?? u.plan}</td>
                  <td className="py-2 pr-3 text-xs">{u.subscription?.status ?? "none"}</td>
                  <td className="py-2 pr-3 text-xs text-haze">{timeAgo(u.createdAt)}</td>
                  <td className="py-2 pr-3 text-xs">
                    <button className="inline-flex items-center gap-1 text-accent hover:underline" onClick={() => setSelectedId(u.id)}>
                      <UserCog className="h-3.5 w-3.5" aria-hidden="true" /> Manage
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {users.data && users.data.users.length === 0 && <p className="py-4 text-sm text-haze">No accounts match these filters.</p>}
        </div>
      </Card>

      {selectedId && (
        <UserDetailModal
          userId={selectedId}
          onClose={() => setSelectedId(null)}
          onChanged={refreshAll}
        />
      )}
    </div>
  );
}

function UserDetailModal({ userId, onClose, onChanged }: { userId: string; onClose: () => void; onChanged: () => void }) {
  const { user: me } = useAuth();
  const detail = useApi<UserDetail>(`/api/admin/users/${encodeURIComponent(userId)}`);
  const [reason, setReason] = useState("");
  const [suspendDays, setSuspendDays] = useState("");
  const [grantDays, setGrantDays] = useState("");
  const [grantReason, setGrantReason] = useState("");
  const [selectedRestrictions, setSelectedRestrictions] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (detail.data?.user.restrictions) setSelectedRestrictions(detail.data.user.restrictions);
  }, [detail.data?.user.id, detail.data?.user.restrictions.join(",")]);

  const run = async (fn: () => Promise<unknown>, fallback: string) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      detail.refresh();
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : fallback);
    } finally {
      setBusy(false);
    }
  };

  const user = detail.data?.user;
  const isSelf = user?.id === me?.id;

  return (
    <Modal title={user ? `Account: ${user.email}` : "Account details"} onClose={onClose}>
      {detail.loading && <Spinner />}
      {detail.error && <ErrorBanner message={detail.error} />}
      {user && (
        <div className="space-y-4">
          <ErrorBanner message={error} />
          <div className="grid gap-2 text-sm sm:grid-cols-2">
            <DetailRow label="Name" value={user.name || "—"} />
            <DetailRow label="Account id" value={user.id} mono />
            <DetailRow label="Role" value={user.role} />
            <DetailRow label="Account status" value={user.accountStatus} />
            <DetailRow label="Email verified" value={user.emailVerified ? `Yes (${timeAgo(user.emailVerifiedAt)})` : "No"} />
            <DetailRow label="Created" value={`${new Date(user.createdAt).toLocaleString()} (${timeAgo(user.createdAt)})`} />
            <DetailRow label="Plan" value={detail.data?.subscription?.planName ?? user.plan} />
            <DetailRow
              label="Subscription"
              value={
                detail.data?.subscription
                  ? `${detail.data.subscription.status} · ${detail.data.subscription.source ?? "paid"}${
                      detail.data.subscription.grantExpiresAt
                        ? ` · expires ${new Date(detail.data.subscription.grantExpiresAt).toLocaleString()}`
                        : ""
                    }`
                  : "none"
              }
            />
            <DetailRow label="Tournaments" value={String(detail.data?.tournamentCount ?? 0)} />
            {user.statusReason && <DetailRow label="Last status reason" value={user.statusReason} />}
            {user.suspendedUntil && <DetailRow label="Suspended until" value={new Date(user.suspendedUntil).toLocaleString()} />}
          </div>

          <div className="rounded-lg border border-line bg-ink-900/40 p-3">
            <div className="label-caps">Reason for administrative action</div>
            <Input
              className="mt-1.5"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="Recorded in the audit log"
              aria-label="Reason for administrative action"
            />
          </div>

          <div className="rounded-lg border border-line bg-ink-900/40 p-3">
            <div className="label-caps">Account state</div>
            {isSelf && <p className="mt-1 text-xs text-haze">You cannot suspend, ban or demote your own account.</p>}
            <div className="mt-2 flex flex-wrap items-end gap-2">
              <div className="w-32">
                <Field label="Suspend days">
                  <Input
                    type="number"
                    min={1}
                    max={3650}
                    value={suspendDays}
                    onChange={(e) => setSuspendDays(e.target.value)}
                    placeholder="blank = open-ended"
                    aria-label="Suspend for days"
                  />
                </Field>
              </div>
              <Button
                variant="secondary"
                size="sm"
                disabled={busy || isSelf || user.accountStatus !== "active"}
                onClick={() =>
                  void run(
                    () =>
                      api.post(`/api/admin/users/${user.id}/status`, {
                        status: "suspended",
                        reason,
                        ...(suspendDays ? { durationDays: Number(suspendDays) } : {}),
                      }),
                    "The account could not be suspended.",
                  )
                }
              >
                Suspend
              </Button>
              <Button
                variant="danger"
                size="sm"
                disabled={busy || isSelf || user.accountStatus === "banned"}
                onClick={() => void run(() => api.post(`/api/admin/users/${user.id}/status`, { status: "banned", reason }), "The account could not be banned.")}
              >
                Ban
              </Button>
              <Button
                size="sm"
                disabled={busy || user.accountStatus === "active"}
                onClick={() => void run(() => api.post(`/api/admin/users/${user.id}/status`, { status: "active", reason }), "The account could not be restored.")}
              >
                Unban / restore active
              </Button>
              {!isSelf && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={() =>
                    void run(
                      () => api.patch(`/api/admin/users/${user.id}`, { role: user.role === "admin" ? "user" : "admin", reason }),
                      "The role could not be changed.",
                    )
                  }
                >
                  {user.role === "admin" ? "Make organiser" : "Make administrator"}
                </Button>
              )}
            </div>
          </div>

          <div className="rounded-lg border border-line bg-ink-900/40 p-3">
            <div className="label-caps">Permission restrictions</div>
            <p className="mt-1 text-xs text-haze">The account can still sign in while selected features are blocked by the server.</p>
            <div className="mt-2 space-y-1.5">
              {ACCOUNT_PERMISSION_DEFINITIONS.map((permission) => (
                <label key={permission.id} className="flex items-start gap-2 text-sm text-mist">
                  <input
                    type="checkbox"
                    className="mt-1"
                    checked={selectedRestrictions.includes(permission.id)}
                    onChange={(e) =>
                      setSelectedRestrictions((current) =>
                        e.target.checked ? [...new Set([...current, permission.id])] : current.filter((id) => id !== permission.id),
                      )
                    }
                  />
                  <span>
                    <span className="font-medium">{permission.label}</span>
                    <span className="block text-xs text-haze">{permission.summary}</span>
                  </span>
                </label>
              ))}
            </div>
            <div className="mt-2 flex flex-wrap gap-2">
              <Button
                size="sm"
                disabled={busy}
                onClick={() =>
                  void run(
                    () => api.patch(`/api/admin/users/${user.id}/restrictions`, { restrictions: selectedRestrictions, reason }),
                    "Permissions could not be saved.",
                  )
                }
              >
                Save restrictions
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={busy || user.restrictions.length === 0}
                onClick={() =>
                  void run(
                    () => api.del(`/api/admin/users/${user.id}/restrictions`),
                    "Permissions could not be restored.",
                  )
                }
              >
                Restore all permissions
              </Button>
            </div>
          </div>

          <div className="rounded-lg border border-line bg-ink-900/40 p-3">
            <div className="label-caps">Complimentary access</div>
            <div className="mt-2 flex flex-wrap items-end gap-2">
              <div className="w-32">
                <Field label="Days">
                  <Input
                    type="number"
                    min={0}
                    max={3650}
                    value={grantDays}
                    onChange={(e) => setGrantDays(e.target.value)}
                    placeholder="blank = no expiry"
                    aria-label="Complimentary access days"
                  />
                </Field>
              </div>
              <div className="min-w-[10rem] flex-1">
                <Field label="Note">
                  <Input
                    value={grantReason}
                    onChange={(e) => setGrantReason(e.target.value)}
                    placeholder="Why access was granted"
                    aria-label="Complimentary access note"
                  />
                </Field>
              </div>
              <Button
                size="sm"
                disabled={busy}
                onClick={() =>
                  void run(
                    () =>
                      api.post(`/api/admin/users/${user.id}/complimentary`, {
                        days: grantDays === "" ? null : Number(grantDays),
                        reason: grantReason || reason,
                      }),
                    "Complimentary access could not be granted.",
                  )
                }
              >
                Grant complimentary access
              </Button>
              <Button
                variant="danger"
                size="sm"
                disabled={busy || detail.data?.subscription?.source !== "complimentary"}
                onClick={() =>
                  void run(() => api.del(`/api/admin/users/${user.id}/complimentary`), "Complimentary access could not be revoked.")
                }
              >
                Revoke complimentary access
              </Button>
            </div>
          </div>

          <div className="rounded-lg border border-line bg-ink-900/40 p-3">
            <div className="label-caps">Invitation history</div>
            {(detail.data?.invitations ?? []).length === 0 ? (
              <p className="mt-1 text-xs text-haze">No invitations for this account.</p>
            ) : (
              <div className="mt-2 space-y-1">
                {(detail.data?.invitations ?? []).map((inv) => (
                  <div key={inv.id} className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="text-mist">{inv.label || inv.email || "Unrestricted invitation"}</span>
                    <Badge tone={statusTone[inv.status] ?? "neutral"}>{inv.status}</Badge>
                    <span className="text-haze">{timeAgo(inv.createdAt)}</span>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="rounded-lg border border-line bg-ink-900/40 p-3">
            <div className="label-caps">Account activity</div>
            {(detail.data?.activity ?? []).length === 0 ? (
              <p className="mt-1 text-xs text-haze">No activity recorded.</p>
            ) : (
              <div className="mt-2 max-h-48 space-y-1 overflow-y-auto">
                {(detail.data?.activity ?? []).slice(0, 30).map((event) => (
                  <div key={event.id} className="text-xs">
                    <span className="mono text-mist">{event.action}</span>{" "}
                    <span className="text-haze">· {timeAgo(event.ts)} · {event.actorEmail || "system"}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}

function DetailRow({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="min-w-0">
      <div className="text-[11px] uppercase tracking-[0.12em] text-haze">{label}</div>
      <div className={`mt-0.5 break-words text-sm text-mist ${mono ? "mono text-xs" : ""}`}>{value}</div>
    </div>
  );
}

function defaultInvitationDate(): string {
  const date = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  return date.toISOString().slice(0, 10);
}

function InvitationsPanel() {
  const list = useApi<{ invitations: InvitationDto[] }>("/api/admin/invitations");
  const [email, setEmail] = useState("");
  const [label, setLabel] = useState("");
  const [note, setNote] = useState("");
  const [complimentaryAccess, setComplimentaryAccess] = useState(true);
  const [days, setDays] = useState("");
  const [expiryDate, setExpiryDate] = useState(defaultInvitationDate());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<{ link: string; invitation: InvitationDto } | null>(null);
  const [copied, setCopied] = useState(false);

  const createInvitation = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    setCreated(null);
    setCopied(false);
    try {
      const expiresAt = expiryDate ? new Date(`${expiryDate}T23:59:59`).getTime() : undefined;
      const res = await api.post<{ link: string; invitation: InvitationDto }>("/api/admin/invitations", {
        email: email.trim() || undefined,
        label: label.trim(),
        note: note.trim(),
        complimentaryAccess,
        complimentaryDays: days === "" ? null : Number(days),
        expiresAt,
      });
      setCreated({ link: res.link, invitation: res.invitation });
      setEmail("");
      setLabel("");
      setNote("");
      setDays("");
      list.refresh();
      toast.success("Invitation created.");
    } catch (err) {
      reportActionError(err, "The invitation could not be created.");
      setError(err instanceof Error ? err.message : "The invitation could not be created.");
    } finally {
      setBusy(false);
    }
  };

  const copyLink = async () => {
    if (!created) return;
    try {
      await navigator.clipboard.writeText(created.link);
      setCopied(true);
      toast.success("Invitation link copied.");
    } catch {
      setError("The link could not be copied automatically. Select and copy it manually.");
    }
  };

  const revoke = async (inv: InvitationDto) => {
    setError(null);
    try {
      await api.post(`/api/admin/invitations/${inv.id}/revoke`, {});
      list.refresh();
      toast.success("Invitation revoked.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "The invitation could not be revoked.");
    }
  };

  return (
    <div className="space-y-4">
      <Card title="Create an invitation">
        <form onSubmit={createInvitation} className="space-y-3">
          <ErrorBanner message={error} />
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Recipient email (optional)" hint="Leave blank for an unrestricted single-use link.">
              <Input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="recipient@example.com"
                autoComplete="off"
              />
            </Field>
            <Field label="Label (optional)">
              <Input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="e.g. Judge training" />
            </Field>
            <Field label="Note (optional)">
              <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Internal note or reason" />
            </Field>
            <Field label="Invitation expires on" hint="After this date the link stops working.">
              <Input type="date" value={expiryDate} onChange={(e) => setExpiryDate(e.target.value)} required />
            </Field>
            <Field label="Complimentary access duration (days)" hint="Leave blank for complimentary access with no expiry.">
              <Input
                type="number"
                min={0}
                max={3650}
                value={days}
                onChange={(e) => setDays(e.target.value)}
                placeholder="No expiry"
              />
            </Field>
            <label className="flex items-center gap-2 self-end text-sm text-mist">
              <input
                type="checkbox"
                checked={complimentaryAccess}
                onChange={(e) => setComplimentaryAccess(e.target.checked)}
              />
              Grant complimentary access on acceptance
            </label>
          </div>
          <Button type="submit" disabled={busy}>
            {busy ? "Creating…" : "Create invitation"}
          </Button>
        </form>

        {created && (
          <div className="mt-4 rounded-lg border border-signal/40 bg-signal/10 p-3">
            <div className="text-sm font-medium text-mist">Single-use invitation link</div>
            <p className="mt-1 text-xs text-haze">
              This link is shown once. Share it only with the recipient. It cannot be recovered later because only its hash is stored.
            </p>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <code className="min-w-0 flex-1 break-all rounded-md border border-line bg-ink-900 px-2 py-1.5 text-xs text-mist">
                {created.link}
              </code>
              <Button type="button" variant="secondary" size="sm" onClick={() => void copyLink()}>
                <Copy className="h-3.5 w-3.5" aria-hidden="true" /> {copied ? "Copied" : "Copy link"}
              </Button>
            </div>
          </div>
        )}
      </Card>

      <Card
        title={`Invitations (${list.data?.invitations.length ?? 0})`}
        actions={
          <Button variant="secondary" size="sm" onClick={() => list.refresh()}>
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" /> Refresh
          </Button>
        }
      >
        {list.error && <ErrorBanner message={list.error} />}
        {list.loading && <Spinner />}
        <div className="space-y-2 md:hidden">
          {(list.data?.invitations ?? []).map((inv) => (
            <div key={inv.id} className="min-w-0 rounded-md border border-line bg-ink-900/50 p-3 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="break-words font-medium text-mist">{inv.email || "Unrestricted invitation"}</span>
                <Badge tone={statusTone[inv.status] ?? "neutral"}>{inv.status}</Badge>
              </div>
              <div className="mt-1 text-xs text-haze">
                {inv.label || "No label"} · {inv.note || "No note"}
              </div>
              <div className="mt-1 text-xs text-haze">
                Access: {inv.complimentaryAccess ? (inv.complimentaryDays > 0 ? `${inv.complimentaryDays} days` : "no expiry") : "none"}
              </div>
              <div className="mt-1 text-xs text-haze">
                Expires {new Date(inv.expiresAt).toLocaleString()} · created {timeAgo(inv.createdAt)}
              </div>
              {inv.status === "pending" && (
                <button className="mt-2 text-xs text-rose-500 hover:underline" onClick={() => void revoke(inv)}>
                  Revoke invitation
                </button>
              )}
            </div>
          ))}
        </div>
        <div className="hidden overflow-x-auto md:block">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-line text-left text-xs text-haze">
                <th className="py-2 pr-3">Recipient</th>
                <th className="py-2 pr-3">Label / note</th>
                <th className="py-2 pr-3">Status</th>
                <th className="py-2 pr-3">Complimentary access</th>
                <th className="py-2 pr-3">Expires</th>
                <th className="py-2 pr-3">Created</th>
                <th className="py-2 pr-3">Actions</th>
              </tr>
            </thead>
            <tbody>
              {(list.data?.invitations ?? []).map((inv) => (
                <tr key={inv.id} className="border-b border-line/50">
                  <td className="py-2 pr-3 text-xs">{inv.email || "Unrestricted"}</td>
                  <td className="py-2 pr-3 text-xs">
                    <div>{inv.label || "—"}</div>
                    {inv.note && <div className="text-haze">{inv.note}</div>}
                  </td>
                  <td className="py-2 pr-3">
                    <Badge tone={statusTone[inv.status] ?? "neutral"}>{inv.status}</Badge>
                  </td>
                  <td className="py-2 pr-3 text-xs">
                    {inv.complimentaryAccess ? (inv.complimentaryDays > 0 ? `${inv.complimentaryDays} days` : "No expiry") : "None"}
                  </td>
                  <td className="py-2 pr-3 text-xs text-haze">{new Date(inv.expiresAt).toLocaleDateString()}</td>
                  <td className="py-2 pr-3 text-xs text-haze">{timeAgo(inv.createdAt)}</td>
                  <td className="py-2 pr-3 text-xs">
                    {inv.status === "pending" ? (
                      <button className="text-rose-500 hover:underline" onClick={() => void revoke(inv)}>
                        Revoke
                      </button>
                    ) : (
                      <span className="text-haze">—</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {list.data && list.data.invitations.length === 0 && <p className="py-4 text-sm text-haze">No invitations yet.</p>}
        </div>
      </Card>
    </div>
  );
}
