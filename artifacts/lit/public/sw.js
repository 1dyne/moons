// Installable app shell. Pages and code are cached so the planner opens without a connection;
// reads fall back to the last copy, and writes made offline wait in the page's queue (src/offline.ts).
const CACHE = 'lit2-v3';
self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(c => c.addAll(['/', '/manifest.webmanifest', '/icon.svg', '/icon-192.png', '/badge-96.png'])).then(() => self.skipWaiting()));
});
self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
const networkFirst = async (request, fallbackKey) => {
  const cache = await caches.open(CACHE);
  try {
    const res = await fetch(request);
    if (res.ok) cache.put(fallbackKey ?? request, res.clone());
    return res;
  } catch {
    return (await cache.match(fallbackKey ?? request)) ?? Response.error();
  }
};
self.addEventListener('fetch', event => {
  const req = event.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  if (req.mode === 'navigate') { event.respondWith(networkFirst(req, '/')); return; }
  if (url.pathname.startsWith('/assets/')) {
    // Hashed file names never change: cache first.
    event.respondWith(caches.open(CACHE).then(async c => (await c.match(req)) ?? fetch(req).then(res => { if (res.ok) c.put(req, res.clone()); return res; })));
    return;
  }
  if (url.pathname === '/api/life/v1/items' || url.pathname === '/api/life/v2/screen') event.respondWith(networkFirst(req));
});

// Reminders: the server sends {title, body, tag, url}; a tap opens (or focuses) lit. url /?rule=<id>: lit then shows
// what that rule asks of the screen (a form to fill, a page).
self.addEventListener('push', event => {
  let d = {}; try { d = event.data ? event.data.json() : {}; } catch { d = {title: 'lit', body: event.data ? event.data.text() : ''}; }
  event.waitUntil(self.registration.showNotification(d.title || 'lit', {body: d.body || '', tag: d.tag || 'lit', renotify: true, icon: '/icon-192.png', badge: '/badge-96.png', data: {url: d.url || '/'}}));
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil(self.clients.matchAll({type: 'window', includeUncontrolled: true}).then(list => {
    const rule = new URL(url, self.location.origin).searchParams.get('rule');
    for (const c of list) if (new URL(c.url).origin === self.location.origin && 'focus' in c) { if (rule) c.postMessage({rule}); return c.focus(); }
    return self.clients.openWindow(url);
  }));
});
