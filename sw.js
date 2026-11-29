const CACHE_NAME = 'vault-clmtb9-v38';
const SHARE_INBOX = 'vault-share-inbox';
const SHARE_PATH = '/vault/share-target';

self.addEventListener('install', (e) => {
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME && k !== SHARE_INBOX).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

// Web Share Target : les fichiers partagés depuis une autre app sont mis en attente (non chiffrés,
// le temps du déverrouillage) puis importés et supprimés par l'app dès que le coffre est ouvert.
async function handleShareTarget(request) {
  try {
    const form = await request.formData();
    const files = form.getAll('files').filter((f) => f && typeof f !== 'string');
    const cache = await caches.open(SHARE_INBOX);
    const batch = Date.now();
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      await cache.put(
        new Request(`/vault/share-inbox/${batch}-${i}`),
        new Response(f, {
          headers: {
            'Content-Type': f.type || 'application/octet-stream',
            'X-Vault-Name': encodeURIComponent(f.name || `partage-${batch}-${i}`)
          }
        })
      );
    }
    return Response.redirect(`/vault/index.html?share=${files.length}`, 303);
  } catch (_) {
    return Response.redirect('/vault/index.html?share=error', 303);
  }
}

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method === 'POST' && url.pathname === SHARE_PATH) {
    e.respondWith(handleShareTarget(e.request));
    return;
  }
  if (e.request.method !== 'GET' || !e.request.url.startsWith('https://clmtb9.github.io')) return;
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        const clone = res.clone();
        caches.open(CACHE_NAME).then((cache) => cache.put(e.request, clone));
        return res;
      })
      .catch(() => caches.match(e.request))
  );
});

// Fermeture garantie des notifications d'une note 60 s après leur apparition (le minuteur vit dans le SW, pas dans la page)
function closeVaultNotifications(entryId, tag) {
  return self.registration.getNotifications().then((list) => {
    list
      .filter((n) => String(n.tag || '').startsWith('vault-quick-') && (tag ? n.tag === tag : n.data && n.data.entryId === entryId))
      .forEach((n) => n.close());
  });
}

self.addEventListener('message', (event) => {
  const msg = event.data;
  if (!msg || msg.type !== 'VAULT_NOTIF_AUTOCLOSE') return;
  event.waitUntil(
    new Promise((resolve) => setTimeout(resolve, msg.delayMs || 60000))
      .then(() => closeVaultNotifications(msg.entryId))
  );
});

// Gestion des clics sur la notification de copie rapide (style Dashlane)
self.addEventListener('notificationclick', (event) => {
  const notif = event.notification;
  const data = notif.data || {};
  const action = event.action || (data.fieldIndex != null ? `copy_${data.fieldIndex}` : '');
  const tag = notif.tag;
  notif.close();

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      // Seconde passe : certains Android laissent la notification affichée après un premier close()
      setTimeout(() => closeVaultNotifications(data.entryId, tag), 400);
      for (const client of clientList) {
        client.postMessage({
          type: 'VAULT_NOTIF_ACTION',
          entryId: data.entryId,
          action
        });
        if ('focus' in client) {
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow('/vault/');
      }
    }).then(() => closeVaultNotifications(data.entryId, tag))
  );
});