import { useEffect, useRef, useState } from "react";
import { NavLink, Outlet, useLocation, useNavigate } from "react-router-dom";
import {
  Bell,
  Boxes,
  Heart,
  Home,
  LifeBuoy,
  Menu,
  Moon,
  PiggyBank,
  Settings,
  Shield,
  Sparkles,
  Sun,
  Wrench,
  X,
} from "lucide-react";
import { useAuth } from "../lib/auth";
import { api } from "../lib/api";
import { LogoHorizontal } from "./Logo";
import { DiscordInvite } from "./DiscordInvite";
import { NotificationPanel } from "./NotificationPanel";
import { renewPushSubscription } from "../lib/notifications";
import { toast } from "./Toast";

const NAV_GROUPS: { label: string; items: { to: string; label: string; icon: typeof Home; end?: boolean }[] }[] = [
  {
    label: "Workspace",
    items: [
      { to: "/", label: "Home", icon: Home, end: true },
      { to: "/hosting", label: "Tournaments", icon: Boxes },
      { to: "/assistant", label: "Assistant", icon: Sparkles },
    ],
  },
  {
    label: "Run and prepare",
    items: [
      { to: "/setup", label: "Setup", icon: Wrench },
      { to: "/maintenance", label: "Health & backups", icon: LifeBuoy },
    ],
  },
  {
    label: "Support",
    items: [{ to: "/help", label: "Help", icon: LifeBuoy }],
  },
];

function useTheme() {
  const [dark, setDark] = useState(() =>
    typeof document !== "undefined" ? document.documentElement.classList.contains("dark") : true,
  );
  const toggle = () => {
    const next = !dark;
    document.documentElement.classList.toggle("dark", next);
    try {
      localStorage.setItem("lintel-theme", next ? "dark" : "light");
    } catch {
      /* storage may be unavailable */
    }
    setDark(next);
  };
  return { dark, toggle };
}

interface Delivery {
  id: string;
  title: string;
  body: string;
  url: string;
  status: string;
  seenAt: number | null;
  createdAt: number;
}

function localPath(url: string): string | null {
  try {
    const target = new URL(url, window.location.origin);
    return target.origin === window.location.origin ? `${target.pathname}${target.search}${target.hash}` : null;
  } catch {
    return null;
  }
}

