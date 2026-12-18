import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { readFileSync } from "node:fs";
import { AuthProvider } from "../../src/lib/auth";
import { AuthPage } from "../../src/pages/Auth";
import { FreeCountdown } from "../../src/components/FreeCountdown";
import { NotificationPanel } from "../../src/components/NotificationPanel";
import {
  disableBrowserNotifications,
  enableBrowserNotifications,
  notificationPermission,
  notificationState,
} from "../../src/lib/notifications";

const realNotification = Object.getOwnPropertyDescriptor(globalThis, "Notification");
const realPushManager = Object.getOwnPropertyDescriptor(window, "PushManager");
const realServiceWorker = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function setNotification(permission: string, requestPermission?: () => Promise<string>) {
  Object.defineProperty(globalThis, "Notification", {
    configurable: true,
    writable: true,
    value: {
      permission,
      requestPermission: requestPermission ?? vi.fn(async () => permission),
    },
  });
}

function installPushMocks(existing: unknown = null) {
  Object.defineProperty(window, "PushManager", { configurable: true, writable: true, value: function PushManager() {} });
  const subscribe = vi.fn(async () => ({
    endpoint: "https://push.test/browser-1",
    toJSON: () => ({
      endpoint: "https://push.test/browser-1",
      keys: { p256dh: "browser-p256dh", auth: "browser-auth" },
      expirationTime: null,
    }),
    unsubscribe: vi.fn(async () => true),
  }));
  const registration = {
    pushManager: {
      getSubscription: vi.fn(async () => existing),
      subscribe,
    },
  };
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    writable: true,
    value: {
      register: vi.fn(async () => registration),
      getRegistration: vi.fn(async () => registration),
    },
  });
  return { registration, subscribe };
}

const originalFetch = globalThis.fetch;

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (realNotification) Object.defineProperty(globalThis, "Notification", realNotification);
  else delete (globalThis as any).Notification;
  if (realPushManager) Object.defineProperty(window, "PushManager", realPushManager);
  else delete (window as any).PushManager;
  if (realServiceWorker) Object.defineProperty(navigator, "serviceWorker", realServiceWorker);
  else delete (navigator as any).serviceWorker;
});

describe("browser notification permission handling", () => {
  it("reports an unsupported browser without throwing", async () => {
    delete (globalThis as any).Notification;
    expect(notificationPermission()).toBe("unsupported");
    expect(notificationState().supported).toBe(false);
    const result = await enableBrowserNotifications();
    expect(result.ok).toBe(false);
    expect(result.message).toContain("does not support notifications");
    expect(result.message).toContain("In-app notices");
  });

  it("does not request permission when it was already denied, and keeps in-app notices working", async () => {
    const requestPermission = vi.fn(async () => "granted");
    setNotification("denied", requestPermission);
    installPushMocks();
    const result = await enableBrowserNotifications();
    expect(result.ok).toBe(false);
    expect(result.message).toContain("blocked");
    expect(result.message).toContain("In-app notices still work");
    expect(requestPermission).not.toHaveBeenCalled();
  });

  it("asks for permission only when Enable is called, then saves the push subscription to the account", async () => {
    const requestPermission = vi.fn(async () => "granted");
    setNotification("default", requestPermission);
    const { subscribe } = installPushMocks();
    const calls: { url: string; method: string; body: any }[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
      calls.push({ url, method, body });
      if (url.endsWith("/api/notifications/vapid-key")) return json({ publicKey: "AQIDBAUGBwg", enabled: true });
      if (url.endsWith("/api/notifications/subscriptions") && method === "POST") return json({ ok: true }, 201);
      return json({});
    }) as typeof fetch;

    // Rendering the panel alone must not prompt the browser.
    expect(requestPermission).not.toHaveBeenCalled();

    const result = await enableBrowserNotifications();
    expect(result.ok).toBe(true);
    expect(requestPermission).toHaveBeenCalledTimes(1);
    expect(subscribe).toHaveBeenCalledTimes(1);
    const options = ((subscribe.mock.calls as any[])[0]?.[0] ?? {}) as { userVisibleOnly: boolean; applicationServerKey: Uint8Array };
    expect(options.userVisibleOnly).toBe(true);
    expect(options.applicationServerKey).toBeInstanceOf(Uint8Array);
    expect(options.applicationServerKey.length).toBe(8);

    const saved = calls.find((c) => c.url.endsWith("/api/notifications/subscriptions") && c.method === "POST")!;
    expect(saved.body).toEqual({
      endpoint: "https://push.test/browser-1",
      keys: { p256dh: "browser-p256dh", auth: "browser-auth" },
      expirationTime: null,
    });
  });

  it("keeps permission granted with in-app fallback when push is not supported", async () => {
    setNotification("default", vi.fn(async () => "granted"));
    const result = await enableBrowserNotifications();
    expect(result.ok).toBe(true);
    expect(result.message).toContain("cannot receive background push");
    expect(result.message).toContain("inside Lintel");
  });

  it("turns browser notifications off by unsubscribing and removing the server record", async () => {
    setNotification("granted");
    installPushMocks();
    const unsubscribe = vi.fn(async () => true);
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      writable: true,
      value: {
        getRegistration: vi.fn(async () => ({
          pushManager: {
            getSubscription: vi.fn(async () => ({
              endpoint: "https://push.test/browser-1",
              unsubscribe,
            })),
          },
        })),
      },
    });
    const calls: { url: string; method: string; body: any }[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
      });
      return json({ ok: true });
    }) as typeof fetch;

    const result = await disableBrowserNotifications();
    expect(result.ok).toBe(true);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    const removal = calls.find((c) => c.method === "DELETE")!;
    expect(removal.url).toContain("/api/notifications/subscriptions");
    expect(removal.body).toEqual({ endpoint: "https://push.test/browser-1" });
  });
});

