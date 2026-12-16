/* Lintel Web Push service worker: background notifications and click routing. */
self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = { title: "Lintel", body: event.data ? event.data.text() : "You have an update." };
  }
  const title = payload.title || "Lintel";
  const options = {
    body: payload.body || "Open Lintel for details.",
    icon: "/favicon.svg",
    badge: "/favicon.svg",
    tag: payload.tag || undefined,
    data: {
      url: payload.url || "/",
      category: payload.category || "",
    },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const raw = (event.notification.data && event.notification.data.url) || "/";
  let target;
  try {
    target = new URL(raw, self.location.origin).toString();
  } catch {
    target = self.location.origin + "/";
  }
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of windows) {
        try {
          const clientUrl = new URL(client.url);
          if (clientUrl.origin === self.location.origin) {
            if ("navigate" in client && typeof client.navigate === "function") {
              try {
                await client.navigate(target);
                await client.focus();
                return;
              } catch {
                /* fall through to postMessage + focus */
              }
            }
            client.postMessage({ type: "lintel-notification-click", url: target });
            await client.focus();
            return;
          }
        } catch {
          /* try the next client */
        }
      }
      await self.clients.openWindow(target);
    })(),
  );
});
