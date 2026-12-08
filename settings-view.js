// Écran de réglages : construit le DOM à partir d'un contexte fourni par app.js (aucune donnée sensible n'est écrite via innerHTML).
import { AUTO_LOCK_CHOICES } from './auto-lock.js';
import { CLIPBOARD_CLEAR_CHOICES, REMASK_CHOICES, OTP_HISTORY_CHOICES } from './settings.js';
import { formatBytes, storageBreakdown, ocrSummary } from './stats.js';

const DEVICE_BADGE = '📱 Cet appareil';
const SHARED_BADGE = '☁ Partagé';

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? '' : value);
  }
  node.append(...children.filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}

const badge = (shared) => el('span', { class: `badge ${shared ? 'badge-shared' : 'badge-device'}`, text: shared ? SHARED_BADGE : DEVICE_BADGE });

function row(id, label, shared, control, note) {
  return el('div', { class: 'settings-row' },
    el('label', { for: id }, label, badge(shared)),
    control,
    note ? el('p', { class: 'settings-note', text: note }) : null);
}

function selectRow({ id, label, shared = false, options, value, onChange, note }) {
  const select = el('select', { id });
  options.forEach(({ value: v, label: l }) => select.add(new Option(l, String(v))));
  select.value = String(value);
  select.addEventListener('change', () => onChange(select.value));
  return row(id, label, shared, select, note);
}

function checkRow({ id, label, shared = false, checked, onChange, note }) {
  const input = el('input', { id, type: 'checkbox', style: 'width:auto; margin:0;' });
  input.checked = checked;
  input.addEventListener('change', () => onChange(input.checked));
  return el('div', { class: 'settings-row' },
    el('label', { for: id, class: 'lock-check' }, input, label, badge(shared)),
    note ? el('p', { class: 'settings-note', text: note }) : null);
}

const button = (id, text, onClick, cls = '') => el('button', { id, type: 'button', class: cls, text, onclick: onClick });
const stat = (label, value) => el('div', { class: 'settings-stat' }, el('span', { text: label }), el('strong', { text: value }));
const section = (title, ...children) => el('section', { class: 'settings-section', 'aria-label': title }, el('h3', { text: title }), ...children);

function formatDateTime(ts) {
  return ts ? new Date(ts).toLocaleString('fr-FR') : 'jamais';
}

