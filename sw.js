const CACHE_NAME = 'vault-clmtb9-v1';
const ASSETS = [
  '/vault/',
  '/vault/index.html',
  '/vault/app.js',
  '/vault/manifest.json'
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS)));
});

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET' || e.request.url.includes('scw.cloud')) return;
  e.respondWith(caches.match(e.request).then((res) => res || fetch(e.request)));
});
