import { useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { Button, Card, Field, Input, Select } from "../components/ui";
import { toast, reportActionError } from "../components/Toast";
import { PageHelp } from "../components/Help";
import { NotificationPanel } from "../components/NotificationPanel";
import { useTour } from "../lib/tour";

function browserTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

const COMMON_TIMEZONES = [
  "UTC",
  "Europe/London",
  "Europe/Dublin",
  "Europe/Paris",
  "Europe/Berlin",
  "Africa/Lagos",
  "Africa/Nairobi",
  "Africa/Johannesburg",
  "Asia/Dubai",
  "Asia/Karachi",
  "Asia/Kolkata",
  "Asia/Singapore",
  "Asia/Tokyo",
  "Australia/Sydney",
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Los_Angeles",
  "America/Sao_Paulo",
];

export function AccountPage() {
  const { user, setUser, refresh } = useAuth();
  const { dismissedAt, restoreOnboarding, restart, skipAll } = useTour();
  const navigate = useNavigate();
  const [name, setName] = useState(user?.name ?? "");
  const [timezone, setTimezone] = useState(user?.timezone || browserTimezone());

  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [busy, setBusy] = useState(false);

  const saveProfile = async (e: FormEvent) => {
    e.preventDefault();
    try {
      const res = await api.patch<{ user: typeof user }>("/api/account", { name, timezone });
      setUser(res.user);
      toast.success("Profile saved.");
    } catch (err) {
      reportActionError(err, "Your profile could not be saved. Check your connection and try again.");
    }
  };

  const changePassword = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await api.post("/api/account/password", { currentPassword, newPassword });
      toast.success("Password updated. Other sessions were signed out.");
      setCurrentPassword("");
      setNewPassword("");
      await refresh();
    } catch (err) {
      reportActionError(err, "Your password could not be changed. Check your current password and try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">Your account</h1>
        <p className="mt-1 break-words text-sm text-haze">
          {user?.email} · {user?.role === "admin" ? "administrator" : "organiser"}
        </p>
      </div>

      <PageHelp topic="account" />

      <Card title="Profile">
        <form onSubmit={saveProfile} className="space-y-4">
          <Field label="Display name">
            <Input value={name} onChange={(e) => setName(e.target.value)} required maxLength={120} />
          </Field>
          <Field
            label="Your timezone"
            hint="Used for your AI message limit, so it resets at midnight where you are. It does not change your tournament."
          >
            <Select value={timezone} onChange={(e) => setTimezone(e.target.value)}>
              {Array.from(new Set([timezone, browserTimezone(), ...COMMON_TIMEZONES])).map((tz) => (
                <option key={tz} value={tz}>
                  {tz.replace(/_/g, " ")}
                  {tz === browserTimezone() ? " (your device)" : ""}
                </option>
              ))}
            </Select>
          </Field>
          <Button type="submit" variant="secondary">
            Save profile
          </Button>
        </form>
      </Card>

      <Card title="Getting started and tours">
        <p className="text-sm leading-relaxed text-haze">
          Tours and the Home checklist are optional. You can restart a tour here, or hide the getting-started
          experience so Home opens straight to your tournaments.
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button
            variant="secondary"
            onClick={() => {
              restoreOnboarding();
              restart("getting-started");
            }}
          >
            Restart getting started tour
          </Button>
          <Button variant="secondary" onClick={skipAll}>
            Skip all onboarding
          </Button>
          {dismissedAt === null ? (
            <span className="self-center text-xs text-haze">Getting started is shown on Home.</span>
          ) : (
            <Button variant="secondary" onClick={restoreOnboarding}>
              Show getting started on Home
            </Button>
          )}
        </div>
      </Card>

      <Card title="Notifications" id="notifications">
        <NotificationPanel />
      </Card>

      <Card title="Your AI messages">
        <p className="text-sm leading-relaxed text-haze">
          Each account gets five AI assistant messages per day. The count is kept on the server, so it follows you
          between devices, and it resets at midnight in your timezone ({timezone.replace(/_/g, " ")}). Ordinary
          Lintel pages and actions are not limited.
        </p>
      </Card>

      <Card title="Password">
        <form onSubmit={changePassword} className="space-y-4">
          <Field label="Current password">
            <Input type="password" value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} required />
          </Field>
          <Field label="New password" hint="At least 8 characters.">
            <Input type="password" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} required />
          </Field>
          <Button type="submit" variant="secondary" disabled={busy}>
            {busy ? "Updating…" : "Change password"}
          </Button>
        </form>
      </Card>

      <Card title="Sessions">
        <div className="space-y-3">
          <p className="text-sm text-haze">Sign out of every device, including this one.</p>
          <Button
            variant="danger"
            onClick={async () => {
              await api.post("/api/account/logout-everywhere");
              setUser(null);
              navigate("/auth");
            }}
          >
            Sign out everywhere
          </Button>
        </div>
      </Card>
    </div>
  );
}
