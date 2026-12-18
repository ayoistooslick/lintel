import { useCallback, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Bell, Check, Loader2 } from "lucide-react";
import { api } from "../lib/api";
import { toast } from "./Toast";
import { Button } from "./ui";
import {
  disableBrowserNotifications,
  enableBrowserNotifications,
  notificationPermission,
  notificationState,
  type BrowserNotificationState,
} from "../lib/notifications";

interface Preferences {
  enabled: boolean;
  tournamentUpdates: boolean;
  deploymentFailures: boolean;
  aiReplies: boolean;
  expiryReminders: boolean;
  billingEvents: boolean;
  accountErrors: boolean;
}

interface Delivery {
  id: string;
  eventKey: string;
  category: string;
  title: string;
  body: string;
  url: string;
  status: string;
  seenAt: number | null;
  createdAt: number;
}

interface NotificationPayload {
  preferences: Preferences;
  notifications: Delivery[];
  pushEnabled: boolean;
}

const PREFERENCE_ROWS: { key: keyof Preferences; label: string; hint: string }[] = [
  { key: "tournamentUpdates", label: "Tournaments", hint: "Creation finished or failed." },
  { key: "deploymentFailures", label: "Deployment problems", hint: "Deploy or rebuild failures." },
  { key: "aiReplies", label: "Assistant replies", hint: "When a reply finishes while you are away." },
  { key: "expiryReminders", label: "Free expiry reminders", hint: "12 hours and 1 hour before expiry." },
  { key: "billingEvents", label: "Billing", hint: "Payments, renewals and cancellations." },
  { key: "accountErrors", label: "Other errors", hint: "Backups and important account errors." },
];

function relativeTime(ts: number): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return "just now";
  if (diff < 3_600_000) return `${Math.round(diff / 60_000)} min ago`;
  if (diff < 86_400_000) return `${Math.round(diff / 3_600_000)} h ago`;
  return new Date(ts).toLocaleDateString();
}

