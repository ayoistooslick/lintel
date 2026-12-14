import { useEffect, useRef, useState } from "react";
import { NavLink, Outlet, useLocation, useNavigate } from "react-router-dom";
import {
  Boxes,
  Hammer,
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
  X,
} from "lucide-react";
import { useAuth } from "../lib/auth";
import { api } from "../lib/api";
import { LogoHorizontal } from "./Logo";
import { DiscordInvite } from "./DiscordInvite";

const NAV = [
  { to: "/", label: "Home", icon: Home, end: true },
  { to: "/assistant", label: "Assistant", icon: Sparkles },
  { to: "/hosting", label: "Tournaments", icon: Boxes },
  { to: "/setup", label: "Setup", icon: Hammer },
  { to: "/maintenance", label: "Health & backups", icon: LifeBuoy },
  { to: "/help", label: "Help", icon: LifeBuoy },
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

export function AppShell() {
  const { user, setUser } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [navOpen, setNavOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const accountRef = useRef<HTMLDivElement | null>(null);
  const { dark, toggle: toggleTheme } = useTheme();

  // A route change closes both menus, so navigating never leaves a panel open
  // over the page that was just opened.
  useEffect(() => {
    setNavOpen(false);
    setAccountOpen(false);
  }, [location.pathname]);

  // Escape closes whichever menu is open.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setNavOpen(false);
        setAccountOpen(false);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  // The two menus have independent state; this only closes the account menu
  // when the person clicks elsewhere.
  useEffect(() => {
    if (!accountOpen) return;
    const onPointerDown = (event: MouseEvent | TouchEvent) => {
      const target = event.target as Node | null;
      if (accountRef.current && target && !accountRef.current.contains(target)) setAccountOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("touchstart", onPointerDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("touchstart", onPointerDown);
    };
  }, [accountOpen]);

  const logout = async () => {
    await api.post("/api/auth/logout");
    setUser(null);
    navigate("/auth");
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
            <nav className="hidden items-center gap-1 lg:flex">
              {NAV.map((item) => (
                <NavLink
                  key={item.to}
                  to={item.to}
                  end={item.end}
                  className={({ isActive }) =>
                    `flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm transition-colors ${
                      isActive ? "bg-signal/15 text-mist" : "text-haze hover:bg-ink-850 hover:text-mist"
                    }`
                  }
                >
                  <item.icon className="h-3.5 w-3.5" />
                  {item.label}
                </NavLink>
              ))}
            </nav>
          </div>
          <div className="flex shrink-0 items-center gap-1 sm:gap-2">
            <div className="relative" ref={accountRef}>
              <button
                className="flex min-w-0 items-center gap-2 rounded-md border border-line-strong bg-ink-850 px-2 py-1.5 text-sm text-mist hover:bg-ink-800"
                onClick={() => {
                  setAccountOpen((v) => !v);
                  setNavOpen(false);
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
                  className="absolute right-0 z-50 mt-2 w-[min(16rem,calc(100vw-1.5rem))] rounded-lg border border-line bg-ink-850 p-1 shadow-2xl"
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
              }}
              aria-label={navOpen ? "Close navigation" : "Open navigation"}
              aria-expanded={navOpen}
              aria-controls="mobile-nav"
            >
              {navOpen ? <X className="h-4 w-4" /> : <Menu className="h-4 w-4" />}
            </button>
          </div>
        </div>
        {navOpen && (
          <nav
            id="mobile-nav"
            className="max-h-[calc(100dvh-3.5rem)] overflow-y-auto border-t border-line px-3 py-2 lg:hidden"
          >
            {NAV.map((item) => (
              <NavLink
                key={item.to}
                to={item.to}
                end={item.end}
                onClick={() => setNavOpen(false)}
                className={({ isActive }) =>
                  `flex items-center gap-2 rounded-md px-3 py-2.5 text-sm ${isActive ? "bg-ink-800 text-mist" : "text-haze"}`
                }
              >
                <item.icon className="h-4 w-4 shrink-0" />
                {item.label}
              </NavLink>
            ))}
          </nav>
        )}
      </header>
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
          <div className="flex flex-wrap items-center gap-2">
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