describe("notification panel", () => {
  it("shows the denied explanation, disables Enable, and saves preference toggles", async () => {
    setNotification("denied");
    const calls: { url: string; method: string; body: any }[] = [];
    let prefs = {
      enabled: true,
      tournamentUpdates: true,
      deploymentFailures: true,
      aiReplies: true,
      expiryReminders: true,
      billingEvents: true,
      accountErrors: true,
    };
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
      calls.push({ url, method, body });
      if (url.includes("/api/notifications/preferences") && method === "PATCH") {
        prefs = { ...prefs, ...body };
        return json({ preferences: prefs });
      }
      if (url.includes("/api/notifications")) {
        return json({ preferences: prefs, notifications: [], pushEnabled: true });
      }
      return json({});
    }) as typeof fetch;

    render(
      <MemoryRouter>
        <NotificationPanel />
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByText("Browser notifications")).toBeInTheDocument());
    expect(screen.getByText(/blocked in your browser settings/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /enable notifications/i })).toBeDisabled();

    const toggle = screen.getByRole("checkbox", { name: "Billing" });
    expect(toggle).toBeChecked();
    fireEvent.click(toggle);
    await waitFor(() => {
      const patch = calls.find((c) => c.method === "PATCH");
      expect(patch?.body).toEqual({ billingEvents: false });
    });
    await waitFor(() => expect(screen.getByRole("checkbox", { name: "Billing" })).not.toBeChecked());

    fireEvent.click(screen.getByRole("checkbox", { name: "All notifications" }));
    await waitFor(() => {
      const patches = calls.filter((c) => c.method === "PATCH");
      expect(patches.at(-1)?.body).toEqual({ enabled: false });
    });
  });
});

