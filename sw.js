// Offline shell: cache app files and the three.js modules; the forecast is cached by the app itself.
const CACHE = 'condens-v7-20261201115158';
const SHELL = [
  './', './index.html', './styles.css', './manifest.webmanifest', './icon.svg', './icon-192.png', './icon-512.png', './apple-touch-icon.png',
  './js/main.js', './js/model.js', './js/physics.js', './js/config.js', './js/weather.js', './js/viewer3d.js',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (url.hostname === 'api.open-meteo.com') return; // always live; app falls back to its own cache
  // network first for app files (so updates arrive), cache fallback when offline
  e.respondWith(
    fetch(e.request, url.origin === location.origin ? { cache: 'no-cache' } : {}).then((res) => {
      if (res.ok && (url.origin === location.origin || url.hostname.endsWith('jsdelivr.net') || url.hostname.endsWith('gstatic.com') || url.hostname.endsWith('googleapis.com'))) {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(e.request, copy));
      }
      return res;
    }).catch(() => caches.match(e.request, { ignoreSearch: true })),
  );
});
