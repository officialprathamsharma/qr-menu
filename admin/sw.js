/* NomNom dashboard service worker: shows push alerts for new orders and table requests, even when the
   dashboard is closed (Chrome, Android, and iPhone/iPad when the dashboard is added to the Home Screen).
   It caches nothing, so the dashboard always loads fresh. */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { title: e.data?.text() || 'NomNom' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'NomNom', {
    body: d.body || '',
    tag: d.tag || undefined, // the same order or request replaces, never stacks
    renotify: Boolean(d.tag),
    requireInteraction: true,
    icon: 'icon-192.png',
    badge: 'icon-192.png',
    data: { url: d.url || '/admin/' },
  }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || '/admin/', self.location.origin).href;
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const open = all.find((c) => c.url.startsWith(`${self.location.origin}/admin/`));
    if (open) { await open.focus(); return; }
    await self.clients.openWindow(url);
  })());
});
