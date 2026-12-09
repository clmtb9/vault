const CACHE_NAME = 'vault-clmtb9-v55';
const SHARE_INBOX = 'vault-share-inbox';
const EXPIRY_CACHE = 'vault-expiry-meta';
const EXPIRY_URL = '/vault/expiry-schedule.json';
const SHARE_PATH = '/vault/share-target';

self.addEventListener('install', (e) => {
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => ![CACHE_NAME, SHARE_INBOX, EXPIRY_CACHE].includes(k)).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

// Rappels d'expiration en arrière-plan : le planning ne contient que des ids et des dates (le coffre reste chiffré),
// la notification est donc volontairement générique.
function expiryDaysUntil(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((new Date(y, m - 1, d) - today) / 86400000);
}

function expiryStage(days, stages) {
  if (days <= 0) return 0;
  const reached = stages.filter((s) => days <= s);
  return reached.length ? Math.min(...reached) : null;
}

async function checkExpiriesInBackground() {
  const cache = await caches.open(EXPIRY_CACHE);
  const res = await cache.match(EXPIRY_URL);
  if (!res) return;
  const schedule = await res.json();
  // Paliers actifs écrits par l'application (réglages partagés) ; absent = 30, 7 et 1 jour
  const stages = Array.isArray(schedule.stages) ? schedule.stages : [30, 7, 1];
  const due = [];
  for (const item of schedule.items || []) {
    const stage = expiryStage(expiryDaysUntil(item.due), stages);
    if (stage !== null && stage < item.stage) {
      item.stage = stage;
      due.push(item);
    }
  }
  if (due.length === 0) return;
  try {
    await self.registration.showNotification('⏰ Documents à renouveler', {
      body: `${due.length} document${due.length > 1 ? 's' : ''} du coffre arrive${due.length > 1 ? 'nt' : ''} à échéance. Ouvrez le coffre pour le${due.length > 1 ? 's' : ''} consulter.`,
      tag: 'vault-expiry-summary',
      icon: 'icon-192.png'
    });
  } catch (_) {
    return;
  }
  await cache.put(EXPIRY_URL, new Response(JSON.stringify(schedule), { headers: { 'Content-Type': 'application/json' } }));
}

self.addEventListener('periodicsync', (e) => {
  if (e.tag === 'vault-expiry-check') e.waitUntil(checkExpiriesInBackground());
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
            'X-Vault-Name': encodeURIComponent(f.name || `partage-${batch}-${i}`),
            'X-Vault-LastModified': String(f.lastModified || Date.now())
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
  if (url.pathname.startsWith('/vault/vendor/')) {
    e.respondWith(
      caches.open(CACHE_NAME).then((cache) =>
        cache.match(e.request).then((cached) => cached || fetch(e.request).then((res) => {
          if (res.ok) cache.put(e.request, res.clone());
          return res;
        }))
      )
    );
    return;
  }
  // 'no-cache' : revalidation systématique (ETag) pour ne jamais servir une ancienne version issue du cache HTTP de GitHub Pages (max-age=600)
  e.respondWith(
    fetch(e.request, { cache: 'no-cache' })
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

const autoCloseDeadlines = new Map();
const otpDeliveries = new Map();

function closeOtpNotifications() {
  return self.registration.getNotifications().then((list) => {
    list.filter((n) => n.data && n.data.type === 'VAULT_OTP').forEach((n) => n.close());
  });
}

self.addEventListener('message', (event) => {
  const msg = event.data;
  if (msg?.type === 'VAULT_OTP_ACK') {
    const delivery = otpDeliveries.get(msg.id);
    if (delivery && delivery.clientId === event.source?.id) {
      delivery.resolve();
      // Le code est affiché dans l'application : on ne le laisse pas dans les données d'une notification
      const closing = closeOtpNotifications();
      event.waitUntil?.(closing);
    }
    return;
  }
  if (!msg || msg.type !== 'VAULT_NOTIF_AUTOCLOSE') return;
  const delay = msg.delayMs || 60000;
  const deadline = Date.now() + delay;
  autoCloseDeadlines.set(msg.entryId, deadline);
  event.waitUntil(
    new Promise((resolve) => setTimeout(resolve, delay)).then(() => {
      // Un envoi plus récent a repoussé l'échéance : c'est son propre minuteur qui fermera les notifications
      if (autoCloseDeadlines.get(msg.entryId) !== deadline) return;
      autoCloseDeadlines.delete(msg.entryId);
      return closeVaultNotifications(msg.entryId);
    })
  );
});

self.addEventListener('push', (event) => {
  event.waitUntil((async () => {
    let otp;
    try {
      otp = event.data?.json();
    } catch (err) {
      console.error('Notification Push invalide', err);
    }
    if (otp && otp.type === 'VAULT_TEST') {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      windows.forEach((c) => c.postMessage({ type: 'VAULT_PUSH_TEST_OK', sentAt: Number(otp.sentAt) || 0 }));
      await self.registration.showNotification('Test des notifications', {
        body: 'Les notifications Vault fonctionnent.',
        tag: 'vault-push-test',
        icon: '/vault/icon-192.png'
      });
      return;
    }
    if (!otp || otp.type !== 'VAULT_OTP' || !/^\d{4,12}$/.test(otp.code) ||
        typeof otp.institution !== 'string' || typeof otp.recipientAccount !== 'string' ||
        !Number.isFinite(otp.timestamp)) {
      await self.registration.showNotification('Notification Vault', { body: 'Notification reçue mais illisible.', icon: '/vault/icon-192.png' });
      return;
    }
    // Toute poussée affiche d'abord une notification (exigence de Chrome pour userVisibleOnly : une poussée silencieuse
    // peut être remplacée par un message générique puis faire révoquer l'abonnement). Elle est fermée dès que le code
    // est affiché dans l'application (accusé de réception).
    await self.registration.showNotification('Code de sécurité reçu', {
      body: `${otp.institution.slice(0, 100)} · ${otp.recipientAccount.slice(0, 254)}`,
      icon: '/vault/icon-192.png',
      data: otp
    });
    const appClients = (await self.clients.matchAll({ type: 'window', includeUncontrolled: true }))
      .filter((c) => new URL(c.url).pathname.startsWith('/vault/'));
    if (appClients.length) {
      // Application ouverte : le code est transmis directement (historique en mémoire)
      const visible = appClients.find((c) => c.visibilityState === 'visible');
      appClients.filter((c) => c !== visible).forEach((c) => c.postMessage({ type: 'VAULT_OTP_RECEIVED', otp }));
      if (visible) await deliverOtp(visible, otp, { notifyOnFailure: false });
    }
  })());
});

async function deliverOtp(client, otp, { notifyOnFailure = true } = {}) {
  const id = crypto.randomUUID();
  let interval;
  let timeout;
  const delivered = new Promise((resolve) => {
    otpDeliveries.set(id, { clientId: client.id, resolve: () => resolve(true) });
    const send = () => client.postMessage({ type: 'VAULT_OTP_OPEN', id, otp });
    send();
    interval = setInterval(send, 250);
    timeout = setTimeout(() => resolve(false), 15000);
  });
  const success = await delivered;
  clearInterval(interval);
  clearTimeout(timeout);
  otpDeliveries.delete(id);
  if (!success && notifyOnFailure) {
    await self.registration.showNotification('Code de sécurité reçu', {
      body: 'Impossible d’ouvrir le code. Touchez pour réessayer.',
      icon: '/vault/icon-192.png',
      data: otp
    });
  }
}

// Gestion des clics sur la notification de copie rapide (style Dashlane)
self.addEventListener('notificationclick', (event) => {
  const notif = event.notification;
  const data = notif.data || {};
  const action = event.action || (data.fieldIndex != null ? `copy_${data.fieldIndex}` : '');
  const tag = notif.tag;
  notif.close();

  if (data.type === 'VAULT_OTP') {
    event.waitUntil((async () => {
      try {
        const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        let client = clients.find(c => new URL(c.url).pathname.startsWith('/vault/'));
        if (client) await client.focus();
        else client = await self.clients.openWindow('/vault/');
        if (!client) throw new Error('Impossible d’ouvrir Vault');
        await deliverOtp(client, data);
      } catch (err) {
        console.error('Ouverture de la notification OTP impossible', err);
        await self.registration.showNotification('Code de sécurité reçu', {
          body: 'Impossible d’ouvrir le code. Touchez pour réessayer.',
          icon: '/vault/icon-192.png',
          data
        });
      }
    })());
    return;
  }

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