describe("Free tournament countdown", () => {
  const realNow = Date.now;

  afterEach(() => {
    Date.now = realNow;
  });

  it("uses the server expiry timestamp for days, hours, minutes, local date and upgrade link", () => {
    const now = new Date("2026-12-16T12:00:00.000Z").getTime();
    Date.now = () => now;
    const expiresAt = now + ((1 * 24 + 2) * 60 + 5) * 60_000 + 30_000;
    render(
      <MemoryRouter>
        <FreeCountdown instanceId="ins_free" expiresAt={expiresAt} />
      </MemoryRouter>,
    );
    const timer = screen.getByRole("timer");
    expect(timer).toHaveAttribute("aria-label", "1 days, 2 hours and 5 minutes remaining");
    expect(timer.textContent).toContain("1");
    expect(timer.textContent).toContain("2");
    expect(timer.textContent).toContain("5");
    expect(screen.getByText(/Expires on/)).toBeInTheDocument();
    const time = screen.getByText((_, el) => el?.tagName === "TIME")!;
    expect(time.getAttribute("dateTime")).toBe(new Date(expiresAt).toISOString());
    expect(screen.getByRole("link", { name: /upgrade/i })).toHaveAttribute("href", "/billing?instance=ins_free");
  });

  it("keeps the same server deadline after a remount (refresh never resets it)", () => {
    const now = new Date("2026-12-16T12:00:00.000Z").getTime();
    Date.now = () => now;
    const expiresAt = now + 3 * 60 * 60 * 1000;
    const first = render(
      <MemoryRouter>
        <FreeCountdown instanceId="ins_free" expiresAt={expiresAt} />
      </MemoryRouter>,
    );
    expect(screen.getByRole("timer")).toHaveAttribute("aria-label", "0 days, 3 hours and 0 minutes remaining");
    first.unmount();
    Date.now = () => now + 30 * 60 * 1000;
    render(
      <MemoryRouter>
        <FreeCountdown instanceId="ins_free" expiresAt={expiresAt} />
      </MemoryRouter>,
    );
    expect(screen.getByRole("timer")).toHaveAttribute("aria-label", "0 days, 2 hours and 30 minutes remaining");
  });

  it("announces expiry clearly when the server timestamp has passed", () => {
    const now = new Date("2026-12-16T12:00:00.000Z").getTime();
    Date.now = () => now;
    render(
      <MemoryRouter>
        <FreeCountdown instanceId="ins_free" expiresAt={now - 1000} />
      </MemoryRouter>,
    );
    expect(screen.getByText("Free tournament expired")).toBeInTheDocument();
    expect(screen.getByRole("timer")).toHaveAttribute("aria-label", "Expired");
    expect(screen.getByRole("link", { name: /upgrade/i })).toHaveAttribute("href", "/billing?instance=ins_free");
  });
});

describe("sign-in Discord updates bar", () => {
  it("sits outside the form, opens in a new tab, and has desktop and mobile placements", async () => {
    setNotification("denied");
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/auth/me")) return json({ error: { code: "unauthorized" } }, 401);
      return json({});
    }) as typeof fetch;

    const { container } = render(
      <MemoryRouter initialEntries={["/auth"]}>
        <AuthProvider>
          <AuthPage />
        </AuthProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByRole("heading", { name: "Sign in" })).toBeInTheDocument());
    const links = screen.getAllByRole("link", { name: /Follow Discord for updates/i });
    expect(links.length).toBe(2);
    const form = container.querySelector("form")!;
    for (const link of links) {
      expect(link).toHaveAttribute("href", "https://discord.gg/wCGzg6dBP");
      expect(link).toHaveAttribute("target", "_blank");
      expect(link.getAttribute("rel")).toContain("noopener");
      expect(link.getAttribute("rel")).toContain("noreferrer");
      expect(link.textContent).toContain("Follow Discord for updates");
      expect(form.contains(link)).toBe(false);
    }
    const desktop = links.find((link) => link.className.includes("fixed"))!;
    expect(desktop.className).toContain("hidden");
    expect(desktop.className).toContain("lg:inline-flex");
    const mobile = links.find((link) => link !== desktop)!;
    expect(mobile.className).toContain("mb-4");
    expect(mobile.className).toContain("lg:hidden");
  });
});

describe("visual design safeguards", () => {
  const css = readFileSync("src/index.css", "utf8");

  it("reduced motion turns off animations and transitions globally", () => {
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
    const block = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
    expect(block).toContain("animation-duration: 0.01ms !important");
    expect(block).toContain("transition-duration: 0.01ms !important");
  });

  it("floating navigation uses the restrained glass treatment and keeps icon colour classes", () => {
    expect(css).toContain(".lintel-glass-menu");
    expect(css).toContain("backdrop-filter");
    expect(css).toContain(".icon-ai");
    expect(css).toContain(".icon-success");
    expect(css).toContain(".icon-bell");
    expect(css).toContain(".icon-sync");
  });
});
