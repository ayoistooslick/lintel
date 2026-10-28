import { useState } from "react";
import { NavLink, Outlet, useNavigate } from "react-router-dom";
import { Boxes, Hammer, Home, LifeBuoy, Menu, Moon, PiggyBank, Settings, Shield, Sparkles, Sun, X } from "lucide-react";
import { useAuth } from "../lib/auth";
import { api } from "../lib/api";
import { LogoHorizontal } from "./Logo";

const NAV = [
  { to: "/", label: "Home", icon: Home, end: true },
  { to: "/assistant", label: "Assistant", icon: Sparkles },
  { to: "/hosting", label: "Hosting", icon: Boxes },
  { to: "/setup", label: "Setup", icon: Hammer },
  { to: "/maintenance", label: "Maintenance", icon: LifeBuoy },
  { to: "/deposit", label: "Deposit", icon: PiggyBank },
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
  const [menuOpen, setMenuOpen] = useState(false);
  const { dark, toggle: toggleTheme } = useTheme();

  const logout = async () => {
    await api.post("/api/auth/logout");
    setUser(null);
    navigate("/auth");
  };

  return (
    <div className="min-h-screen">
      <header className="sticky top-0 z-40 border-b border-line bg-ink-950/85 backdrop-blur">
        <div className="beam" />
        <div className="mx-auto flex h-14 max-w-6xl items-center justify-between gap-4 px-4">
          <div className="flex items-center gap-6">
            <NavLink to="/" className="flex items-center gap-2.5 text-mist" aria-label="Lintel home">
              <LogoHorizontal className="h-5 w-auto" />
            </NavLink>
            <nav className="hidden items-center gap-1 md:flex">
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
          <div className="flex items-center gap-2">
            <div className="relative">
              <button
                className="flex items-center gap-2 rounded-md border border-line-strong bg-ink-850 px-2.5 py-1.5 text-sm text-mist hover:bg-ink-800"
                onClick={() => setMenuOpen((v) => !v)}
                aria-label="Account menu"
              >
                <span className="grid h-5 w-5 place-items-center rounded-full bg-signal/20 text-[10px] font-semibold text-accent">
                  {(user?.name ?? user?.email ?? "?").slice(0, 1).toUpperCase()}
                </span>
                <span className="hidden max-w-[160px] truncate text-sm sm:block">{user?.name ?? user?.email}</span>
              </button>
              {menuOpen && (
                <div className="absolute right-0 mt-2 w-52 rounded-lg border border-line bg-ink-850 p-1 shadow-2xl">
                  <div className="px-3 py-2 text-xs text-haze">
                    <div className="truncate text-mist">{user?.email}</div>
                    <div className="mt-0.5 capitalize">{user?.role} account</div>
                  </div>
                  <MenuLink to="/account" icon={Settings} onClick={() => setMenuOpen(false)}>
                    Your account
                  </MenuLink>
                  {user?.role === "admin" && (
                    <MenuLink to="/admin" icon={Shield} onClick={() => setMenuOpen(false)}>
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
              className="rounded-md p-2 text-haze hover:bg-ink-850 hover:text-mist md:hidden"
              onClick={() => setMenuOpen((v) => !v)}
              aria-label="Toggle navigation"
            >
              {menuOpen ? <X className="h-4 w-4" /> : <Menu className="h-4 w-4" />}
            </button>
          </div>
        </div>
        {menuOpen && (
          <nav className="border-t border-line px-4 py-2 md:hidden">
            {NAV.map((item) => (
              <NavLink
                key={item.to}
                to={item.to}
                end={item.end}
                onClick={() => setMenuOpen(false)}
                className={({ isActive }) =>
                  `flex items-center gap-2 rounded-md px-3 py-2 text-sm ${isActive ? "bg-ink-800 text-mist" : "text-haze"}`
                }
              >
                <item.icon className="h-4 w-4" />
                {item.label}
              </NavLink>
            ))}
          </nav>
        )}
      </header>
      <main className="mx-auto max-w-6xl px-4 py-8">
        <Outlet />
      </main>
      <footer className="mx-auto max-w-6xl px-4 pb-10 pt-4 text-xs text-faint">
        Lintel - managed Tabbycat hosting, setup and maintenance made simple.
      </footer>
    </div>
  );
}

function MenuLink({ to, icon: Icon, children, onClick }: { to: string; icon: typeof Settings; children: React.ReactNode; onClick: () => void }) {
  return (
    <NavLink
      to={to}
      onClick={onClick}
      className="flex items-center gap-2 rounded-md px-3 py-2 text-sm text-mist hover:bg-ink-800"
    >
      <Icon className="h-3.5 w-3.5" />
      {children}
    </NavLink>
  );
}
