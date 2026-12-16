// CaissePro service worker (scope /): makes CaissePro an installable app (Android Chrome installs it as a real
// app, WebAPK). It caches nothing of the app: pages, scripts and data always come from the network, so prices,
// stock, sign-in and each new version are always current. Without a connection a page shows a small offline
// screen instead of the browser's error. The Scanner (/scanner) has its own worker (scanner-sw.js).
const CACHE = 'caissepro-app-v1';
const OFFLINE = ['/offline.html', '/app-icon-192.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(OFFLINE)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('caissepro-app-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.mode !== 'navigate') return;
  event.respondWith(fetch(event.request).catch(() => caches.match('/offline.html')));
});
