import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Navigate, useLocation } from "react-router-dom";
import { api } from "./api";
import { notifyAuth } from "./authNotify";
import type { UserDto } from "../shared/types";

interface AuthState {
  user: UserDto | null;
  loading: boolean;
  refresh: () => Promise<void>;
  setUser: (u: UserDto | null) => void;
}

const AuthContext = createContext<AuthState>({ user: null, loading: true, refresh: async () => {}, setUser: () => {} });

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<UserDto | null>(null);
  const [loading, setLoading] = useState(true);
  const userRef = useRef<UserDto | null>(null);
  userRef.current = user;

  const refresh = useCallback(async () => {
    try {
      const res = await api.get<{ user: UserDto }>("/api/auth/me");
      setUser(res.user);
    } catch {
      setUser(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // A signed-in session that expires while a protected request is in flight
  // returns to sign-in with one clear notification. Signed-out visitors who
  // merely load a protected URL do not get an "expired" message.
  useEffect(() => {
    const onExpired = () => {
      if (!userRef.current) return;
      userRef.current = null;
      setUser(null);
      notifyAuth("session-expired", "error", "Your session expired. Sign in again to continue.");
    };
    window.addEventListener("lintel:session-expired", onExpired);
    return () => window.removeEventListener("lintel:session-expired", onExpired);
  }, []);

  const value = useMemo(() => ({ user, loading, refresh, setUser }), [user, loading, refresh]);
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  return useContext(AuthContext);
}

export function RequireAuth({ children }: { children: ReactNode }) {
  const { user, loading } = useAuth();
  const location = useLocation();
  if (loading) {
    return (
      <div className="grid min-h-screen place-items-center text-sm text-haze">Loading…</div>
    );
  }
  if (!user) {
    const returnTo = encodeURIComponent(location.pathname + location.search);
    return <Navigate to={`/auth?returnTo=${returnTo}`} replace />;
  }
  // Unverified accounts stay in the verification-pending flow and never reach
  // normal authenticated pages. The server enforces the same rule on every API.
  if (user.emailVerified === false) {
    const returnTo = encodeURIComponent(location.pathname + location.search);
    return <Navigate to={`/verify-email-pending?returnTo=${returnTo}`} replace />;
  }
  return <>{children}</>;
}