export function AppShell() {
  const { user, setUser } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [navOpen, setNavOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const [notifOpen, setNotifOpen] = useState(false);
  const [unread, setUnread] = useState(0);
  const [verifyBusy, setVerifyBusy] = useState(false);
  const accountRef = useRef<HTMLDivElement | null>(null);
  const notifRef = useRef<HTMLDivElement | null>(null);
  const startedAt = useRef(Date.now());
  const seenRef = useRef<Set<string>>(new Set());
  const { dark, toggle: toggleTheme } = useTheme();

  useEffect(() => {
    setNavOpen(false);
    setAccountOpen(false);
    setNotifOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setNavOpen(false);
        setAccountOpen(false);
        setNotifOpen(false);
        accountRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    if (!accountOpen && !notifOpen) return;
    const onPointerDown = (event: MouseEvent | TouchEvent) => {
      const target = event.target as Node | null;
      if (accountOpen && accountRef.current && target && !accountRef.current.contains(target)) setAccountOpen(false);
      if (notifOpen && notifRef.current && target && !notifRef.current.contains(target)) setNotifOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("touchstart", onPointerDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("touchstart", onPointerDown);
    };
  }, [accountOpen, notifOpen]);

  // Renew an existing push subscription for this account on return visits. This
  // never asks for permission; only the explicit Enable button does that.
  useEffect(() => {
    if (!user) return;
    void renewPushSubscription();
  }, [user?.id]);

  // In-app fallback: when browser notifications are denied, unsupported or no
  // push subscription exists, the delivery remains "in_app" and appears as a
  // normal toast while the page is open. Push-delivered events are not toasted
  // again, so nothing is delivered twice across channels.
  useEffect(() => {
    if (!user) return;
    let stopped = false;
    try {
      const stored = JSON.parse(localStorage.getItem(`lintel-seen-notices:${user.id}`) || "[]") as string[];
      seenRef.current = new Set(stored);
    } catch {
      seenRef.current = new Set();
    }
    const open = (item: Delivery) => {
      const path = localPath(item.url);
      if (path) navigate(path);
      else window.location.assign(item.url);
      void api.post("/api/notifications/seen", { ids: [item.id] }).catch(() => undefined);
    };
    const poll = async () => {
      try {
        const res = await api.get<{ notifications: Delivery[] }>("/api/notifications");
        if (stopped) return;
        const fresh = (res.notifications ?? []).filter(
          (item) =>
            item.status === "in_app" &&
            item.createdAt >= startedAt.current &&
            !seenRef.current.has(item.id),
        );
        for (const item of fresh.reverse()) {
          seenRef.current.add(item.id);
          toast.info({
            title: item.title,
            description: item.body,
            action: { label: "Open", onClick: () => open(item) },
          });
        }
        if (fresh.length > 0) {
          try {
            localStorage.setItem(`lintel-seen-notices:${user.id}`, JSON.stringify([...seenRef.current].slice(-200)));
          } catch {
            /* storage unavailable */
          }
        }
        const unseen = (res.notifications ?? []).filter((item) => !item.seenAt).length;
        setUnread(unseen);
      } catch {
        /* a polling failure is quiet; it must not interrupt the page */
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), 15_000);
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type !== "lintel-notification-click" || !event.data.url) return;
      const path = localPath(String(event.data.url));
      if (path) navigate(path);
      else window.location.assign(String(event.data.url));
    };
    navigator.serviceWorker?.addEventListener?.("message", onMessage);
    return () => {
      stopped = true;
      clearInterval(timer);
      navigator.serviceWorker?.removeEventListener?.("message", onMessage);
    };
  }, [user?.id, navigate]);

  const logout = async () => {
    await api.post("/api/auth/logout");
    setUser(null);
    navigate("/auth");
  };

  const resendVerification = async () => {
    if (!user) return;
    setVerifyBusy(true);
    try {
      await api.post("/api/auth/resend-verification", { email: user.email });
      toast.success({ description: "If your account still needs verification, a new link is on its way." });
    } catch (err) {
      toast.error({
        description: err instanceof Error ? err.message : "The verification email could not be sent. Try again later.",
      });
    } finally {
      setVerifyBusy(false);
    }
  };

  const isAssistant = location.pathname === "/assistant";

  return (
    <div className="flex min-h-screen flex-col">
      <header className="sticky top-0 z-40 border-b border-line bg-ink-950/85 backdrop-blur">
        <div className="beam" />
        <div className="mx-auto flex h-14 w-full max-w-6xl items-center justify-between gap-2 px-3 sm:gap-4 sm:px-4">
          <div className="flex min-w-0 items-center gap-6">
            <NavLink to="/" className="flex shrink-0 items-center gap-2.5 text-mist" aria-label="Lintel home">
              <LogoHorizontal className="h-5 w-auto max-w-[120px]" />
            </NavLink>
            <nav className="hidden items-center gap-1 lg:flex" aria-label="Primary navigation">
              {NAV_GROUPS.map((group) => (
                <div key={group.label} className="flex items-center gap-1 border-l border-line pl-1 first:border-l-0 first:pl-0">
                  {group.items.map((item) => (
                    <NavLink
                      key={item.to}
                      to={item.to}
                      end={item.end}
                      className={({ isActive }) =>
                        `flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm transition-colors ${
                          isActive ? "bg-signal/15 font-medium text-mist" : "text-haze hover:bg-ink-850 hover:text-mist"
                        }`
                      }
                    >
                      <item.icon className="h-3.5 w-3.5" aria-hidden="true" />
                      {item.label}
                    </NavLink>
                  ))}
                </div>
              ))}
            </nav>
          </div>
          <div className="flex shrink-0 items-center gap-1 sm:gap-2">
            <div className="relative" ref={notifRef}>
              <button
                className="relative rounded-md p-2 text-haze hover:bg-ink-850 hover:text-mist"
                onClick={() => {
                  setNotifOpen((v) => !v);
                  setAccountOpen(false);
                  setNavOpen(false);
                }}
                aria-label="Notifications"
                aria-expanded={notifOpen}
                aria-haspopup="dialog"
              >
                <Bell className={`h-4 w-4 ${unread > 0 ? "icon-bell" : ""}`} aria-hidden="true" />
                {unread > 0 && (
                  <span className="absolute right-1 top-1 h-2 w-2 rounded-full bg-signal" aria-hidden="true" />
                )}
              </button>
              {notifOpen && (
                <div
                  className="lintel-glass-menu absolute right-0 z-50 mt-2 max-h-[min(34rem,calc(100dvh-4.5rem))] w-[min(22rem,calc(100vw-1.5rem))] overflow-y-auto p-3"
                  role="dialog"
                  aria-label="Notification settings"
                >
                  <NotificationPanel compact />
                </div>
              )}
            </div>
            <div className="relative" ref={accountRef}>
              <button
                className="flex min-w-0 items-center gap-2 rounded-md border border-line-strong bg-ink-850 px-2 py-1.5 text-sm text-mist hover:bg-ink-800"
                onClick={() => {
                  setAccountOpen((v) => !v);
                  setNavOpen(false);
                  setNotifOpen(false);
                }}
                aria-label="Account menu"
                aria-expanded={accountOpen}
                aria-haspopup="menu"
              >
                <span className="grid h-5 w-5 shrink-0 place-items-center rounded-full bg-signal/20 text-[10px] font-semibold text-accent">
                  {(user?.name ?? user?.email ?? "?").slice(0, 1).toUpperCase()}
                </span>
                <span className="hidden max-w-[140px] truncate text-sm sm:block">{user?.name ?? user?.email}</span>
              </button>
              {accountOpen && (
                <div
                  className="lintel-glass-menu absolute right-0 z-50 mt-2 w-[min(16rem,calc(100vw-1.5rem))] p-1"
                  role="menu"
                >
                  <div className="min-w-0 px-3 py-2 text-xs text-haze">
                    <div className="truncate text-mist">{user?.email}</div>
                    <div className="mt-0.5">{user?.role === "admin" ? "Administrator" : "Organiser"} account</div>
                  </div>
                  <MenuLink to="/account" icon={Settings} onClick={() => setAccountOpen(false)}>
                    Your account
                  </MenuLink>
                  <MenuLink to="/billing" icon={PiggyBank} onClick={() => setAccountOpen(false)}>
                    Billing
                  </MenuLink>
                  <MenuLink to="/support" icon={Heart} onClick={() => setAccountOpen(false)}>
                    Support the developer
                  </MenuLink>
                  {user?.role === "admin" && (
                    <MenuLink to="/admin" icon={Shield} onClick={() => setAccountOpen(false)}>
                      Admin panel
                    </MenuLink>
                  )}
                  <button
                    className="mt-1 w-full rounded-md px-3 py-2 text-left text-sm text-rose-500 hover:bg-ink-800"
                    onClick={() => void logout()}
                  >
                    Sign out
                  </button>
                </div>
              )}
            </div>
            <button
              className="rounded-md p-2 text-haze hover:bg-ink-850 hover:text-mist"
              onClick={() => toggleTheme()}
              aria-label={dark ? "Switch to light theme" : "Switch to dark theme"}
              title={dark ? "Switch to light theme" : "Switch to dark theme"}
            >
              {dark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>
            <button
              className="rounded-md p-2 text-haze hover:bg-ink-850 hover:text-mist lg:hidden"
              onClick={() => {
                setNavOpen((v) => !v);
                setAccountOpen(false);
                setNotifOpen(false);
              }}
              aria-label={navOpen ? "Close navigation" : "Open navigation"}
              aria-expanded={navOpen}
              aria-controls="mobile-nav"
            >
              {navOpen ? <X className="h-4 w-4" /> : <Menu className="h-4 w-4" />}
            </button>
          </div>
        </div>
      </header>
      {navOpen && (
        <div className="fixed inset-0 z-30 bg-overlay/30 lg:hidden" onClick={() => setNavOpen(false)} aria-hidden="true" />
      )}
      {navOpen && (
        <nav
          id="mobile-nav"
          className="lintel-glass-menu lintel-menu-in fixed right-3 top-16 z-50 max-h-[calc(100dvh-5rem)] w-[min(19rem,calc(100vw-1.5rem))] overflow-y-auto p-2 lg:hidden"
          aria-label="Navigation menu"
        >
          {NAV_GROUPS.map((group) => (
            <div key={group.label} className="py-1 first:pt-0 last:pb-0">
              <div className="px-3 pb-1 pt-1.5 text-[10px] font-semibold uppercase tracking-[0.14em] text-haze">
                {group.label}
              </div>
              {group.items.map((item) => (
                <NavLink
                  key={item.to}
                  to={item.to}
                  end={item.end}
                  onClick={() => setNavOpen(false)}
                  className={({ isActive }) =>
                    `flex items-center gap-2.5 rounded-xl px-3 py-2.5 text-sm transition-colors ${
                      isActive ? "bg-signal/15 font-medium text-mist" : "text-haze hover:bg-ink-800/70 hover:text-mist"
                    }`
                  }
                >
                  <item.icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                  {item.label}
                </NavLink>
              ))}
            </div>
          ))}
        </nav>
      )}
      {user?.emailVerified === false && (
        <div className="border-b border-amber-400/30 bg-amber-400/10 px-3 py-2 text-xs text-amber-200 sm:px-4">
          <div className="mx-auto flex w-full max-w-6xl flex-wrap items-center justify-between gap-2">
            <span>
              Verify your email address. We sent a link to <strong className="font-semibold">{user.email}</strong>.
              Check your inbox, or resend it if it did not arrive.
            </span>
            <button
              type="button"
              disabled={verifyBusy}
              onClick={() => void resendVerification()}
              className="rounded-md border border-amber-400/50 px-2.5 py-1 font-medium text-amber-100 hover:bg-amber-400/15 disabled:opacity-50"
            >
              {verifyBusy ? "Sending…" : "Resend verification email"}
            </button>
          </div>
        </div>
      )}
      <main
        className={
          isAssistant
            ? "mx-auto w-full max-w-6xl flex-1 px-0 py-0"
            : "mx-auto w-full max-w-6xl flex-1 px-3 py-6 sm:px-4 sm:py-8"
        }
      >
        <Outlet />
      </main>
      {!isAssistant && (
        <footer className="mx-auto flex w-full max-w-6xl flex-wrap items-center justify-between gap-2 px-3 pb-8 pt-4 text-xs text-faint sm:px-4">
          <p>Real Tabbycat tournaments, hosted for you.</p>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <NavLink to="/privacy" className="hover:text-mist">Privacy</NavLink>
            <NavLink to="/terms" className="hover:text-mist">Terms</NavLink>
            <NavLink to="/billing-policy" className="hover:text-mist">Billing and refunds</NavLink>
            <DiscordInvite compact />
            <NavLink
              to="/support"
              className="inline-flex items-center gap-1.5 rounded-md border border-line-strong px-2.5 py-1 font-medium text-haze hover:border-signal hover:text-mist"
            >
              <Heart className="h-3 w-3" aria-hidden="true" />
              support the developer
            </NavLink>
          </div>
        </footer>
      )}
    </div>
  );
}

function MenuLink({
  to,
  icon: Icon,
  children,
  onClick,
}: {
  to: string;
  icon: typeof Settings;
  children: React.ReactNode;
  onClick: () => void;
}) {
  return (
    <NavLink
      to={to}
      onClick={onClick}
      role="menuitem"
      className="flex items-center gap-2 rounded-md px-3 py-2 text-sm text-mist hover:bg-ink-800"
    >
      <Icon className="h-3.5 w-3.5" />
      {children}
    </NavLink>
  );
}
