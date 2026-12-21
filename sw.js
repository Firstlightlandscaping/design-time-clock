// Shows the clock's reminders when the clock page is not open. Chrome wakes this small script when
// a reminder arrives for this computer; it shows it, and a click on it brings the clock forward
// (or opens it). It reads nothing, stores nothing and fetches nothing.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (ev) => ev.waitUntil(self.clients.claim()));

self.addEventListener("push", (ev) => {
  let m = {};
  try { m = ev.data ? ev.data.json() : {}; } catch (e) { /* not one of ours */ }
  ev.waitUntil(self.registration.showNotification(m.title || "Design clock", {
    body: m.body || "Click here to open the clock.",
    tag: m.tag || "design-clock",
    requireInteraction: true,          // stays on screen until it is clicked
    renotify: true,
  }));
});

self.addEventListener("notificationclick", (ev) => {
  ev.notification.close();
  ev.waitUntil((async () => {
    const open = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const c of open) {
      if (c.url.startsWith(self.registration.scope)) return c.focus();
    }
    return self.clients.openWindow(self.registration.scope);
  })());
});
