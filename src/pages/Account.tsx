import { useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { api, ApiError } from "../lib/api";
import { useAuth } from "../lib/auth";
import { Button, Card, ErrorBanner, Field, Input, SuccessBanner } from "../components/ui";

export function AccountPage() {
  const { user, setUser, refresh } = useAuth();
  const navigate = useNavigate();
  const [name, setName] = useState(user?.name ?? "");
  const [savedProfile, setSavedProfile] = useState(false);
  const [profileError, setProfileError] = useState<string | null>(null);

  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [pwMessage, setPwMessage] = useState<string | null>(null);
  const [pwError, setPwError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const saveProfile = async (e: FormEvent) => {
    e.preventDefault();
    setProfileError(null);
    setSavedProfile(false);
    try {
      const res = await api.patch<{ user: typeof user }>("/api/account", { name });
      setUser(res.user);
      setSavedProfile(true);
    } catch (err) {
      setProfileError(err instanceof ApiError ? err.message : "Could not save");
    }
  };

  const changePassword = async (e: FormEvent) => {
    e.preventDefault();
    setPwError(null);
    setPwMessage(null);
    setBusy(true);
    try {
      await api.post("/api/account/password", { currentPassword, newPassword });
      setPwMessage("Password updated. Other sessions were signed out.");
      setCurrentPassword("");
      setNewPassword("");
      await refresh();
    } catch (err) {
      setPwError(err instanceof ApiError ? err.message : "Password change failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">Account settings</h1>
        <p className="mt-1 text-sm text-haze">
          {user?.email} · {user?.role === "admin" ? "administrator" : "organizer"}
        </p>
      </div>

      <Card title="Profile">
        <form onSubmit={saveProfile} className="space-y-4">
          <ErrorBanner message={profileError} />
          <SuccessBanner message={savedProfile ? "Profile saved." : null} />
          <Field label="Display name">
            <Input value={name} onChange={(e) => setName(e.target.value)} required />
          </Field>
          <Button type="submit" variant="secondary">
            Save profile
          </Button>
        </form>
      </Card>

      <Card title="Password">
        <form onSubmit={changePassword} className="space-y-4">
          <ErrorBanner message={pwError} />
          <SuccessBanner message={pwMessage} />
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
