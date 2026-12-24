import { useEffect, useRef, useState } from "react";
import { NavLink, Outlet, useLocation, useNavigate } from "react-router-dom";
import {
  Bell,
  Boxes,
  Heart,
  Home,
  LifeBuoy,
  MoreHorizontal,
  Moon,
  PiggyBank,
  Settings,
  Shield,
  Sparkles,
  Sun,
  Wrench,
} from "./icons";
import { useAuth } from "../lib/auth";
import { api } from "../lib/api";
import { LogoHeader } from "./Logo";
import { DiscordInvite } from "./DiscordInvite";
import { NotificationPanel } from "./NotificationPanel";
import { renewPushSubscription } from "../lib/notifications";
import { toast } from "./Toast";
import { notifyAuth } from "../lib/authNotify";

type NavItem = { to: string; label: string; icon: typeof Home; end?: boolean };

const PRIMARY_NAV: NavItem[] = [
  { to: "/dashboard", label: "Dashboard", icon: Home },
  { to: "/hosting", label: "Tournaments", icon: Boxes },
  { to: "/assistant", label: "Assistant", icon: Sparkles },
];

const MORE_NAV_GROUPS: { label: string; items: NavItem[] }[] = [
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

const ADMIN_NAV_GROUP: { label: string; items: NavItem[] } = {
  label: "Admin",
  items: [{ to: "/admin", label: "Admin panel", icon: Shield }],
};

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
    setAccountOpen(false);
    setNotifOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setAccountOpen(false);
        setNotifOpen(false);
        if (accountOpen || notifOpen) accountRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [accountOpen, notifOpen]);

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
    setAccountOpen(false);
    try {
      await api.post("/api/auth/logout");
      setUser(null);
      navigate("/", { replace: true });
      notifyAuth("logout", "success", "Signed out successfully.");
    } catch (err) {
      notifyAuth(
        "logout-error",
        "error",
        err instanceof Error && err.message.trim() !== ""
          ? err.message
          : "Could not sign you out. Check your connection and try again.",
      );
    }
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
            <NavLink to="/dashboard" className="flex shrink-0 items-center gap-2.5 text-mist" aria-label="Lintel home">
              <LogoHeader className="text-[1.35rem]" />
            </NavLink>
          </div>
          <div className="flex shrink-0 items-center gap-1 sm:gap-2">
            <div className="relative" ref={notifRef}>
              <button
                className="relative rounded-md p-2 text-haze hover:bg-ink-850 hover:text-mist"
                onClick={() => {
                  setNotifOpen((v) => !v);
                  setAccountOpen(false);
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
          </div>
        </div>
      </header>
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
            ? "mx-auto w-full max-w-6xl flex-1 px-0 pb-28 pt-0 sm:pb-24"
            : "mx-auto w-full max-w-6xl flex-1 px-3 pb-28 pt-6 sm:px-4 sm:pb-24 sm:pt-8"
        }
      >
        <Outlet />
      </main>
      {!isAssistant && <FloatingNav />}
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

function FloatingNav() {
  const { user } = useAuth();
  const location = useLocation();
  const [moreOpen, setMoreOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const moreGroups = user?.role === "admin" ? [...MORE_NAV_GROUPS, ADMIN_NAV_GROUP] : MORE_NAV_GROUPS;
  const moreActive = moreGroups.some((group) =>
    group.items.some(
      (item) => location.pathname === item.to || (item.to !== "/" && location.pathname.startsWith(`${item.to}/`)),
    ),
  );

  useEffect(() => {
    setMoreOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    if (!moreOpen) return;
    const first = menuRef.current?.querySelector<HTMLAnchorElement>('[role="menuitem"]');
    first?.focus();
  }, [moreOpen]);

  useEffect(() => {
    if (!moreOpen) return;
    const onPointerDown = (event: MouseEvent | TouchEvent) => {
      const target = event.target as Node | null;
      if (containerRef.current && target && !containerRef.current.contains(target)) setMoreOpen(false);
    };
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMoreOpen(false);
        buttonRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("touchstart", onPointerDown);
    document.addEventListener("keydown", onEscape);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("touchstart", onPointerDown);
      document.removeEventListener("keydown", onEscape);
    };
  }, [moreOpen]);

  const moveBarFocus = (direction: 1 | -1, current: HTMLElement) => {
    const controls = Array.from(barRef.current?.querySelectorAll<HTMLElement>("a, button") ?? []);
    if (controls.length === 0) return;
    const index = controls.indexOf(current);
    const next = controls[(index + direction + controls.length) % controls.length];
    next?.focus();
  };

  const onMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLAnchorElement>('[role="menuitem"]') ?? []);
    if (items.length === 0) return;
    const index = items.indexOf(document.activeElement as HTMLAnchorElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      items[(index + 1 + items.length) % items.length]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      items[(index - 1 + items.length) % items.length]?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      items[items.length - 1]?.focus();
    }
  };

  const itemClass = (isActive: boolean) =>
    `lintel-float-nav-item group relative flex shrink-0 flex-col items-center gap-0.5 rounded-2xl px-2.5 py-1.5 text-[10px] font-medium leading-none transition-all duration-200 sm:flex-row sm:gap-1.5 sm:px-3.5 sm:py-2 sm:text-sm ${
      isActive
        ? "lintel-float-nav-active bg-signal/20 text-mist shadow-[inset_0_1px_0_rgba(255,255,255,0.18)]"
        : "text-haze hover:bg-white/5 hover:text-mist"
    }`;

  return (
    <nav
      id="floating-nav"
      className="lintel-float-nav fixed left-1/2 z-40 -translate-x-1/2"
      aria-label="Primary navigation"
    >
      <div ref={containerRef} className="relative flex justify-center">
        <div ref={barRef} className="lintel-glass-nav lintel-float-nav-in flex items-center gap-0.5 p-1.5">
          {PRIMARY_NAV.map((item) => {
            const Icon = item.icon;
            return (
              <NavLink
                key={item.to}
                to={item.to}
                end={item.end}
                className={({ isActive }) => itemClass(isActive)}
                onKeyDown={(event) => {
                  if (event.key === "ArrowRight" || event.key === "ArrowDown") {
                    event.preventDefault();
                    moveBarFocus(1, event.currentTarget);
                  } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
                    event.preventDefault();
                    moveBarFocus(-1, event.currentTarget);
                  }
                }}
              >
                <Icon className="h-4 w-4 shrink-0 transition-transform duration-200 group-active:scale-95" aria-hidden="true" />
                <span className="whitespace-nowrap">{item.label}</span>
              </NavLink>
            );
          })}
          <button
            ref={buttonRef}
            type="button"
            className={itemClass(moreOpen || moreActive)}
            onClick={() => setMoreOpen((value) => !value)}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setMoreOpen(true);
              } else if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
                event.preventDefault();
                moveBarFocus(event.key === "ArrowRight" ? 1 : -1, event.currentTarget);
              }
            }}
            aria-haspopup="menu"
            aria-expanded={moreOpen}
            aria-controls="more-menu"
            aria-label="More"
            aria-current={moreActive ? "page" : undefined}
          >
            <MoreHorizontal className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span className="whitespace-nowrap">More</span>
          </button>
        </div>
        {moreOpen && (
          <div
            ref={menuRef}
            id="more-menu"
            role="menu"
            aria-label="More destinations"
            onKeyDown={onMenuKeyDown}
            className="lintel-glass-menu lintel-more-menu absolute bottom-[calc(100%+0.55rem)] right-0 z-50 w-[min(17rem,calc(100vw-1rem))] max-h-[min(24rem,calc(100dvh-7rem))] overflow-y-auto p-1.5"
          >
            {moreGroups.map((group) => (
              <div key={group.label} role="group" aria-label={group.label} className="py-1 first:pt-0.5 last:pb-0.5">
                <div className="label-caps px-2.5 pb-1 pt-1 text-[10px]">{group.label}</div>
                {group.items.map((item) => {
                  const Icon = item.icon;
                  return (
                    <NavLink
                      key={item.to}
                      to={item.to}
                      end={item.end}
                      role="menuitem"
                      onClick={() => setMoreOpen(false)}
                      className={({ isActive }) =>
                        `flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-sm transition-colors duration-150 ${
                          isActive
                            ? "bg-signal/20 text-mist shadow-[inset_0_1px_0_rgba(255,255,255,0.16)]"
                            : "text-haze hover:bg-white/5 hover:text-mist"
                        }`
                      }
                    >
                      <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                      <span>{item.label}</span>
                    </NavLink>
                  );
                })}
              </div>
            ))}
          </div>
        )}
      </div>
    </nav>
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
