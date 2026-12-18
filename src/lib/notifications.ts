import { api } from "./api";

export type BrowserNotificationState = "granted" | "denied" | "default" | "unsupported";

export interface NotificationState {
  supported: boolean;
  permission: BrowserNotificationState;
  secure: boolean;
  pushSupported: boolean;
}

export function notificationPermission(): BrowserNotificationState {
  if (typeof window === "undefined" || typeof Notification === "undefined") return "unsupported";
  return Notification.permission as BrowserNotificationState;
}

export function notificationState(): NotificationState {
  const secure = typeof window !== "undefined" ? window.isSecureContext !== false : false;
  const supported = notificationPermission() !== "unsupported";
  const pushSupported =
    supported &&
    secure &&
    typeof navigator !== "undefined" &&
    "serviceWorker" in navigator &&
    "PushManager" in window;
  return { supported, permission: notificationPermission(), secure, pushSupported };
}

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const output = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i += 1) output[i] = raw.charCodeAt(i);
  return output;
}

async function registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return null;
  try {
    return await navigator.serviceWorker.register("/sw.js", { scope: "/" });
  } catch {
    return null;
  }
}

async function vapidPublicKey(): Promise<string | null> {
  try {
    const res = await api.get<{ publicKey?: string; enabled?: boolean }>("/api/notifications/vapid-key");
    return res.publicKey ?? null;
  } catch {
    return null;
  }
}

/** Send an existing browser subscription to the signed-in account (renewal). */
async function syncExistingSubscription(registration: ServiceWorkerRegistration): Promise<boolean> {
  const existing = await registration.pushManager.getSubscription();
  if (!existing) return false;
  const json = existing.toJSON() as { endpoint?: string; keys?: { p256dh?: string; auth?: string }; expirationTime?: number | null };
  if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) return false;
  await api.post("/api/notifications/subscriptions", {
    endpoint: json.endpoint,
    keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
    expirationTime: json.expirationTime ?? null,
  });
  return true;
}

/**
 * Called only from an explicit Enable notifications click. Never runs on page
 * load, so the browser permission prompt is always the result of user action.
 */
export async function enableBrowserNotifications(): Promise<{ ok: boolean; message: string }> {
  const state = notificationState();
  if (!state.supported) {
    return { ok: false, message: "This browser does not support notifications. In-app notices will keep working." };
  }
  let permission = Notification.permission;
  if (permission === "default") {
    try {
      permission = await Notification.requestPermission();
    } catch {
      permission = "denied";
    }
  }
  if (permission === "denied") {
    return { ok: false, message: "Notifications are blocked in your browser settings. In-app notices still work." };
  }
  if (!state.pushSupported) {
    return {
      ok: permission === "granted",
      message: "Permission is on, but this browser cannot receive background push. You will still see notices inside Lintel.",
    };
  }
  const registration = await registerServiceWorker();
  if (!registration) {
    return { ok: false, message: "The notification service worker could not start. In-app notices still work." };
  }
  const publicKey = await vapidPublicKey();
  if (!publicKey) return { ok: false, message: "Notifications are not configured on this server. In-app notices still work." };
  try {
    let subscription = await registration.pushManager.getSubscription();
    if (!subscription) {
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey),
      });
    }
    const json = subscription.toJSON() as { endpoint?: string; keys?: { p256dh?: string; auth?: string }; expirationTime?: number | null };
    if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) {
      return { ok: false, message: "The browser did not return a usable push subscription." };
    }
    await api.post("/api/notifications/subscriptions", {
      endpoint: json.endpoint,
      keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
      expirationTime: json.expirationTime ?? null,
    });
    return { ok: true, message: "Notifications are on for this browser." };
  } catch {
    return { ok: false, message: "Push permission was granted, but the background subscription could not be saved. In-app notices still work." };
  }
}

export async function disableBrowserNotifications(): Promise<{ ok: boolean; message: string }> {
  try {
    if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
      const registration = await navigator.serviceWorker.getRegistration("/");
      const subscription = await registration?.pushManager.getSubscription();
      if (subscription) {
        const endpoint = subscription.endpoint;
        await subscription.unsubscribe().catch(() => undefined);
        await api.del("/api/notifications/subscriptions", { endpoint }).catch(() => undefined);
        return { ok: true, message: "Notifications are off for this browser." };
      }
    }
  } catch {
    /* best effort */
  }
  return { ok: true, message: "Notifications are off. You can still see notices inside Lintel." };
}

/**
 * On a return visit, renew an existing subscription on the server for the
 * signed-in account and handle revocations. Never asks for permission.
 */
export async function renewPushSubscription(): Promise<void> {
  const state = notificationState();
  if (!state.pushSupported) return;
  try {
    const registration = await navigator.serviceWorker.getRegistration("/");
    if (!registration) return;
    if (state.permission === "granted") {
      await syncExistingSubscription(registration);
    } else if (state.permission === "denied") {
      const existing = await registration.pushManager.getSubscription();
      if (existing) {
        const endpoint = existing.endpoint;
        await existing.unsubscribe().catch(() => undefined);
        await api.del("/api/notifications/subscriptions", { endpoint }).catch(() => undefined);
      }
    }
  } catch {
    /* renewal is best effort */
  }
}
