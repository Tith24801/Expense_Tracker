// Ledger Admin: offline shell + notifications. Bump VERSION when admin files change.
const VERSION = "ledger-admin-v5";
const ASSETS = [
  "./", "./index.html", "./manifest.webmanifest",
  "./icons/admin-192.png", "./icons/admin-512.png", "./icons/admin-maskable-512.png", "./icons/admin-apple-touch-icon.png",
  "../vendor/supabase.js", "../config.js", "../push.js", "../fonts/plus-jakarta-sans.woff2"
];
self.addEventListener("install", (e) => { e.waitUntil(caches.open(VERSION).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting())); });
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith("ledger-admin-") && k !== VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", (event) => {
  const req = event.request, u = new URL(req.url);
  if (req.method !== "GET" || u.origin !== self.location.origin) return;
  if (req.mode === "navigate") {
    event.respondWith(fetch(req).then((res) => { const c = res.clone(); caches.open(VERSION).then((x) => x.put("./index.html", c)); return res; })
      .catch(() => caches.match("./index.html")));
    return;
  }
  // always try the network first for shared config so key changes arrive
  event.respondWith(fetch(req).then((res) => { const c = res.clone(); caches.open(VERSION).then((x) => x.put(req, c)); return res; })
    .catch(() => caches.match(req)));
});
self.addEventListener("push", (event) => {
  let d = {};
  try { d = event.data ? event.data.json() : {}; } catch (e) { d = { body: event.data ? event.data.text() : "" }; }
  event.waitUntil(Promise.all([
    self.registration.showNotification(d.title || "Ledger Admin", {
      body: d.body || "", tag: d.tag || undefined, icon: "icons/admin-192.png", badge: "icons/admin-192.png",
      data: { url: d.url || self.registration.scope }
    }),
    self.navigator && self.navigator.setAppBadge ? self.navigator.setAppBadge().catch(() => {}) : Promise.resolve()
  ]));
});
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
    for (const c of list) if (c.url.startsWith(self.registration.scope) && "focus" in c) return c.focus();
    return self.clients.openWindow(self.registration.scope);
  }));
});