export async function renderSettings(body, ctx) {
  const focusId = document.activeElement?.id;
  const scrollTop = body.parentElement?.scrollTop ?? 0;
  const info = await ctx.getInfo();
  const device = ctx.device;
  const shared = ctx.getShared();
  const files = ctx.getFiles();
  const rerender = () => renderSettings(body, ctx);
  const setDevice = async (key, value) => { await ctx.setDevice(key, value); rerender(); };
  const act = (fn) => async () => { await fn(); rerender(); };

  // --- Sécurité ---
  const security = section('Sécurité',
    selectRow({
      id: 'auto-lock-select', label: 'Verrouillage automatique',
      options: AUTO_LOCK_CHOICES.map((c) => ({ value: c.ms, label: c.label })), value: device.autoLockMs,
      onChange: (v) => setDevice('autoLockMs', v),
      note: 'Meilleur effort : une application web ne peut pas empêcher la capture d’écran de la liste des applications récentes.'
    }),
    checkRow({
      id: 'blur-on-focus-loss', label: 'Flouter le contenu quand la fenêtre perd le focus (PC)', checked: device.blurOnFocusLoss,
      onChange: (v) => setDevice('blurOnFocusLoss', v)
    }),
    selectRow({
      id: 'remask-select', label: 'Re-masquage automatique des champs',
      options: REMASK_CHOICES.map((c) => ({ value: c.ms, label: c.label })), value: device.remaskMs,
      onChange: (v) => setDevice('remaskMs', v)
    }),
    selectRow({
      id: 'clipboard-select', label: 'Effacement du presse-papiers',
      options: CLIPBOARD_CLEAR_CHOICES.map((c) => ({ value: c.ms, label: c.label })), value: device.clipboardClearMs,
      onChange: (v) => setDevice('clipboardClearMs', v),
      note: 'Pour un code 2FA, l’effacement se fait au plus tard à l’expiration du code.'
    }),
    el('div', { class: 'settings-row' },
      el('span', { class: 'settings-label' }, 'Connexion', badge(false)),
      el('p', { class: 'settings-note', text: ctx.hasLocalPin() ? 'Code PIN / mot de passe local (PC)' : 'Biométrie (WebAuthn)' }),
      el('div', { class: 'settings-actions' },
        ctx.hasLocalPin() ? button('btn-change-pin', 'Changer le code PIN', act(ctx.actions.changePin)) : null,
        button('btn-open-devices', 'Appareils autorisés…', () => ctx.actions.openDevices()),
        button('btn-join-link', 'Ajouter un appareil (QR code)…', act(ctx.actions.openJoinLink)),
        button('btn-master-key-backup', 'Sauvegarde de la clé maître…', act(ctx.actions.showMasterKey)))),
    el('p', { class: 'settings-note', id: 'settings-security-status', role: 'status', 'aria-live': 'polite', text: ctx.state.securityMessage || '' }));

  // --- Notifications ---
  const reminder = (days) => checkRow({
    id: `reminder-d${days}`, label: `Rappel ${days} jour${days > 1 ? 's' : ''} avant l’échéance`, shared: true, checked: shared.reminders[`d${days}`],
    onChange: async (v) => { await ctx.setShared({ reminders: { ...shared.reminders, [`d${days}`]: v } }); rerender(); }
  });
  const pushStatus = !info.push.supported ? 'Non pris en charge sur cet appareil'
    : info.push.permission === 'denied' ? 'Notifications bloquées dans les paramètres du navigateur'
    : info.push.permission !== 'granted' ? 'Autorisation non accordée'
    : info.push.subscribed ? 'Actif' : 'Autorisées, appareil non abonné';
  const lastTest = info.lastPushTest
    ? `${formatDateTime(info.lastPushTest.at)} — ${info.lastPushTest.result}`
    : 'Aucun test effectué';
  const notifications = section('Notifications',
    reminder(30), reminder(7), reminder(1),
    el('p', { class: 'settings-note', text: 'Le jour de l’échéance et après expiration, le rappel est toujours envoyé.' }),
    el('div', { class: 'settings-row' },
      el('span', { class: 'settings-label' }, 'Notifications 2FA', badge(false)),
      stat('Statut', pushStatus),
      stat('Abonnement Push', info.push.subscribed ? 'Abonné' : 'Non abonné'),
      stat('Dernier test', lastTest),
      el('div', { class: 'settings-actions' },
        button('btn-push-activate', 'Activer / réabonner', act(ctx.actions.activatePush)),
        button('btn-push-test', 'Tester', act(ctx.actions.testPush)))),
    selectRow({
      id: 'otp-history-select', label: 'Historique des codes 2FA',
      options: OTP_HISTORY_CHOICES.map((c) => ({ value: c.minutes, label: c.label })), value: device.otpHistoryMinutes,
      onChange: (v) => setDevice('otpHistoryMinutes', v),
      note: 'En mémoire uniquement ; seuls les codes reçus application ouverte sont conservés.'
    }),
    checkRow({
      id: 'otp-close-after-copy', label: 'Fermer la fenêtre du code après la copie', checked: device.closeOtpAfterCopy,
      onChange: (v) => setDevice('closeOtpAfterCopy', v)
    }));

  // --- Indexation / OCR ---
  const ocr = ocrSummary(files, ctx.isOcrEligible);
  const ocrSection = section('Indexation et OCR',
    stat('Documents indexés', `${ocr.indexed} / ${ocr.eligible}`),
    stat('Jamais indexés', String(ocr.never.length)),
    ocr.partial.length
      ? el('div', { class: 'settings-row' },
        el('span', { class: 'settings-label', text: `Indexation partielle (${ocr.partial.length})` }),
        ...ocr.partial.slice(0, 8).map((p) => stat(p.name, `${p.done}/${p.total} pages`)))
      : null,
    info.ocrStatus ? el('p', { class: 'settings-note', role: 'status', 'aria-live': 'polite', text: info.ocrStatus }) : null,
    el('div', { class: 'settings-actions' },
      button('btn-ocr-continue', 'Continuer', act(ctx.actions.ocrContinue)),
      button('btn-ocr-rebuild', 'Reconstruire', act(ctx.actions.ocrRebuild))),
    checkRow({
      id: 'ocr-wifi-only', label: 'Indexer uniquement en Wi-Fi', checked: device.ocrWifiOnly, onChange: (v) => setDevice('ocrWifiOnly', v),
      note: 'Si le type de connexion est indisponible sur cet appareil, l’indexation reste autorisée.'
    }),
    checkRow({
      id: 'ocr-on-upload', label: 'Indexer automatiquement les nouveaux documents', shared: true, checked: shared.ocrOnUpload,
      onChange: async (v) => { await ctx.setShared({ ocrOnUpload: v }); rerender(); }
    }));

  // --- Stockage ---
  const stats = storageBreakdown(files, ctx.typeOf);
  const maxType = Math.max(1, ...stats.byType.map((t) => t.bytes));
  const quota = info.storage;
  const storageSection = section('Stockage',
    stat('Espace utilisé (index)', formatBytes(stats.total)),
    el('div', { class: 'settings-row' },
      el('span', { class: 'settings-label', text: 'Répartition par type' }),
      ...stats.byType.filter((t) => t.bytes > 0).map((t) => {
        const meta = ctx.typeMeta(t.typeId);
        return el('div', {},
          stat(`${meta.icon} ${meta.label} (${t.count})`, formatBytes(t.bytes)),
          el('div', { class: 'settings-bar', 'aria-hidden': 'true' }, el('span', { style: `width:${Math.round((t.bytes / maxType) * 100)}%` })));
      })),
    el('div', { class: 'settings-row' },
      el('span', { class: 'settings-label', text: 'Plus gros fichiers' }),
      ...(stats.biggest.length ? stats.biggest.map((b) => stat(b.name, formatBytes(b.size))) : [el('p', { class: 'settings-note', text: 'Aucun fichier.' })])),
    quota ? stat('Stockage du navigateur', `${formatBytes(quota.usage)} / ${formatBytes(quota.quota)}`) : null,
    stat('Envois interrompus', String(info.uploads.interrupted)),
    info.uploads.interrupted ? button('btn-show-interrupted', 'Voir les envois interrompus', () => ctx.actions.showInterrupted()) : null,
    stat('Liens entre éléments', String(ctx.getLinkStats().total)),
    stat('Liens orphelins', String(ctx.getLinkStats().orphans)),
    ctx.getLinkStats().orphans ? button('btn-clean-links', 'Retirer les liens orphelins', act(ctx.actions.cleanOrphanLinks)) : null);

  // --- Synchronisation ---
  const syncSection = section('Synchronisation',
    stat('Dernière synchronisation', formatDateTime(info.sync.lastSyncAt)),
    stat('Éléments en attente', String(info.uploads.active + info.uploads.interrupted)),
    stat('Erreurs', info.sync.lastError ? info.sync.lastError : (info.uploads.failed ? `${info.uploads.failed} envoi(s) en échec` : 'Aucune')),
    el('div', { class: 'settings-actions' }, button('btn-sync-now', 'Synchroniser maintenant', act(ctx.actions.syncNow))));

  // --- À propos ---
  const version = info.version;
  const aboutSection = section('À propos',
    stat('Version', version.commit ? version.commit.slice(0, 7) : 'développement'),
    version.builtAt ? stat('Publiée le', formatDateTime(Date.parse(version.builtAt))) : null,
    stat('Mise à jour', info.updateAvailable ? 'Disponible' : 'À jour'),
    el('div', { class: 'settings-actions' },
      button('btn-check-update', 'Vérifier les mises à jour', act(ctx.actions.checkUpdate)),
      info.updateAvailable ? button('btn-reload-update', 'Recharger', () => ctx.actions.reload(), 'primary') : null,
      button('btn-export-index', 'Exporter l’index (sans secrets)', act(ctx.actions.exportIndex))),
    el('p', { class: 'settings-note', text: 'L’export contient noms, tags et métadonnées, sans valeurs de champs secrets, texte OCR ni contenu de notes. Une ré-authentification est demandée.' }));

  body.replaceChildren(security, notifications, ocrSection, storageSection, syncSection, aboutSection);
  if (body.parentElement) body.parentElement.scrollTop = scrollTop;
  if (focusId) document.getElementById(focusId)?.focus();
}