export function NotificationPanel({ compact = false }: { compact?: boolean }) {
  const navigate = useNavigate();
  const [data, setData] = useState<NotificationPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [permission, setPermission] = useState<BrowserNotificationState>(() => notificationPermission());
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await api.get<NotificationPayload>("/api/notifications");
      setData(res);
      setError(null);
    } catch {
      setError("Notification settings could not be loaded. In-app notices still work.");
    } finally {
      setLoading(false);
      setPermission(notificationPermission());
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const enable = async () => {
    setBusy(true);
    try {
      const result = await enableBrowserNotifications();
      if (result.ok) toast.success(result.message);
      else toast.warning(result.message);
      await load();
      setPermission(notificationPermission());
      if (result.ok) {
        const res = await api.get<NotificationPayload>("/api/notifications").catch(() => null);
        if (res) setData(res);
      }
    } finally {
      setBusy(false);
    }
  };

  const disable = async () => {
    setBusy(true);
    try {
      const result = await disableBrowserNotifications();
      toast.success(result.message);
      await load();
      setPermission(notificationPermission());
    } finally {
      setBusy(false);
    }
  };

  const patchPreferences = async (patch: Partial<Preferences>) => {
    if (!data) return;
    const previous = data.preferences;
    setData({ ...data, preferences: { ...previous, ...patch } });
    try {
      const res = await api.patch<{ preferences: Preferences }>("/api/notifications/preferences", patch);
      setData((current) => (current ? { ...current, preferences: res.preferences } : current));
    } catch {
      setData((current) => (current ? { ...current, preferences: previous } : current));
      toast.error("That notification preference could not be saved. Try again.");
    }
  };

  const open = async (item: Delivery) => {
    try {
      const target = new URL(item.url, window.location.origin);
      const local = `${target.pathname}${target.search}${target.hash}`;
      if (target.origin === window.location.origin) navigate(local);
      else window.location.assign(target.toString());
    } catch {
      navigate("/");
    }
    void api.post("/api/notifications/seen", { ids: [item.id] }).catch(() => undefined);
  };

  if (loading && !data) {
    return (
      <div className="flex items-center gap-2 p-3 text-sm text-haze">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Loading notifications…
      </div>
    );
  }

  const state = notificationState();
  const prefs = data?.preferences;
  const isGranted = permission === "granted";

  return (
    <div className={compact ? "w-full space-y-3" : "space-y-4"}>
      {error && <p className="text-xs text-amber-500">{error}</p>}

      <div className="rounded-lg border border-line bg-ink-900/60 p-3">
        <div className="flex items-start gap-2.5">
          <Bell className="mt-0.5 h-4 w-4 shrink-0 text-info" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium text-mist">Browser notifications</div>
            <p className="mt-0.5 text-xs leading-relaxed text-haze">
              {!state.supported
                ? "This browser does not support notifications. You will still see notices inside Lintel."
                : permission === "denied"
                  ? "Notifications are blocked in your browser settings. In-app notices still work."
                  : isGranted
                    ? "Tournament, assistant, expiry and billing updates can reach you when Lintel is in the background."
                    : "Get notified when a tournament is ready, something fails, an assistant reply arrives, or a Free tournament is about to expire."}
            </p>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              {isGranted ? (
                <Button size="sm" variant="secondary" onClick={() => void disable()} disabled={busy}>
                  {busy ? "Saving…" : "Turn off browser notifications"}
                </Button>
              ) : (
                <Button
                  size="sm"
                  onClick={() => void enable()}
                  disabled={busy || !state.supported || permission === "denied"}
                >
                  {busy ? "Enabling…" : "Enable notifications"}
                </Button>
              )}
              {isGranted && <span className="inline-flex items-center gap-1 text-xs text-moss-500"><Check className="h-3.5 w-3.5" /> On for this browser</span>}
              {!state.pushSupported && state.supported && permission !== "denied" && (
                <span className="text-[11px] text-haze">Background push is not available here; in-app notices still work.</span>
              )}
            </div>
          </div>
        </div>
      </div>

      {prefs && (
        <fieldset className="space-y-2">
          <legend className="text-xs font-medium text-haze">Tell me about</legend>
          <label className="flex items-center justify-between gap-3 rounded-md px-1 py-1.5 text-sm text-mist">
            <span>
              All notifications
              <span className="block text-xs text-haze">Turn every notification off without changing browser settings.</span>
            </span>
            <input
              type="checkbox"
              checked={prefs.enabled}
              onChange={(e) => void patchPreferences({ enabled: e.target.checked })}
              aria-label="All notifications"
            />
          </label>
          <div className={prefs.enabled ? "space-y-1.5" : "space-y-1.5 opacity-50"}>
            {PREFERENCE_ROWS.map((row) => (
              <label key={row.key} className="flex items-center justify-between gap-3 rounded-md px-1 py-1.5 text-sm text-mist">
                <span>
                  {row.label}
                  <span className="block text-xs text-haze">{row.hint}</span>
                </span>
                <input
                  type="checkbox"
                  checked={Boolean(prefs[row.key])}
                  disabled={!prefs.enabled}
                  onChange={(e) => void patchPreferences({ [row.key]: e.target.checked } as Partial<Preferences>)}
                  aria-label={row.label}
                />
              </label>
            ))}
          </div>
        </fieldset>
      )}

      {data && data.notifications.length > 0 && (
        <div>
          <div className="mb-1.5 text-xs font-medium text-haze">Recent notices</div>
          <ul className="space-y-1">
            {data.notifications.slice(0, compact ? 3 : 5).map((item) => (
              <li key={item.id}>
                <button
                  type="button"
                  onClick={() => void open(item)}
                  className="w-full rounded-md border border-line bg-ink-900/50 px-2.5 py-2 text-left hover:border-line-strong"
                >
                  <span className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-mist">{item.title}</span>
                    <span className="shrink-0 text-[10px] text-faint">{relativeTime(item.createdAt)}</span>
                  </span>
                  <span className="mt-0.5 block break-words text-[11px] leading-snug text-haze">{item.body}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
