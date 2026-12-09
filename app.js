import {
  bufToB64,
  b64UrlToBuf,
  apiCall,
  hasLocalPinAccount,
  isUnlocked,
  lockVaultMemory,
  setupLocalPinAccess,
  unlockWithLocalPin,
  unlockWithBiometrics,
  verifySensitiveAction,
  registerPasskey,
  bindMasterKey,
  readEncryptedJson,
  writeEncryptedJson,
  downloadDecryptedFile,
  deleteStoredFile,
  CHUNK_SIZE,
  exportRawMasterKeyB64,
  exportCurrentSessionToken,
  importSessionFromPair,
  pollPairRequest,
  fulfillPairRequest,
  getCurrentDevice,
  changeLocalPin,
  testDeviceConnection,
  deleteDeviceKey,
  listAuthorizedDevices,
  requestEnrollToken,
  enrollDeviceEntry,
  revokeDeviceBackend,
  prefetchAuthChallenge
} from './vault-core.js';
import { configureUploadQueue, enqueueFiles, showInterruptedUploads, hasActiveUploads, onUploadsIdle, purgeUploadUi, uploadSummary, abortAllUploads } from './upload-queue.js';
import { createAutoLock } from './auto-lock.js';
import { loadDeviceSettings, saveDeviceSettings, normalizeDeviceSettings, isSecurityDowngrade, normalizeSharedSettings, OTP_HISTORY_CHOICES } from './settings.js';
import { expiryStageFor, activeStages } from './expiry.js';
import { exportableIndex, ocrSummary, formatBytes } from './stats.js';
import { parsePageRange, formatPageRange, sharedFileName, watermarkText } from './page-range.js';
import { extractPdfPages, flattenPdfPages, explainPdfError } from './pdf-share.js';
import { renderSettings } from './settings-view.js';
import {
  generateJoinCode, formatJoinCode, createJoinPayload, openJoinPayload, openJoinPayloadDetails, isJoinExpired, buildJoinLink, buildJoinQrLink, extractJoinPayload, extractJoinQrData,
  createReversePairSession, buildReversePairLink, extractReversePairData, encryptReversePairResponse, decryptReversePairResponse
} from './join-link.js';
import {
  deviceFingerprint, validateUserEntry, formatUserEntry, normalizeDevices, touchDevice, removeDevice, renameDevice, revocationSteps
} from './devices.js';
import qrcode from './vendor/qrcode.mjs';
import {
  LINK_KINDS, normalizeLinks, buildLinkIndex, otherEnd, addLink, removeLink, removeLinksForItem, countLinks,
  findOrphanLinks, removeOrphanLinks, unlinkedCandidates, suggestLinkTargets, mergeLinks
} from './links.js';
import { writeClipboard, scheduleClipboardClear, normalizeOtpCode, otpClearDelayMs } from './clipboard.js';
import {
  computeExpiresAt, remainingMs, formatMmSs, validityState, relativeAge, addToHistory, pruneHistory, removeFromHistory, maskCode
} from './otp.js';
import { findDatesInText, extractTemplateFields, supportsOcrFill, findBank } from './ocr-fields.js';
import {
  DEFAULT_PEOPLE, HOUSEHOLD_ID, DOC_TYPES, TYPE_BY_ID, DEFAULT_FOLDER_NAMES,
  detectDocType, suggestPersonId, suggestFolderId, suggestFolderToCreate, suggestFileName
} from './organize.js';

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/vault/sw.js', { updateViaCache: 'none' }).then(reg => reg.update()).catch(() => {});
}

let vaultData = { folders: [], files: [], people: [] };
// État de synchronisation (affiché dans les réglages)
const syncState = { lastSyncAt: null, lastError: null };
let activeFolderId = 'all';
let activePersonId = 'all';
let activeTypeId = 'all';
let searchQuery = '';
let currentPreviewUrl = null;
let pdfJsLib = null;
let tesseractLib = null;
let tesseractWorkerPromise = null;
let isOcrIndexing = false;
// Blobs en clair : tous les URL créés sont suivis pour être révoqués au verrouillage
const blobUrls = new Set();
let uiLocked = true;
// Réglages par appareil (localStorage)
const settings = loadDeviceSettings(localStorage);
// Effacement programmé du presse-papiers (dernière copie sensible)
let clipboardJob = null;

function createBlobUrl(blob) {
  const url = URL.createObjectURL(blob);
  blobUrls.add(url);
  return url;
}

function revokeBlobUrl(url) {
  if (!url) return;
  blobUrls.delete(url);
  URL.revokeObjectURL(url);
}

let loadingOverlayCancelHandler = null;

function showLoadingOverlay(message = 'Chargement...', { onCancel } = {}) {
  const overlay = document.getElementById('loading-overlay');
  const label = document.getElementById('loading-overlay-text');
  const cancelBtn = document.getElementById('btn-loading-overlay-cancel');
  if (label) label.textContent = message;
  if (onCancel !== undefined) {
    loadingOverlayCancelHandler = onCancel;
    cancelBtn?.classList.toggle('hidden', !onCancel);
  }
  overlay?.classList.remove('hidden');
}

function hideLoadingOverlay() {
  loadingOverlayCancelHandler = null;
  document.getElementById('btn-loading-overlay-cancel')?.classList.add('hidden');
  document.getElementById('loading-overlay')?.classList.add('hidden');
}

document.getElementById('btn-loading-overlay-cancel')?.addEventListener('click', () => {
  loadingOverlayCancelHandler?.();
});

// --- GESTION DU BOUTON RETOUR (NAVIGATION MODALES & CONFIRMATION FERMETURE) ---
function initBackNavigationGuard() {
  window.history.replaceState({ vaultGuard: 'root' }, '');
  window.history.pushState({ vaultGuard: 'active' }, '');

  window.addEventListener('popstate', () => {
    const pdfShareModal = document.getElementById('pdf-share-modal');
    if (pdfShareModal && !pdfShareModal.classList.contains('hidden')) {
      closePdfShare();
      window.history.pushState({ vaultGuard: 'active' }, '');
      return;
    }
    const linkPickerModal = document.getElementById('link-picker-modal');
    if (linkPickerModal && !linkPickerModal.classList.contains('hidden')) {
      closeLinkPicker();
      window.history.pushState({ vaultGuard: 'active' }, '');
      return;
    }
    const joinLinkModal = document.getElementById('join-link-modal');
    if (joinLinkModal && !joinLinkModal.classList.contains('hidden')) {
      closeJoinLink();
      window.history.pushState({ vaultGuard: 'active' }, '');
      return;
    }
    const devicesModal = document.getElementById('devices-modal');
    if (devicesModal && !devicesModal.classList.contains('hidden')) {
      closeDevices();
      window.history.pushState({ vaultGuard: 'active' }, '');
      return;
    }
    const settingsModal = document.getElementById('settings-modal');
    if (settingsModal && !settingsModal.classList.contains('hidden')) {
      closeSettings();
      window.history.pushState({ vaultGuard: 'active' }, '');
      return;
    }
    const otpHistoryModal = document.getElementById('otp-history-modal');
    if (otpHistoryModal && !otpHistoryModal.classList.contains('hidden')) {
      closeOtpHistory();
      window.history.pushState({ vaultGuard: 'active' }, '');
      return;
    }
    const otpModal = document.getElementById('otp-modal');
    if (otpModal && !otpModal.classList.contains('hidden')) {
      closeOtpModal();
      window.history.pushState({ vaultGuard: 'active' }, '');
      return;
    }
    // 1. Visionneuse plein écran ouverte -> fermer uniquement la visionneuse
    const fileViewer = document.getElementById('file-viewer-modal');
    if (fileViewer && !fileViewer.classList.contains('hidden')) {
      closeFileViewer();
      window.history.pushState({ vaultGuard: 'active' }, '');
      return;
    }

    // 2. Modale d'autorisation des notifications ouverte -> fermer
    const notifPermModal = document.getElementById('notif-perm-modal');
    if (notifPermModal && !notifPermModal.classList.contains('hidden')) {
      closeNotifPermModal();
      window.history.pushState({ vaultGuard: 'active' }, '');
      return;
    }

    // 3. Modale d'édition de note ouverte -> fermer la modale d'édition
    const manageModal = document.getElementById('manage-entity-modal');
    if (manageModal && !manageModal.classList.contains('hidden')) {
      closeManageEntityModal();
      window.history.pushState({ vaultGuard: 'active' }, '');
      return;
    }

    // 3. Modale d'édition de note ouverte -> fermer la modale d'édition
    const editNoteModal = document.getElementById('edit-note-modal');
    if (editNoteModal && !editNoteModal.classList.contains('hidden')) {
      closeEditNoteModal();
      window.history.pushState({ vaultGuard: 'active' }, '');
      return;
    }

    // 3. Modale d'édition de fichier ouverte -> fermer la modale d'édition
    const editFileModal = document.getElementById('edit-file-modal');
    if (editFileModal && !editFileModal.classList.contains('hidden')) {
      editFileModal.classList.add('hidden');
      window.history.pushState({ vaultGuard: 'active' }, '');
      return;
    }

    // 4. Fiche de consultation de note ouverte -> fermer la fiche
    const viewNoteModal = document.getElementById('view-note-modal');
    if (viewNoteModal && !viewNoteModal.classList.contains('hidden')) {
      closeViewNoteModal();
      window.history.pushState({ vaultGuard: 'active' }, '');
      return;
    }

    // 5. Fiche d'aperçu de document ouverte -> fermer la fiche
    const openModal = document.getElementById('open-modal');
    if (openModal && !openModal.classList.contains('hidden')) {
      closeOpenModal();
      window.history.pushState({ vaultGuard: 'active' }, '');
      return;
    }

    // 6. Menu "+ Ajouter" déroulé -> le refermer
    const addDropdown = document.getElementById('add-menu-dropdown');
    if (addDropdown && !addDropdown.classList.contains('hidden')) {
      addDropdown.classList.add('hidden');
      window.history.pushState({ vaultGuard: 'active' }, '');
      return;
    }

    // 7. Vue configuration appareil ouverte -> revenir à l'écran de connexion
    const setupView = document.getElementById('setup-view');
    if (setupView && !setupView.classList.contains('hidden')) {
      setupView.classList.add('hidden');
      document.getElementById('login-view')?.classList.remove('hidden');
      refreshLoginMode();
      window.history.pushState({ vaultGuard: 'active' }, '');
      return;
    }

    // 8. Aucune fiche ouverte -> demander confirmation avant de quitter / fermer l'application
    const confirmExit = confirm('Voulez-vous vraiment quitter et fermer le coffre ?');
    if (confirmExit) {
      lockNow();
      window.history.back();
    } else {
      window.history.pushState({ vaultGuard: 'active' }, '');
    }
  });
}
initBackNavigationGuard();

let otpPushConfig = null;
let displayedOtpId = null;
let displayedOtpCode = '';

async function prepareOtpPush() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    throw new Error('Web Push non pris en charge sur cet appareil');
  }
  const registration = await ensureServiceWorkerRegistration();
  if (!registration || !registration.pushManager) throw new Error('Service Worker Push indisponible');
  const { publicKey } = await apiCall({ action: 'push-config' });
  if (typeof publicKey !== 'string' || !publicKey) throw new Error('Clé VAPID absente');
  if (!isUnlocked()) return null;
  otpPushConfig = { registration, publicKey: b64UrlToBuf(publicKey) };
  return otpPushConfig;
}

function reportOtpPushError(err) {
  const status = document.getElementById('vault-status');
  if (status && isUnlocked()) status.textContent = `Notifications 2FA indisponibles : ${err.message}`;
  console.warn('Activation des notifications 2FA impossible', err);
}

async function registerOtpPushSubscription(subscriptionPromise) {
  const subscription = await subscriptionPromise;
  if (!isUnlocked()) return;
  await apiCall({ action: 'push-subscribe', subscription: subscription.toJSON() });
  const status = document.getElementById('vault-status');
  if (status?.textContent.startsWith('Notifications 2FA indisponibles :')) status.textContent = '';
}

async function activateOtpPush() {
  try {
    const config = otpPushConfig || await prepareOtpPush();
    if (!config || !isUnlocked()) return;
    if (Notification.permission === 'default') {
      openNotifPermModal();
      return;
    }
    if (Notification.permission !== 'granted') {
      throw new Error('autorisation bloquée ; autorisez les notifications dans les paramètres du navigateur ou du téléphone');
    }
    const existing = await config.registration.pushManager.getSubscription();
    if (!isUnlocked()) return;
    const existingKey = existing?.options?.applicationServerKey;
    if (existingKey && (existingKey.byteLength !== config.publicKey.byteLength ||
        new Uint8Array(existingKey).some((byte, i) => byte !== config.publicKey[i]))) {
      throw new Error('clé VAPID modifiée ; réinscription de cet appareil nécessaire');
    }
    let subscription = existing;
    if (!subscription) {
      try {
        subscription = await config.registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: config.publicKey
        });
      } catch (err) {
        if (err.name === 'NotAllowedError' && Notification.permission === 'granted' && isUnlocked()) {
          openNotifPermModal(null, { pushActivation: true });
          return;
        }
        throw err;
      }
    }
    await registerOtpPushSubscription(Promise.resolve(subscription));
  } catch (err) {
    reportOtpPushError(err);
  }
}

// --- CODES 2FA : modale, copie, compte à rebours, historique en mémoire ---
let displayedOtpExpiresAt = null;
let displayedOtpReceivedAt = null;
let displayedOtpState = null;
let otpTicker = null;
let otpHistory = [];
const revealedOtpIds = new Map();

function stopOtpTicker() {
  if (otpTicker) clearInterval(otpTicker);
  otpTicker = null;
}

function closeOtpModal() {
  document.getElementById('otp-modal')?.classList.add('hidden');
  stopOtpTicker();
  displayedOtpCode = '';
  displayedOtpExpiresAt = null;
  displayedOtpReceivedAt = null;
  displayedOtpState = null;
  document.getElementById('otp-code').textContent = '';
  document.getElementById('otp-validity')?.classList.add('hidden');
  document.getElementById('otp-age')?.classList.add('hidden');
  document.getElementById('btn-copy-otp')?.classList.remove('dim');
}

function selectOtpCodeText() {
  const el = document.getElementById('otp-code');
  if (!el) return;
  const range = document.createRange();
  range.selectNodeContents(el);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

async function copyOtp({ auto = false } = {}) {
  const status = document.getElementById('otp-status');
  if (!displayedOtpCode) return;
  const clearMs = otpClearDelayMs(settings.clipboardClearMs, displayedOtpExpiresAt);
  const ok = await copyToClipboard(normalizeOtpCode(displayedOtpCode), null, '', true, { clearAfterMs: clearMs });
  if (!ok) {
    selectOtpCodeText();
    status.textContent = 'Copie impossible : le code est sélectionné, copiez-le manuellement.';
    return;
  }
  status.textContent = `Copié ✓ — effacement dans ${Math.round(clearMs / 1000)} s`;
  if (!auto && settings.closeOtpAfterCopy) setTimeout(closeOtpModal, 1500);
}

// Met à jour la barre, le décompte et l'alerte. Le texte annoncé (aria-live) ne change qu'à chaque changement d'état.
function updateOtpValidity() {
  const now = Date.now();
  if (displayedOtpExpiresAt === null) {
    const age = document.getElementById('otp-age');
    if (age && displayedOtpReceivedAt) age.textContent = relativeAge(displayedOtpReceivedAt, now);
    return;
  }
  const validity = document.getElementById('otp-validity');
  const state = validityState(displayedOtpExpiresAt, now);
  const left = remainingMs(displayedOtpExpiresAt, now);
  const total = Math.max(1, displayedOtpExpiresAt - displayedOtpReceivedAt);
  const pct = Math.round((left / total) * 100);
  document.getElementById('otp-countdown').textContent = formatMmSs(left);
  document.getElementById('otp-progress-fill').style.width = `${pct}%`;
  document.getElementById('otp-progress').setAttribute('aria-valuenow', String(pct));
  validity.classList.toggle('warn', state !== 'valid');
  if (state !== displayedOtpState) {
    displayedOtpState = state;
    document.getElementById('otp-expiry-text').textContent =
      state === 'expired' ? 'Code probablement expiré' : state === 'warn' ? '⚠ Expire dans moins de 30 s' : '';
    document.getElementById('btn-copy-otp').classList.toggle('dim', state === 'expired');
  }
  if (state === 'expired') stopOtpTicker();
}

function showOtpModal(otp) {
  displayedOtpCode = otp.code;
  displayedOtpReceivedAt = Number.isFinite(otp.receivedAt) ? Math.min(otp.receivedAt, Date.now()) : Date.now();
  displayedOtpExpiresAt = computeExpiresAt(otp);
  displayedOtpState = null;
  document.getElementById('otp-institution').textContent = otp.institution;
  const sender = document.getElementById('otp-sender');
  sender.textContent = typeof otp.senderEmail === 'string' ? otp.senderEmail : '';
  sender.classList.toggle('hidden', !sender.textContent);
  document.getElementById('otp-account').textContent = `📬 ${otp.recipientAccount}`;
  document.getElementById('otp-time').textContent = new Date(otp.timestamp).toLocaleString('fr-FR');
  document.getElementById('otp-code').textContent = otp.code.replace(/(\d{3})(?=\d)/g, '$1 ');
  document.getElementById('otp-status').textContent = '';
  document.getElementById('otp-expiry-text').textContent = '';
  document.getElementById('btn-copy-otp').classList.remove('dim');
  document.getElementById('otp-validity').classList.toggle('hidden', displayedOtpExpiresAt === null);
  document.getElementById('otp-age').classList.toggle('hidden', displayedOtpExpiresAt !== null);
  document.getElementById('otp-close-after-copy').checked = settings.closeOtpAfterCopy;
  document.getElementById('otp-modal').classList.remove('hidden');
  stopOtpTicker();
  updateOtpValidity();
  otpTicker = setInterval(updateOtpValidity, 1000);
}

function recordOtp(otp) {
  if (!settings.otpHistoryMinutes) return;
  const receivedAt = Number.isFinite(otp.receivedAt) ? Math.min(otp.receivedAt, Date.now()) : Date.now();
  otpHistory = addToHistory(otpHistory, {
    id: crypto.randomUUID?.() || String(Math.random()),
    code: otp.code,
    institution: otp.institution,
    sender: typeof otp.senderEmail === 'string' ? otp.senderEmail : '',
    mailbox: otp.recipientAccount,
    receivedAt,
    expiresAt: computeExpiresAt(otp)
  }, { retentionMinutes: settings.otpHistoryMinutes });
  renderOtpHistory();
}

function otpEntryStatus(entry, now = Date.now()) {
  if (entry.expiresAt === null) return 'Durée de validité inconnue';
  return validityState(entry.expiresAt, now) === 'expired' ? '✖ Expiré' : '✔ Valide';
}

function clearOtpHistory() {
  otpHistory = [];
  revealedOtpIds.forEach((timer) => clearTimeout(timer));
  revealedOtpIds.clear();
  renderOtpHistory();
}

function revealOtpEntry(id) {
  clearTimeout(revealedOtpIds.get(id));
  revealedOtpIds.set(id, setTimeout(() => { revealedOtpIds.delete(id); renderOtpHistory(); }, settings.remaskMs));
  renderOtpHistory();
}

function maskOtpEntry(id) {
  clearTimeout(revealedOtpIds.get(id));
  revealedOtpIds.delete(id);
  renderOtpHistory();
}

function renderOtpHistory() {
  const list = document.getElementById('otp-history-list');
  if (!list) return;
  otpHistory = pruneHistory(otpHistory, { retentionMinutes: settings.otpHistoryMinutes });
  list.replaceChildren();
  if (otpHistory.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'otp-history-empty';
    empty.textContent = settings.otpHistoryMinutes ? 'Aucun code reçu récemment.' : 'Historique désactivé.';
    list.appendChild(empty);
    return;
  }
  const now = Date.now();
  otpHistory.forEach((entry) => {
    const revealed = revealedOtpIds.has(entry.id);
    const item = document.createElement('div');
    item.className = 'otp-history-item';
    const head = document.createElement('div');
    head.className = 'otp-history-head';
    const name = document.createElement('span');
    name.textContent = entry.institution;
    const status = document.createElement('span');
    status.className = 'otp-h-status';
    status.dataset.id = entry.id;
    status.textContent = otpEntryStatus(entry, now);
    head.append(name, status);
    const meta = document.createElement('div');
    meta.className = 'otp-history-meta';
    meta.textContent = `${entry.sender ? `${entry.sender} · ` : ''}${entry.mailbox} · ${relativeAge(entry.receivedAt, now)}`;
    const code = document.createElement('div');
    code.className = 'otp-history-code';
    code.textContent = revealed ? entry.code.replace(/(\d{3})(?=\d)/g, '$1 ') : maskCode(entry.code);
    const actions = document.createElement('div');
    actions.className = 'otp-history-actions';
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'icon-btn';
    toggle.textContent = revealed ? 'Masquer' : 'Afficher';
    toggle.onclick = () => (revealed ? maskOtpEntry(entry.id) : revealOtpEntry(entry.id));
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'icon-btn';
    copy.textContent = 'Copier';
    copy.onclick = async () => {
      const ms = otpClearDelayMs(settings.clipboardClearMs, entry.expiresAt);
      const ok = await copyToClipboard(normalizeOtpCode(entry.code), null, '', true, { clearAfterMs: ms });
      copy.textContent = ok ? 'Copié ✓' : 'Échec';
      setTimeout(() => { copy.textContent = 'Copier'; }, 1500);
    };
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'icon-btn danger';
    del.textContent = 'Supprimer';
    del.onclick = () => {
      clearTimeout(revealedOtpIds.get(entry.id));
      revealedOtpIds.delete(entry.id);
      otpHistory = removeFromHistory(otpHistory, entry.id);
      renderOtpHistory();
    };
    actions.append(toggle, copy, del);
    item.append(head, meta, code, actions);
    list.appendChild(item);
  });
}

function openOtpHistory() {
  const select = document.getElementById('otp-history-retention');
  if (select && !select.options.length) {
    OTP_HISTORY_CHOICES.forEach(({ minutes, label }) => select.add(new Option(label, String(minutes))));
    select.addEventListener('change', () => {
      Object.assign(settings, saveDeviceSettings(localStorage, { otpHistoryMinutes: select.value }));
      renderOtpHistory();
    });
  }
  if (select) select.value = String(settings.otpHistoryMinutes);
  renderOtpHistory();
  document.getElementById('otp-history-modal').classList.remove('hidden');
}

function closeOtpHistory() {
  document.getElementById('otp-history-modal')?.classList.add('hidden');
  revealedOtpIds.forEach((timer) => clearTimeout(timer));
  revealedOtpIds.clear();
}

document.getElementById('btn-otp-history')?.addEventListener('click', openOtpHistory);
document.getElementById('btn-close-otp-history')?.addEventListener('click', closeOtpHistory);
document.getElementById('btn-otp-history-clear')?.addEventListener('click', clearOtpHistory);
// Purge périodique (durée de conservation) et mise à jour des statuts sans réannoncer toute la liste
setInterval(() => {
  const before = otpHistory.length;
  otpHistory = pruneHistory(otpHistory, { retentionMinutes: settings.otpHistoryMinutes });
  if (otpHistory.length !== before) renderOtpHistory();
  document.querySelectorAll('#otp-history-list .otp-h-status').forEach((el) => {
    const entry = otpHistory.find((e) => e.id === el.dataset.id);
    if (entry) el.textContent = otpEntryStatus(entry);
  });
}, 15000);
window.addEventListener('pagehide', clearOtpHistory);

document.getElementById('btn-close-otp')?.addEventListener('click', closeOtpModal);
document.getElementById('btn-copy-otp')?.addEventListener('click', () => copyOtp());
document.getElementById('otp-code')?.addEventListener('click', () => copyOtp());
document.getElementById('otp-code')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); copyOtp(); }
});
document.getElementById('otp-close-after-copy')?.addEventListener('change', (e) => {
  Object.assign(settings, saveDeviceSettings(localStorage, { closeOtpAfterCopy: e.target.checked }));
});

function isValidOtpPayload(otp) {
  return !!otp && /^\d{4,12}$/.test(otp.code) && typeof otp.institution === 'string' &&
    typeof otp.recipientAccount === 'string' && Number.isFinite(otp.timestamp);
}

// Codes reçus application fermée et jamais ouverts : leurs notifications sont encore affichées, on les ajoute à l'historique
const recoveredOtpKeys = new Set();
async function recordPendingOtpNotifications() {
  if (!('serviceWorker' in navigator) || !settings.otpHistoryMinutes) return;
  try {
    const registration = await navigator.serviceWorker.getRegistration();
    const notifications = (await registration?.getNotifications()) || [];
    notifications.forEach((n) => {
      const otp = n.data;
      if (otp?.type !== 'VAULT_OTP' || !isValidOtpPayload(otp)) return;
      const key = `${otp.code}|${otp.senderEmail || ''}|${otp.receivedAt || otp.timestamp}`;
      if (recoveredOtpKeys.has(key)) return;
      recoveredOtpKeys.add(key);
      recordOtp(otp);
    });
  } catch (_) { /* historique non critique */ }
}
recordPendingOtpNotifications();
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') recordPendingOtpNotifications();
});

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', (event) => {
    const { type, id, otp } = event.data || {};
    if ((type !== 'VAULT_OTP_OPEN' && type !== 'VAULT_OTP_RECEIVED') || !isValidOtpPayload(otp)) return;
    if (type === 'VAULT_OTP_RECEIVED') {
      recordOtp(otp);
      return;
    }
    if (typeof id !== 'string') return;
    event.source?.postMessage({ type: 'VAULT_OTP_ACK', id });
    if (displayedOtpId === id) return;
    displayedOtpId = id;
    recordOtp(otp);
    showOtpModal(otp);
    copyOtp({ auto: true });
  });
}

const ICON_COPY_SVG = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="8" y="3" width="13" height="15" rx="3"/><path d="M4 7v11a3 3 0 0 0 3 3h10"/></svg>`;
const ICON_EDIT_SVG = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/><path d="m15 5 4 4"/></svg>`;
const ICON_EDIT_SMALL_SVG = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/><path d="m15 5 4 4"/></svg>`;

// Palette de couleurs style Dashlane (Notes sécurisées & Pièces d'identité)
const DASHLANE_COLORS = [
  { id: 'teal', hex: '#0e6472', label: 'Bleu canard Dashlane' },
  { id: 'green', hex: '#1b7f5c', label: 'Vert sécurité' },
  { id: 'blue', hex: '#1e5bb8', label: 'Bleu officiel' },
  { id: 'purple', hex: '#6a3ea1', label: 'Violet' },
  { id: 'amber', hex: '#b86b11', label: 'Ambre' },
  { id: 'red', hex: '#b33636', label: 'Rouge' },
  { id: 'slate', hex: '#3d4852', label: 'Ardoise' }
];

// Modèles officiels calqués sur Dashlane (Identifiants, Notes sécurisées, Moyens de paiement, Données personnelles, Pièces d'identité, Wi-Fi)
const NOTE_TEMPLATES = [
  // 1. IDENTIFIANTS
  {
    id: 'login',
    group: 'identifiants',
    category: 'Identifiants',
    label: '🔑 Identifiant / Mot de passe',
    icon: '🔑',
    color: '#0e6472',
    title: 'Identifiant',
    tags: 'identifiant, compte',
    fields: [
      { label: 'Site Web (URL)', value: '', masked: false },
      { label: 'Identifiant ou E-mail', value: '', masked: false, mono: true },
      { label: 'Mot de passe', value: '', masked: true, mono: true },
      { label: 'Identifiant secondaire', value: '', masked: false }
    ],
    content: ''
  },
  {
    id: 'api_key',
    group: 'identifiants',
    category: 'Identifiants',
    label: '🛡️ Clé 2FA / Codes de secours',
    icon: '🛡️',
    color: '#0e6472',
    title: 'Codes de secours / 2FA',
    tags: 'identifiant, 2fa, securite',
    fields: [
      { label: 'Service / Compte', value: '', masked: false },
      { label: 'Clé secrète TOTP / 2FA', value: '', masked: true, mono: true },
      { label: 'Codes de récupération', value: '', masked: true, mono: true }
    ],
    content: ''
  },

  // 2. NOTES SÉCURISÉES
  {
    id: 'libre',
    group: 'notes',
    category: 'Note sécurisée',
    label: '🗒️ Note sécurisée',
    icon: '🗒️',
    color: '#0e6472',
    title: '',
    tags: 'note',
    fields: [],
    content: ''
  },
  {
    id: 'code_porte',
    group: 'notes',
    category: 'Note sécurisée',
    label: '🔢 Digicode / Alarme / Coffre',
    icon: '🔢',
    color: '#3d4852',
    title: 'Codes d’accès & Digicode',
    tags: 'note, code, maison',
    fields: [
      { label: 'Lieu / Porte', value: '', masked: false },
      { label: 'Code / Digicode', value: '', masked: true, mono: true },
      { label: 'Code Alarme', value: '', masked: true, mono: true }
    ],
    content: ''
  },
  {
    id: 'licence',
    group: 'notes',
    category: 'Note sécurisée',
    label: '💿 Clé de licence logicielle',
    icon: '💿',
    color: '#6a3ea1',
    title: 'Licence logicielle',
    tags: 'note, licence, logiciel',
    fields: [
      { label: 'Logiciel / Éditeur', value: '', masked: false },
      { label: 'Clé de produit / Série', value: '', masked: true, mono: true },
      { label: 'Compte associé', value: '', masked: false }
    ],
    content: ''
  },

  // 3. MOYENS DE PAIEMENT
  {
    id: 'cb',
    group: 'paiement',
    category: 'Moyen de paiement',
    label: '💳 Carte bancaire',
    icon: '💳',
    color: '#0e6472',
    title: 'Carte bancaire',
    tags: 'banque, cb, paiement',
    fields: [
      { label: 'Nom du titulaire', value: '', masked: false },
      { label: 'Numéro de carte', value: '', masked: true, mono: true, format: 'card' },
      { label: 'Code de sécurité (CVV)', value: '', masked: true, mono: true },
      { label: 'Date d’expiration (MM/AA)', value: '', masked: false, mono: true },
      { label: 'Code PIN', value: '', masked: true, mono: true },
      { label: 'Banque émettrice', value: '', masked: false }
    ],
    content: ''
  },
  {
    id: 'rib',
    group: 'paiement',
    category: 'Moyen de paiement',
    label: '🏦 Compte bancaire (RIB / IBAN)',
    icon: '🏦',
    color: '#0e6472',
    title: 'Compte bancaire (RIB / IBAN)',
    tags: 'banque, rib, iban',
    fields: [
      { label: 'Titulaire du compte', value: '', masked: false },
      { label: 'IBAN', value: '', masked: false, mono: true, format: 'iban' },
      { label: 'Code BIC / SWIFT', value: '', masked: false, mono: true },
      { label: 'Nom de la banque', value: '', masked: false },
      { label: 'Identifiant banque en ligne', value: '', masked: false, mono: true },
      { label: 'Code secret banque en ligne', value: '', masked: true, mono: true }
    ],
    content: ''
  },

  // 4. DONNÉES PERSONNELLES
  {
    id: 'perso_contact',
    group: 'perso',
    category: 'Données personnelles',
    label: '👤 Profil & Coordonnées',
    icon: '👤',
    color: '#1e5bb8',
    title: 'Coordonnées personnelles',
    tags: 'perso, profil',
    fields: [
      { label: 'Prénom et Nom', value: '', masked: false },
      { label: 'Date de naissance', value: '', masked: false },
      { label: 'Lieu de naissance', value: '', masked: false },
      { label: 'E-mail principal', value: '', masked: false },
      { label: 'Téléphone mobile', value: '', masked: false, mono: true }
    ],
    content: ''
  },
  {
    id: 'perso_adresse',
    group: 'perso',
    category: 'Données personnelles',
    label: '🏠 Adresse & Domicile',
    icon: '🏠',
    color: '#1e5bb8',
    title: 'Adresse postale',
    tags: 'perso, adresse',
    fields: [
      { label: 'Destinataire / Nom', value: '', masked: false },
      { label: 'Numéro et rue', value: '', masked: false },
      { label: 'Complément (Bât, Étage, Appt)', value: '', masked: false },
      { label: 'Code postal & Ville', value: '', masked: false },
      { label: 'Pays', value: 'France', masked: false },
      { label: 'Code porte / Interphone', value: '', masked: true, mono: true }
    ],
    content: ''
  },
  {
    id: 'mutuelle',
    group: 'perso',
    category: 'Données personnelles',
    label: '🩺 Mutuelle & Santé',
    icon: '🩺',
    color: '#1b7f5c',
    title: 'Mutuelle Santé',
    tags: 'sante, mutuelle, perso',
    fields: [
      { label: 'Organisme Mutuelle', value: '', masked: false },
      { label: 'N° Adhérent / Contrat', value: '', masked: false, mono: true },
      { label: 'N° AMC (Tiers payant)', value: '', masked: false, mono: true },
      { label: 'Groupe sanguin / Allergies', value: '', masked: false },
      { label: 'Mot de passe espace client', value: '', masked: true, mono: true }
    ],
    content: ''
  },

  // 5. PIÈCES D'IDENTITÉ
  {
    id: 'cni',
    group: 'identite',
    category: 'Pièce d’identité',
    label: '🪪 Carte d’identité',
    icon: '🪪',
    color: '#1e5bb8',
    title: 'Carte d’identité',
    tags: 'identite, cni',
    fields: [
      { label: 'Numéro d’identification', value: '', masked: false, mono: true },
      { label: 'Prénom et nom', value: '', masked: false },
      { label: 'Date de naissance (JJ/MM/AAAA)', value: '', masked: false },
      { label: 'Date d’émission', value: '', masked: false },
      { label: 'Date d’expiration', value: '', masked: false },
      { label: 'Pays d’émission', value: 'France', masked: false }
    ],
    content: ''
  },
  {
    id: 'passeport',
    group: 'identite',
    category: 'Pièce d’identité',
    label: '🛂 Passeport',
    icon: '🛂',
    color: '#1e5bb8',
    title: 'Passeport',
    tags: 'identite, passeport, voyage',
    fields: [
      { label: 'Numéro de passeport', value: '', masked: false, mono: true },
      { label: 'Prénom et nom', value: '', masked: false },
      { label: 'Date de naissance', value: '', masked: false },
      { label: 'Lieu de naissance', value: '', masked: false },
      { label: 'Date d’émission', value: '', masked: false },
      { label: 'Date d’expiration', value: '', masked: false },
      { label: 'Pays / Autorité d’émission', value: 'France', masked: false }
    ],
    content: ''
  },
  {
    id: 'secu',
    group: 'identite',
    category: 'Pièce d’identité',
    label: '🏥 N° Sécurité sociale',
    icon: '🏥',
    color: '#1b7f5c',
    title: 'Numéro de sécurité sociale',
    tags: 'sante, secu, vitale',
    fields: [
      { label: 'Numéro de sécurité sociale', value: '', masked: false, mono: true, format: 'nir' },
      { label: 'Clé (2 chiffres)', value: '', masked: false, mono: true },
      { label: 'Prénom et nom', value: '', masked: false },
      { label: 'Date de naissance', value: '', masked: false },
      { label: 'Pays d’émission', value: 'France', masked: false },
      { label: 'Caisse (CPAM / Régime)', value: '', masked: false },
      { label: 'Mot de passe Ameli', value: '', masked: true, mono: true }
    ],
    content: ''
  },
  {
    id: 'permis',
    group: 'identite',
    category: 'Pièce d’identité',
    label: '🚗 Permis de conduire',
    icon: '🚗',
    color: '#6a3ea1',
    title: 'Permis de conduire',
    tags: 'identite, permis',
    fields: [
      { label: 'Numéro de permis', value: '', masked: false, mono: true },
      { label: 'Prénom et nom', value: '', masked: false },
      { label: 'Catégories (ex: B, A2)', value: 'B', masked: false },
      { label: 'Date de naissance', value: '', masked: false },
      { label: 'Date d’émission', value: '', masked: false },
      { label: 'Date d’expiration', value: '', masked: false },
      { label: 'Pays / État d’émission', value: 'France', masked: false }
    ],
    content: ''
  },
  {
    id: 'impots',
    group: 'identite',
    category: 'Pièce d’identité',
    label: '🏛️ Numéro fiscal (Impôts)',
    icon: '🏛️',
    color: '#b86b11',
    title: 'Numéro fiscal (Impôts)',
    tags: 'impots, fiscal',
    fields: [
      { label: 'Numéro fiscal (13 chiffres)', value: '', masked: false, mono: true },
      { label: 'Prénom et nom', value: '', masked: false },
      { label: 'Mot de passe impots.gouv', value: '', masked: true, mono: true },
      { label: 'Revenu Fiscal de Référence (RFR)', value: '', masked: false },
      { label: 'Pays d’émission', value: 'France', masked: false }
    ],
    content: ''
  },

  // 6. WI-FI
  {
    id: 'wifi',
    group: 'wifi',
    category: 'Wi-Fi',
    label: '📶 Réseau Wi-Fi',
    icon: '📶',
    color: '#3d4852',
    title: 'Réseau Wi-Fi',
    tags: 'wifi, reseau',
    fields: [
      { label: 'Nom du réseau (SSID)', value: '', masked: false },
      { label: 'Mot de passe Wi-Fi', value: '', masked: true, mono: true },
      { label: 'Sécurité (WPA2 / WPA3)', value: 'WPA2/WPA3', masked: false }
    ],
    content: ''
  },
  {
    id: 'box_internet',
    group: 'wifi',
    category: 'Wi-Fi',
    label: '🌐 Box Internet / Routeur Admin',
    icon: '🌐',
    color: '#3d4852',
    title: 'Box Internet / Routeur',
    tags: 'wifi, box, routeur',
    fields: [
      { label: 'Nom du réseau (SSID)', value: '', masked: false },
      { label: 'Clé Wi-Fi', value: '', masked: true, mono: true },
      { label: 'Interface Admin (ex: 192.168.1.1)', value: '192.168.1.1', masked: false, mono: true },
      { label: 'Mot de passe Admin Box', value: '', masked: true, mono: true },
      { label: 'Opérateur / N° Ligne', value: '', masked: false }
    ],
    content: ''
  }
];

// Structure hiérarchique du menu "+ Ajouter"
const ADD_MENU_CATEGORIES = [
  {
    id: 'identifiants',
    icon: '🔑',
    label: 'Identifiants',
    templates: ['login', 'api_key']
  },
  {
    id: 'notes',
    icon: '🗒️',
    label: 'Notes sécurisées',
    templates: ['libre', 'code_porte', 'licence']
  },
  {
    id: 'paiement',
    icon: '💳',
    label: 'Moyens de paiement',
    templates: ['cb', 'rib']
  },
  {
    id: 'perso',
    icon: '👤',
    label: 'Données personnelles',
    templates: ['perso_contact', 'perso_adresse', 'mutuelle']
  },
  {
    id: 'identite',
    icon: '🪪',
    label: 'Pièces d’identité',
    templates: ['cni', 'passeport', 'secu', 'permis', 'impots']
  },
  {
    id: 'wifi',
    icon: '📶',
    label: 'Wi-Fi & Réseaux',
    templates: ['wifi', 'box_internet']
  }
];

// Initialisation de l'écran de connexion selon l'appareil (PC avec PIN vs Mobile)
function refreshLoginMode() {
  const pinForm = document.getElementById('pin-login-form');
  const bioBtn = document.getElementById('btn-unlock');
  if (hasLocalPinAccount()) {
    pinForm?.classList.remove('hidden');
    bioBtn?.classList.remove('primary');
    bioBtn.textContent = 'Ou déverrouiller avec empreinte';
    document.getElementById('login-pin-input')?.focus();
  } else {
    pinForm?.classList.add('hidden');
    bioBtn?.classList.add('primary');
    bioBtn.textContent = 'Déverrouiller avec empreinte';
  }
}
refreshLoginMode();

async function getPdfJs() {
  if (!pdfJsLib) {
    pdfJsLib = await import('./vendor/pdfjs/pdf.min.mjs');
    pdfJsLib.GlobalWorkerOptions.workerSrc = new URL('./vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;
  }
  return pdfJsLib;
}

async function getOcrWorker(onStatus) {
  if (!tesseractWorkerPromise) {
    tesseractWorkerPromise = (async () => {
      if (onStatus) onStatus('Initialisation du moteur OCR (français/anglais)...');
      if (!tesseractLib) {
        tesseractLib = await import('https://esm.sh/tesseract.js@5.1.0');
      }
      const createWorker = tesseractLib.createWorker || tesseractLib.default?.createWorker;
      return await createWorker(['fra', 'eng']);
    })().catch((err) => {
      tesseractWorkerPromise = null;
      throw err;
    });
  }
  return tesseractWorkerPromise;
}

const MAX_OCR_CHARS = 15000;
const OCR_MAX_BYTES = 40 * 1024 * 1024;
const MAX_PDF_OCR_PAGES = 5;

async function extractSearchableText(arrayBuffer, mime, fileName, onStatus, opts = {}) {
  const info = opts.info || {};
  try {
    if (mime.startsWith('text/')) {
      return new TextDecoder().decode(arrayBuffer).replace(/\s+/g, ' ').trim().slice(0, MAX_OCR_CHARS);
    }

    if (mime === 'application/pdf') {
      const pdfjs = await getPdfJs();
      const pdf = await pdfjs.getDocument({ data: new Uint8Array(arrayBuffer.slice(0)) }).promise;
      try {
        info.pagesTotal = pdf.numPages;
        const maxPages = Math.min(pdf.numPages, opts.maxNativePages || 20);
        const nativeTexts = [];

        for (let p = 1; p <= maxPages; p++) {
          const page = await pdf.getPage(p);
          const tc = await page.getTextContent();
          const pageStr = tc.items.map(it => it.str || '').join(' ').replace(/\s+/g, ' ').trim();
          if (pageStr) nativeTexts.push(pageStr);
        }

        const combinedNative = nativeTexts.join('\n').trim();
        if (combinedNative.length >= 25) {
          info.pagesDone = maxPages;
          return combinedNative.slice(0, MAX_OCR_CHARS);
        }

        // PDF scanné (image sans couche texte) -> OCR via Tesseract sur les premières pages
        const worker = await getOcrWorker(onStatus);
        const ocrPagesCount = Math.min(pdf.numPages, opts.maxOcrPages || MAX_PDF_OCR_PAGES);
        const ocrTexts = [];

        for (let p = 1; p <= ocrPagesCount; p++) {
          if (uiLocked) break;
          if (onStatus) onStatus(`OCR PDF ${fileName} (page ${p}/${ocrPagesCount})...`);
          const page = await pdf.getPage(p);
          const viewport = page.getViewport({ scale: 1.7 });
          const canvas = document.createElement('canvas');
          canvas.width = viewport.width;
          canvas.height = viewport.height;
          await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
          const { data } = await worker.recognize(canvas);
          canvas.width = 0;
          canvas.height = 0;
          if (data?.text) ocrTexts.push(data.text.replace(/\s+/g, ' ').trim());
          info.pagesDone = p;
        }
        return ocrTexts.join('\n').trim().slice(0, MAX_OCR_CHARS);
      } finally {
        pdf.destroy();
      }
    }

    if (mime.startsWith('image/')) {
      if (onStatus) onStatus(`OCR image ${fileName}...`);
      const worker = await getOcrWorker(onStatus);
      const blob = new Blob([arrayBuffer], { type: mime });
      const { data } = await worker.recognize(blob);
      return (data?.text || '').replace(/\s+/g, ' ').trim().slice(0, MAX_OCR_CHARS);
    }
  } catch (err) {
    console.warn('Extraction OCR ignorée pour', fileName, err);
  }
  return '';
}

function isOcrEligible(fileMeta) {
  if (fileMeta.kind === 'note') return false;
  if (fileMeta.size > OCR_MAX_BYTES) return false;
  const mime = inferMimeType(fileMeta);
  return mime === 'application/pdf' || mime.startsWith('image/') || mime.startsWith('text/');
}

function updateOcrIndexButton() {
  const btn = document.getElementById('btn-ocr-index');
  if (!btn) return;
  const unindexed = vaultData.files.filter(f => isOcrEligible(f) && typeof f.ocrText !== 'string');
  if (unindexed.length > 0) {
    btn.classList.remove('hidden');
    btn.textContent = isOcrIndexing ? '⏳ OCR...' : `🔎 Indexer OCR (${unindexed.length})`;
  } else {
    btn.classList.add('hidden');
  }
}

let ocrStatusText = '';

// Type de connexion connu et différent du Wi-Fi / Ethernet (API non disponible partout : inconnu = autorisé)
function connectionIsKnownNonWifi() {
  const type = navigator.connection?.type;
  return Boolean(type) && !['wifi', 'ethernet'].includes(type);
}

// mode : 'missing' (jamais indexés), 'continue' (jamais indexés + partiels, plus de pages), 'rebuild' (tout réindexer)
async function runOcrIndexing(mode = 'missing') {
  if (isOcrIndexing) return;
  const status = document.getElementById('vault-status');
  const report = (msg) => { ocrStatusText = msg; if (status && !uiLocked) status.textContent = msg; };
  if (settings.ocrWifiOnly && connectionIsKnownNonWifi()) {
    report('Indexation suspendue : « Wi-Fi seulement » est activé et la connexion actuelle n’est pas du Wi-Fi.');
    return;
  }
  const summary = ocrSummary(vaultData.files, isOcrEligible);
  const partialIds = new Set(summary.partial.map((p) => p.id));
  let targets = mode === 'rebuild'
    ? vaultData.files.filter(isOcrEligible)
    : mode === 'continue'
      ? vaultData.files.filter((f) => summary.never.includes(f) || partialIds.has(f.id))
      : summary.never;
  if (targets.length === 0) {
    report('Rien à indexer.');
    return;
  }

  isOcrIndexing = true;
  updateOcrIndexButton();
  try {
    for (let i = 0; i < targets.length; i++) {
      if (uiLocked) break;
      const f = targets[i];
      const mime = inferMimeType(f);
      report(`Indexation OCR (${i + 1}/${targets.length}) : déchiffrement de ${f.name}...`);
      const decBuffer = await downloadDecryptedFile(f.id, f);
      const info = {};
      const extra = mode === 'continue' && f.ocrPages
        ? { maxOcrPages: Math.min(60, f.ocrPages.done + 10), maxNativePages: f.ocrPages.total }
        : {};
      const text = await extractSearchableText(decBuffer, mime, f.name, (msg) => {
        report(`Indexation OCR (${i + 1}/${targets.length}) : ${msg}`);
      }, { ...extra, info });
      f.ocrText = text || '';
      if (info.pagesTotal && info.pagesDone < info.pagesTotal) f.ocrPages = { done: info.pagesDone, total: info.pagesTotal };
      else delete f.ocrPages;
      applyAutoExpiry(f);
      await saveVault();
      renderFiles();
    }
    report(uiLocked ? '' : '✅ Indexation OCR terminée. Vous pouvez rechercher dans le texte de tous vos fichiers.');
  } catch (err) {
    report(uiLocked ? '' : 'Erreur OCR : ' + err.message);
  } finally {
    isOcrIndexing = false;
    updateOcrIndexButton();
  }
}

const indexMissingOcrFiles = () => runOcrIndexing('missing');

document.getElementById('btn-ocr-index')?.addEventListener('click', indexMissingOcrFiles);

// --- DATES D'EXPIRATION & RAPPELS ---
const EXPIRY_KEYWORD_RE = /date\s+d['’]?\s*expiration|expir(?:e|es|ation|y)\b|valable\s+jusqu|valide\s+jusqu|valid\s+(?:until|through)|jusqu['’]\s*au|fin\s+de\s+validit[ée]|date\s+de\s+fin|date\s+limite|[ée]ch[ée]ance/gi;
const IDENTITY_DOC_RE = /passeport|passport|carte\s+(?:nationale\s+)?d['’]\s*identit|permis\s+de\s+conduire|titre\s+de\s+s[ée]jour|\bvisa\b/i;
const EXPIRY_HINT_RE = /passeport|passport|identit|permis|s[ée]jour|visa|assurance|contrat|attestation|carte\s+grise|garantie|abonnement|expir|valable|valide|[ée]ch[ée]ance|validit[ée]/i;
const EXPIRY_KEYWORD_WINDOW = 60;

function detectExpiryDate(text, name = '') {
  const source = String(text || '');
  if (!source) return null;
  const dates = findDatesInText(source);
  if (dates.length === 0) return null;

  // 1. Date située juste après un mot-clé d'expiration ("valable jusqu'au", "date d'expiration"...)
  const candidates = [];
  for (const kw of source.matchAll(EXPIRY_KEYWORD_RE)) {
    const end = kw.index + kw[0].length;
    const next = dates.find(d => d.index >= end - 1 && d.index - end <= EXPIRY_KEYWORD_WINDOW);
    if (next) candidates.push(next.iso);
  }
  if (candidates.length > 0) return candidates.sort().pop();

  // 2. Pièce d'identité sans mot-clé exploitable : la date la plus lointaine est l'expiration
  if (IDENTITY_DOC_RE.test(`${name} ${source.slice(0, 3000)}`)) {
    const maxYear = new Date().getFullYear() + 25;
    const plausible = dates.map(d => d.iso).filter(iso => parseInt(iso.slice(0, 4), 10) <= maxYear);
    if (plausible.length > 0) return plausible.sort().pop();
  }
  return null;
}

function applyAutoExpiry(fileMeta) {
  if (fileMeta.kind === 'note' || fileMeta.expiryManual || fileMeta.expiresAt || fileMeta.expiryScanned) return false;
  if (typeof fileMeta.ocrText !== 'string') return false;
  fileMeta.expiryScanned = true;
  const iso = detectExpiryDate(fileMeta.ocrText, fileMeta.name);
  if (iso) {
    fileMeta.expiresAt = iso;
    fileMeta.expiryAuto = true;
  }
  return true;
}

function shouldShowExpiryField(fileMeta) {
  if (fileMeta.expiresAt) return true;
  return EXPIRY_HINT_RE.test(`${fileMeta.name || ''} ${(fileMeta.ocrText || '').slice(0, 3000)}`);
}

function daysUntil(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((new Date(y, m - 1, d) - today) / 86400000);
}

function formatIsoDateFr(iso) {
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
}

// Paliers de rappel : 30 j, 7 j, 1 j avant (réglables, réglages partagés), puis le jour même / après expiration (toujours actif)
const currentStages = () => activeStages(vaultData.settings?.reminders);

function describeExpiry(days) {
  if (days < 0) return `a expiré il y a ${-days} jour${-days > 1 ? 's' : ''}`;
  if (days === 0) return 'expire aujourd’hui';
  if (days === 1) return 'expire demain';
  return `expire dans ${days} jours`;
}

// Le planning est stocké en clair (id + échéance, sans nom ni contenu) pour que le Service Worker
// puisse rappeler les échéances en arrière-plan sans que le coffre soit déverrouillé.
const EXPIRY_CACHE = 'vault-expiry-meta';
const EXPIRY_URL = '/vault/expiry-schedule.json';

async function readExpirySchedule() {
  try {
    const cache = await caches.open(EXPIRY_CACHE);
    const res = await cache.match(EXPIRY_URL);
    const data = res ? await res.json() : null;
    return data && Array.isArray(data.items) ? data : { items: [] };
  } catch (_) {
    return { items: [] };
  }
}

async function writeExpirySchedule(schedule) {
  const cache = await caches.open(EXPIRY_CACHE);
  await cache.put(EXPIRY_URL, new Response(JSON.stringify(schedule), { headers: { 'Content-Type': 'application/json' } }));
}

async function syncExpirySchedule() {
  if (!('caches' in window)) return { items: [] };
  const previous = await readExpirySchedule();
  const items = vaultData.files
    .filter(f => f.expiresAt)
    .map(f => {
      const old = previous.items.find(i => i.id === f.id && i.due === f.expiresAt);
      return { id: f.id, due: f.expiresAt, stage: old ? old.stage : 999 };
    });
  const schedule = { items, stages: currentStages() };
  await writeExpirySchedule(schedule);
  return schedule;
}

async function registerExpiryBackgroundCheck() {
  try {
    const reg = await navigator.serviceWorker.ready;
    if (!('periodicSync' in reg)) return;
    const perm = await navigator.permissions.query({ name: 'periodic-background-sync' });
    if (perm.state === 'granted') {
      await reg.periodicSync.register('vault-expiry-check', { minInterval: 12 * 60 * 60 * 1000 });
    }
  } catch (_) {}
}

async function autoDetectExpiries() {
  let changed = false;
  vaultData.files.forEach((f) => { if (applyAutoExpiry(f)) changed = true; });
  if (changed) {
    await saveVault();
    renderFiles();
  }
}

async function checkExpiryReminders() {
  try {
    const schedule = await syncExpirySchedule();
    const canNotify = 'Notification' in window && Notification.permission === 'granted';
    const reg = canNotify ? await ensureServiceWorkerRegistration() : null;
    let dirty = false;

    for (const item of schedule.items) {
      const stage = expiryStageFor(daysUntil(item.due), schedule.stages);
      if (stage === null || stage >= item.stage) continue;
      const fileMeta = vaultData.files.find(f => f.id === item.id);
      if (!fileMeta) continue;
      if (reg && typeof reg.showNotification === 'function') {
        await reg.showNotification(`⏰ ${fileMeta.name}`, {
          body: `Ce document${personLabel(fileMeta.personId) ? ` (${personLabel(fileMeta.personId)})` : ''} ${describeExpiry(daysUntil(item.due))} (${formatIsoDateFr(item.due)}).`,
          tag: `vault-expiry-${item.id}`,
          data: { entryId: item.id },
          icon: 'icon-192.png'
        });
        item.stage = stage;
        dirty = true;
      }
    }
    if (dirty) await writeExpirySchedule(schedule);
    if (canNotify) registerExpiryBackgroundCheck();
  } catch (err) {
    console.warn('Rappels d’expiration ignorés', err);
  }
}

async function runAfterUnlockTasks() {
  await fulfillPendingReversePair();
  activateOtpPush();
  showInterruptedUploads();
  try { await registerCurrentDevice(); } catch (err) { console.warn('Registre des appareils non mis à jour', err); }
  await autoDetectExpiries();
  await checkExpiryReminders();
  await importPendingSharedFiles();
}

// --- VISIONNEUSE PLEIN ÉCRAN : PDF multi-pages + zoom, images, lecteur audio / vidéo ---
let viewerCleanup = null;
let viewerRequestId = 0;
let transientPreview = null;
const ZOOM_MIN = 0.5;
const ZOOM_MAX = 4;
const ZOOM_STEP = 0.25;
const MAX_CANVAS_PIXELS = 16e6;

function viewerButton(label, title, onClick) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'icon-btn viewer-btn';
  b.textContent = label;
  b.title = title;
  b.setAttribute('aria-label', title);
  b.onclick = onClick;
  return b;
}

function addViewerKeys(handler) {
  const listener = (e) => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
    handler(e);
  };
  document.addEventListener('keydown', listener);
  return () => document.removeEventListener('keydown', listener);
}

const clampZoom = (z) => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(z * 100) / 100));

async function openPdfViewer(content, toolbar, decBuffer, isCurrent = () => true, fileMeta = null) {
  const pdfjs = await getPdfJs();
  if (!isCurrent()) return;
  const pdf = await pdfjs.getDocument({ data: new Uint8Array(decBuffer.slice(0)) }).promise;
  if (!isCurrent()) {
    await pdf.destroy();
    return;
  }
  let firstPage;
  try {
    firstPage = await pdf.getPage(1);
  } catch (err) {
    await pdf.destroy();
    throw err;
  }
  if (!isCurrent()) {
    await pdf.destroy();
    return;
  }
  const firstViewport = firstPage.getViewport({ scale: 1 });
  const stage = document.createElement('div');
  stage.className = 'pdf-stage';
  content.classList.add('pdf-mode');
  content.appendChild(stage);

  let zoom = 1;
  let closed = false;
  let activeRenders = 0;
  const nearbyPages = new Set();
  const pages = Array.from({ length: pdf.numPages }, (_, index) => {
    const element = document.createElement('div');
    element.className = 'pdf-page';
    element.setAttribute('role', 'img');
    element.setAttribute('aria-label', `Page ${index + 1} sur ${pdf.numPages}`);
    stage.appendChild(element);
    return {
      number: index + 1,
      element,
      ratio: firstViewport.height / firstViewport.width,
      canvas: null,
      task: null,
      rendering: false,
      error: false,
      version: 0
    };
  });
  const pagesByElement = new Map(pages.map(page => [page.element, page]));

  const zoomOutBtn = viewerButton('−', 'Zoom arrière', () => setZoom(zoom - ZOOM_STEP));
  const zoomLabel = viewerButton('100 %', 'Ajuster à la largeur', () => setZoom(1));
  const zoomInBtn = viewerButton('+', 'Zoom avant', () => setZoom(zoom + ZOOM_STEP));
  toolbar.replaceChildren(zoomOutBtn, zoomLabel, zoomInBtn);
  if (fileMeta && !fileMeta.localPreview) {
    toolbar.append(viewerButton('📤 Pages', 'Partager des pages de ce PDF', () => openPdfShare({
      pdf, decBuffer, fileMeta, getCurrentPage: () => getAnchor()?.page.number || 1
    })));
  }

  const updateUi = () => {
    zoomLabel.textContent = `${Math.round(zoom * 100)} %`;
    zoomOutBtn.disabled = zoom <= ZOOM_MIN;
    zoomInBtn.disabled = zoom >= ZOOM_MAX;
  };

  function pageWidth() {
    return Math.max(200, content.clientWidth - 24) * zoom;
  }

  function sizePage(page) {
    const width = pageWidth();
    page.element.style.width = `${width}px`;
    page.element.style.height = `${width * page.ratio}px`;
  }

  function getAnchor(clientX, clientY) {
    const view = content.getBoundingClientRect();
    const cx = clientX ?? view.left + view.width / 2;
    const cy = clientY ?? view.top + view.height / 2;
    let low = 0;
    let high = pages.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (pages[mid].element.getBoundingClientRect().bottom < cy) low = mid + 1;
      else high = mid;
    }
    const candidates = [pages[low - 1], pages[low]].filter(Boolean);
    const closest = candidates.reduce((best, page) => {
      const distance = item => {
        const rect = item.element.getBoundingClientRect();
        return Math.max(rect.top - cy, 0, cy - rect.bottom);
      };
      return !best || distance(page) < distance(best) ? page : best;
    }, null);
    if (!closest) return null;
    const r = closest.element.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    return { page: closest, cx, cy, fx: (cx - r.left) / r.width, fy: (cy - r.top) / r.height };
  }

  function restoreAnchor(anchor) {
    if (!anchor) return;
    const r = anchor.page.element.getBoundingClientRect();
    content.scrollLeft += r.left + anchor.fx * r.width - anchor.cx;
    content.scrollTop += r.top + anchor.fy * r.height - anchor.cy;
  }

  function discardPage(page) {
    page.version++;
    if (page.task) page.task.cancel();
    if (page.canvas) {
      page.canvas.remove();
      page.canvas.width = 0;
      page.canvas.height = 0;
      page.canvas = null;
    }
  }

  async function renderPage(entry) {
    const version = entry.version;
    entry.rendering = true;
    activeRenders++;
    try {
      const page = entry.number === 1 ? firstPage : await pdf.getPage(entry.number);
      if (closed || version !== entry.version || !nearbyPages.has(entry)) return;
      const natural = page.getViewport({ scale: 1 });
      const ratio = natural.height / natural.width;
      if (ratio !== entry.ratio) {
        const anchor = getAnchor();
        entry.ratio = ratio;
        sizePage(entry);
        restoreAnchor(anchor);
      }
      const cssScale = pageWidth() / natural.width;
      let outScale = cssScale * Math.min(window.devicePixelRatio || 1, 2.5);
      const pixels = natural.width * natural.height * outScale * outScale;
      if (pixels > MAX_CANVAS_PIXELS) outScale *= Math.sqrt(MAX_CANVAS_PIXELS / pixels);
      const viewport = page.getViewport({ scale: outScale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.floor(viewport.width));
      canvas.height = Math.max(1, Math.floor(viewport.height));
      canvas.style.width = '100%';
      canvas.style.height = '100%';
      entry.task = page.render({ canvasContext: canvas.getContext('2d'), viewport });
      await entry.task.promise;
      if (closed || version !== entry.version || !nearbyPages.has(entry)) return;
      entry.element.replaceChildren(canvas);
      entry.canvas = canvas;
    } catch (err) {
      if (err?.name !== 'RenderingCancelledException' && !closed && version === entry.version) {
        entry.error = true;
        entry.element.textContent = `Impossible d’afficher la page ${entry.number}.`;
        console.error(`Erreur de rendu PDF, page ${entry.number}`, err);
      }
    } finally {
      entry.task = null;
      entry.rendering = false;
      activeRenders--;
      if (!closed) refreshPages();
    }
  }

  function refreshPages() {
    if (closed) return;
    for (const page of pages) {
      if (!nearbyPages.has(page) && (page.canvas || page.rendering)) discardPage(page);
    }
    const view = content.getBoundingClientRect();
    const middle = view.top + view.height / 2;
    const waiting = [...nearbyPages]
      .filter(page => !page.canvas && !page.rendering && !page.error)
      .sort((a, b) => {
        const ar = a.element.getBoundingClientRect();
        const br = b.element.getBoundingClientRect();
        return Math.abs((ar.top + ar.bottom) / 2 - middle) - Math.abs((br.top + br.bottom) / 2 - middle);
      });
    while (activeRenders < 2 && waiting.length) renderPage(waiting.shift());
  }

  const observer = new IntersectionObserver((entries) => {
    if (closed) return;
    for (const entry of entries) {
      const page = pagesByElement.get(entry.target);
      if (entry.isIntersecting) nearbyPages.add(page);
      else nearbyPages.delete(page);
    }
    refreshPages();
  }, { root: content, rootMargin: '100% 0px' });

  function relayout(anchor) {
    for (const page of pages) {
      discardPage(page);
      page.error = false;
      page.element.replaceChildren();
      sizePage(page);
    }
    restoreAnchor(anchor);
    refreshPages();
  }

  function setZoom(z, anchor) {
    stage.style.transform = '';
    const next = clampZoom(z);
    if (next === zoom) { updateUi(); return; }
    const focalPoint = anchor || getAnchor();
    zoom = next;
    relayout(focalPoint);
    updateUi();
  }

  let pinchStart = null;
  const dist = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  const onTouchStart = (e) => {
    if (e.touches.length === 2) {
      const mx = (e.touches[0].clientX + e.touches[1].clientX) / 2;
      const my = (e.touches[0].clientY + e.touches[1].clientY) / 2;
      const r = stage.getBoundingClientRect();
      pinchStart = { d: dist(e.touches), zoom, anchor: getAnchor(mx, my), originX: mx - r.left, originY: my - r.top };
    }
  };
  const onTouchMove = (e) => {
    if (pinchStart?.d && e.touches.length === 2) {
      const ratio = clampZoom(pinchStart.zoom * (dist(e.touches) / pinchStart.d)) / pinchStart.zoom;
      stage.style.transformOrigin = `${pinchStart.originX}px ${pinchStart.originY}px`;
      stage.style.transform = `scale(${ratio})`;
      pinchStart.pending = pinchStart.zoom * ratio;
    }
  };
  const onTouchEnd = (e) => {
    if (pinchStart) {
      if (e.touches.length < 2) {
        const { pending: next, anchor } = pinchStart;
        pinchStart = null;
        if (next) setZoom(next, anchor);
        else stage.style.transform = '';
      }
    }
  };
  content.addEventListener('touchstart', onTouchStart, { passive: true });
  content.addEventListener('touchmove', onTouchMove, { passive: true });
  content.addEventListener('touchend', onTouchEnd, { passive: true });
  content.addEventListener('touchcancel', onTouchEnd, { passive: true });

  const onWheel = (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    setZoom(zoom * Math.exp(-e.deltaY * 0.01), getAnchor(e.clientX, e.clientY));
  };
  content.addEventListener('wheel', onWheel, { passive: false });

  let resizeTimer = null;
  const onResize = () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => relayout(getAnchor()), 250); };
  window.addEventListener('resize', onResize);

  const removeKeys = addViewerKeys((e) => {
    if (e.key === 'PageDown' || e.key === 'PageUp') {
      e.preventDefault();
      content.scrollBy(0, content.clientHeight * (e.key === 'PageDown' ? 0.9 : -0.9));
    }
    else if (e.key === '+' || e.key === '=') setZoom(zoom + ZOOM_STEP);
    else if (e.key === '-') setZoom(zoom - ZOOM_STEP);
    else if (e.key === '0') setZoom(1);
  });

  viewerCleanup = () => {
    closed = true;
    observer.disconnect();
    for (const page of pages) discardPage(page);
    clearTimeout(resizeTimer);
    window.removeEventListener('resize', onResize);
    content.removeEventListener('touchstart', onTouchStart);
    content.removeEventListener('touchmove', onTouchMove);
    content.removeEventListener('touchend', onTouchEnd);
    content.removeEventListener('touchcancel', onTouchEnd);
    content.removeEventListener('wheel', onWheel);
    content.classList.remove('pdf-mode');
    removeKeys();
    pdf.destroy();
  };

  for (const page of pages) {
    sizePage(page);
    observer.observe(page.element);
  }
  updateUi();
}

function openImageViewer(content, toolbar, fileMeta) {
  const image = document.createElement('img');
  image.alt = fileMeta.name;
  image.src = currentPreviewUrl;
  content.appendChild(image);

  let zoom = 1;
  let fitWidth = 0;
  const zoomOutBtn = viewerButton('−', 'Zoom arrière', () => setZoom(zoom - ZOOM_STEP));
  const zoomLabel = viewerButton('100 %', 'Ajuster à l’écran', () => setZoom(1));
  const zoomInBtn = viewerButton('+', 'Zoom avant', () => setZoom(zoom + ZOOM_STEP));
  toolbar.replaceChildren(zoomOutBtn, zoomLabel, zoomInBtn);

  function setZoom(z) {
    zoom = clampZoom(z);
    if (!fitWidth) fitWidth = image.getBoundingClientRect().width;
    if (zoom === 1) {
      image.classList.remove('zoomed');
      image.style.width = '';
    } else {
      image.classList.add('zoomed');
      image.style.width = `${fitWidth * zoom}px`;
    }
    zoomLabel.textContent = `${Math.round(zoom * 100)} %`;
    zoomOutBtn.disabled = zoom <= ZOOM_MIN;
    zoomInBtn.disabled = zoom >= ZOOM_MAX;
  }

  const removeKeys = addViewerKeys((e) => {
    if (e.key === '+' || e.key === '=') setZoom(zoom + ZOOM_STEP);
    else if (e.key === '-') setZoom(zoom - ZOOM_STEP);
    else if (e.key === '0') setZoom(1);
  });
  viewerCleanup = removeKeys;
}

function openMediaViewer(content, toolbar, fileMeta, mime) {
  const isVideo = mime.startsWith('video/');
  const media = document.createElement(isVideo ? 'video' : 'audio');
  media.controls = true;
  media.preload = 'metadata';
  media.src = currentPreviewUrl;
  if (isVideo) {
    media.playsInline = true;
    content.appendChild(media);
  } else {
    const card = document.createElement('div');
    card.className = 'audio-card';
    const icon = document.createElement('div');
    icon.className = 'audio-card-icon';
    icon.textContent = '🎵';
    const name = document.createElement('div');
    name.className = 'audio-card-name';
    name.textContent = fileMeta.name;
    card.append(icon, name, media);
    content.appendChild(card);
  }

  const speeds = [0.5, 0.75, 1, 1.25, 1.5, 2];
  const speedSelect = document.createElement('select');
  speedSelect.className = 'viewer-speed';
  speedSelect.setAttribute('aria-label', 'Vitesse de lecture');
  speeds.forEach((s) => {
    const opt = document.createElement('option');
    opt.value = String(s);
    opt.textContent = `${s}×`;
    opt.selected = s === 1;
    speedSelect.appendChild(opt);
  });
  speedSelect.onchange = () => { media.playbackRate = parseFloat(speedSelect.value); };
  const seek = (delta) => { media.currentTime = Math.max(0, Math.min(media.duration || Infinity, media.currentTime + delta)); };
  toolbar.replaceChildren(
    viewerButton('⏪ 10 s', 'Reculer de 10 secondes', () => seek(-10)),
    viewerButton('10 s ⏩', 'Avancer de 10 secondes', () => seek(10)),
    speedSelect
  );

  const removeKeys = addViewerKeys((e) => {
    if (e.key === ' ') { e.preventDefault(); if (media.paused) media.play(); else media.pause(); }
    else if (e.key === 'ArrowRight') seek(10);
    else if (e.key === 'ArrowLeft') seek(-10);
  });
  viewerCleanup = () => {
    removeKeys();
    media.pause();
    media.removeAttribute('src');
    media.load();
  };
}

async function openFileViewer(fileMeta, mime, decBuffer) {
  const modal = document.getElementById('file-viewer-modal');
  const title = document.getElementById('file-viewer-title');
  const content = document.getElementById('file-viewer-content');
  const toolbar = document.getElementById('file-viewer-toolbar');
  if (!modal || !title || !content || !toolbar || !currentPreviewUrl) return;

  const requestId = ++viewerRequestId;
  if (viewerCleanup) { viewerCleanup(); viewerCleanup = null; }
  title.textContent = fileMeta.name;
  content.replaceChildren();
  toolbar.replaceChildren();
  modal.classList.remove('hidden');

  if (mime === 'application/pdf') {
    try {
      await openPdfViewer(content, toolbar, decBuffer, () => requestId === viewerRequestId, fileMeta);
    } catch (_) {
      if (requestId !== viewerRequestId) return;
      if (viewerCleanup) { viewerCleanup(); viewerCleanup = null; }
      content.replaceChildren();
      toolbar.replaceChildren();
      const frame = document.createElement('iframe');
      frame.src = currentPreviewUrl;
      frame.title = fileMeta.name;
      content.appendChild(frame);
    }
  } else if (mime.startsWith('image/')) {
    openImageViewer(content, toolbar, fileMeta);
  } else if (mime.startsWith('video/') || mime.startsWith('audio/')) {
    openMediaViewer(content, toolbar, fileMeta, mime);
  } else if (mime.startsWith('text/')) {
    const text = document.createElement('pre');
    text.textContent = new TextDecoder().decode(decBuffer);
    content.appendChild(text);
  } else {
    const message = document.createElement('p');
    message.textContent = 'Ce format ne peut pas être visualisé dans l’application.';
    content.appendChild(message);
  }
}

const normalizeStr = (str) =>
  (str || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

// Aperçu d'un document hors fiche (import en cours, classement) : URL propre à la visionneuse,
// révoquée à sa fermeture ; l'URL de la fiche ouverte dessous (le cas échéant) est restaurée.
function releaseTransientPreview() {
  if (!transientPreview) return;
  const { url, previous } = transientPreview;
  transientPreview = null;
  revokeBlobUrl(url);
  if (currentPreviewUrl === url) currentPreviewUrl = previous;
}

async function previewBuffer(fileMeta, mime, buffer) {
  releaseTransientPreview();
  const url = createBlobUrl(new Blob([buffer], { type: mime }));
  transientPreview = { url, previous: currentPreviewUrl };
  currentPreviewUrl = url;
  await openFileViewer(fileMeta, mime, buffer);
}

// Fichier local pas encore (ou en cours d'être) enregistré : lecture directe, sans passer par le coffre
async function previewLocalFile(file) {
  try {
    const mime = inferMimeType({ name: file.name, type: file.type });
    await previewBuffer({ name: file.name, localPreview: true }, mime, await file.arrayBuffer());
  } catch (err) {
    document.getElementById('vault-status').textContent = 'Aperçu impossible : ' + err.message;
  }
}

async function previewVaultFile(fileMeta) {
  const status = document.getElementById('vault-status');
  try {
    showLoadingOverlay(`Déchiffrement de ${fileMeta.name}...`);
    const buffer = await downloadDecryptedFile(fileMeta.id, fileMeta);
    hideLoadingOverlay();
    await previewBuffer(fileMeta, inferMimeType(fileMeta), buffer);
  } catch (err) {
    status.textContent = 'Aperçu impossible : ' + err.message;
  } finally {
    hideLoadingOverlay();
  }
}

const parseTagsInput = (rawStr) => {
  const seen = new Set();
  return (rawStr || '')
    .split(',')
    .map(t => t.trim().replace(/^#+/, ''))
    .filter(t => {
      const key = normalizeStr(t);
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
};

function formatFileSize(bytes) {
  if (!bytes) return '0 Ko';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' Ko';
  return (bytes / (1024 * 1024)).toFixed(2) + ' Mo';
}

const EXTENSION_MIME_TYPES = {
  pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
  txt: 'text/plain',
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', ogv: 'video/ogg', mkv: 'video/x-matroska', '3gp': 'video/3gpp',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', flac: 'audio/flac'
};

function inferMimeType(fileMeta) {
  if (fileMeta.type) return fileMeta.type;
  const ext = (fileMeta.name || '').toLowerCase().split('.').pop();
  return EXTENSION_MIME_TYPES[ext] || 'application/octet-stream';
}

// Les lectures/écritures de l'index sont sérialisées ; un rechargement ne remplace jamais vaultData pendant une écriture,
// un envoi ou une indexation (sinon une entrée en cours d'enregistrement serait perdue).
let vaultOpChain = Promise.resolve();
let pendingSaves = 0;
const queueVaultOp = (fn) => {
  const run = vaultOpChain.then(fn, fn);
  vaultOpChain = run.catch(() => {});
  return run;
};
const vaultBusy = () => pendingSaves > 0 || hasActiveUploads() || isOcrIndexing;

async function loadVault({ ifIdle = false } = {}) {
  if (ifIdle && vaultBusy()) return false;
  return queueVaultOp(async () => {
    if (ifIdle && vaultBusy()) return false;
    const raw = await readEncryptedJson('index.json.enc', { folders: [], files: [] });
    if (ifIdle && vaultBusy()) return false;
    applyLoadedVault(raw);
    return true;
  });
}

function applyLoadedVault(raw) {
  if (Array.isArray(raw)) {
    vaultData = { folders: [], files: raw.map(f => ({ ...f, folderId: null, tags: [] })), people: [] };
  } else {
    vaultData = {
      ...raw, // conserve les champs inconnus (versions plus récentes)
      folders: raw.folders || [],
      files: (raw.files || []).map(f => ({ ...f, tags: Array.isArray(f.tags) ? f.tags : [] })),
      people: Array.isArray(raw.people) ? raw.people : []
    };
  }
  // Champs ajoutés après coup : absents = valeurs par défaut
  vaultData.settings = normalizeSharedSettings(vaultData.settings);
  vaultData.devices = normalizeDevices(vaultData.devices);
  vaultData.links = normalizeLinks(vaultData.links);
  rebuildLinkIndex();
  // Premier chargement : personnes par défaut (enregistrées avec la prochaine sauvegarde de l'index)
  if (vaultData.people.length === 0) vaultData.people = DEFAULT_PEOPLE.map((p) => ({ ...p }));
  syncState.lastSyncAt = Date.now();
  syncState.lastError = null;
  renderPeopleBar();
  renderFolders();
  renderFiles();
  updateOcrIndexButton();
}

async function saveVault() {
  // Évite d'écraser l'index chiffré avec des données vidées par un verrouillage concurrent
  if (!isUnlocked()) throw new Error('Coffre verrouillé');
  pendingSaves++;
  try {
    await queueVaultOp(async () => {
      if (!isUnlocked()) throw new Error('Coffre verrouillé');
      try {
        await writeEncryptedJson('index.json.enc', vaultData);
        syncState.lastSyncAt = Date.now();
        syncState.lastError = null;
      } catch (err) {
        syncState.lastError = err.message;
        throw err;
      }
    });
  } finally {
    pendingSaves--;
  }
  try { await syncExpirySchedule(); } catch (_) {}
}

// --- DÉVERROUILLAGE PAR PIN PC ---
let isPinUnlockInProgress = false;

document.getElementById('pin-login-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (isPinUnlockInProgress) return;
  isPinUnlockInProgress = true;
  const status = document.getElementById('login-status');
  const pinInput = document.getElementById('login-pin-input');
  const controller = new AbortController();
  try {
    showLoadingOverlay('Vérification du code PIN...', { onCancel: () => controller.abort() });
    await unlockWithLocalPin(pinInput.value, (msg) => {
      status.textContent = msg;
      showLoadingOverlay(msg);
    }, { signal: controller.signal });
    status.textContent = 'Chargement du coffre...';
    showLoadingOverlay('Déchiffrement du coffre...', { onCancel: null });
    onVaultUnlocked();
    await loadVault();
    pinInput.value = '';
    status.textContent = '';
    document.getElementById('login-view')?.classList.add('hidden');
    document.getElementById('vault-view')?.classList.remove('hidden');
    runAfterUnlockTasks();
  } catch (err) {
    if (isUnlocked()) lockNow('error', { broadcast: false });
    status.textContent = err?.name === 'AbortError'
      ? 'Déverrouillage annulé.'
      : 'Erreur : ' + err.message;
  } finally {
    isPinUnlockInProgress = false;
    hideLoadingOverlay();
  }
});

// --- DÉVERROUILLAGE PAR EMPREINTE ---
let isBioUnlockInProgress = false;

async function triggerBiometricUnlock({ silentOnFail = false } = {}) {
  if (isBioUnlockInProgress) return;
  isBioUnlockInProgress = true;
  const status = document.getElementById('login-status');
  const controller = new AbortController();
  try {
    showLoadingOverlay('Authentification biométrique...', { onCancel: () => controller.abort() });
    await unlockWithBiometrics((msg) => {
      status.textContent = msg;
      showLoadingOverlay(msg);
    }, { signal: controller.signal });
    status.textContent = 'Chargement du coffre...';
    showLoadingOverlay('Déchiffrement du coffre...', { onCancel: null });
    onVaultUnlocked();
    await loadVault();
    status.textContent = '';
    document.getElementById('login-view')?.classList.add('hidden');
    document.getElementById('vault-view')?.classList.remove('hidden');
    runAfterUnlockTasks();
  } catch (e) {
    if (isUnlocked()) lockNow('error', { broadcast: false });
    if (e?.name === 'AbortError') {
      status.textContent = 'Déverrouillage annulé.';
    } else if (silentOnFail) {
      status.textContent = '';
    } else {
      status.textContent = 'Erreur : ' + e.message;
    }
  } finally {
    isBioUnlockInProgress = false;
    hideLoadingOverlay();
  }
}

document.getElementById('btn-unlock').onclick = () => triggerBiometricUnlock({ silentOnFail: false });

// Sur téléphone (et sans code PIN PC configuré), demander immédiatement l'empreinte à l'ouverture
const isMobileDevice = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
if (isMobileDevice && !hasLocalPinAccount()) {
  const startMobileUnlock = () => triggerBiometricUnlock({ silentOnFail: true });
  if (document.readyState === 'complete') {
    queueMicrotask(startMobileUnlock);
  } else {
    window.addEventListener('DOMContentLoaded', startMobileUnlock, { once: true });
  }
} else {
  prefetchAuthChallenge();
}

// --- VERROUILLAGE (manuel, automatique, autres onglets) ---
const LOCK_MESSAGES = {
  manual: 'Coffre verrouillé.',
  idle: 'Coffre verrouillé après inactivité.',
  background: 'Coffre verrouillé à la mise en arrière-plan.',
  clock: 'Coffre verrouillé : l’horloge de l’appareil a changé.',
  'other-tab': 'Coffre verrouillé depuis un autre onglet.',
  error: 'Coffre verrouillé.'
};
const SYSTEM_PROMPT_GRACE_MS = 120000;
const tabId = crypto.randomUUID?.() || String(Math.random());
const lockChannel = 'BroadcastChannel' in window ? new BroadcastChannel('vault-lock') : null;
let pendingKeyPurge = false;
let keyPurgeDeadline = null;
const KEY_PURGE_MAX_WAIT_MS = 60000;

function isMediaPlaying() {
  return [...document.querySelectorAll('video, audio')].some((m) => !m.paused && !m.ended);
}

function isLockExempt() {
  const otpModal = document.getElementById('otp-modal');
  return isMediaPlaying() || Boolean(otpModal && !otpModal.classList.contains('hidden'));
}

function suspendAutoLock(ms = SYSTEM_PROMPT_GRACE_MS) {
  autoLock.suspend(ms);
}

function setPrivacyCover(on) {
  document.getElementById('privacy-cover')?.classList.toggle('hidden', !on);
}

function showLockWarning(secondsLeft, first) {
  const toast = document.getElementById('autolock-toast');
  const text = document.getElementById('autolock-toast-text');
  const count = document.getElementById('autolock-toast-count');
  if (!toast) return;
  if (first) {
    toast.classList.remove('hidden');
    // Texte statique : annoncé une seule fois, le décompte visuel est masqué aux lecteurs d'écran
    if (text) text.textContent = 'Verrouillage automatique imminent.';
  }
  if (count) count.textContent = `${secondsLeft} s`;
}

function hideLockWarning() {
  document.getElementById('autolock-toast')?.classList.add('hidden');
  const text = document.getElementById('autolock-toast-text');
  if (text) text.textContent = '';
}

const autoLock = createAutoLock({
  getTimeoutMs: () => settings.autoLockMs,
  isBusy: isLockExempt,
  onLock: (reason) => lockNow(reason),
  onCover: setPrivacyCover,
  onWarning: showLockWarning,
  onWarningClear: hideLockWarning
});

function onVaultUnlocked() {
  uiLocked = false;
  pendingKeyPurge = false;
  document.body.classList.remove('vault-locked');
  autoLock.start();
}

// Retire le contenu sensible du DOM (pas seulement un recouvrement)
function purgeSensitiveUi() {
  document.querySelectorAll('canvas').forEach((c) => { c.width = 0; c.height = 0; });
  document.querySelectorAll('video, audio').forEach((m) => {
    m.pause();
    m.removeAttribute('src');
    m.load();
  });
  document.querySelectorAll('img[src^="blob:"]').forEach((img) => img.removeAttribute('src'));

  closeNotifPermModal();
  closeOtpModal();
  closeOtpHistory();
  clearOtpHistory();
  closeDevices();
  closeJoinLink();
  closeSettings();
  closePdfShare();
  closeLinkPicker();
  linkNavStack = [];
  closeOpenModal();
  closeViewNoteModal();
  closeEditNoteModal();
  closeManageEntityModal();
  document.getElementById('edit-file-modal')?.classList.add('hidden');
  dismissQuickFillNotification();
  hideLockWarning();
  document.getElementById('add-menu-dropdown')?.classList.add('hidden');
  blobUrls.forEach((url) => URL.revokeObjectURL(url));
  blobUrls.clear();
  currentPreviewUrl = null;

  document.querySelectorAll('.modal-backdrop input:not([type="file"]):not([type="checkbox"]), .modal-backdrop textarea').forEach((el) => { el.value = ''; });
  [
    'file-list', 'people-bar', 'folders-bar', 'active-filters', 'vault-status', 'file-details-grid', 'preview-container',
    'view-note-secrets', 'view-note-attachments', 'view-note-body', 'view-note-details', 'view-note-banner',
    'note-secrets-editor', 'note-attachments-editor', 'edit-file-suggest', 'edit-file-preview', 'manage-entity-info',
    'edit-file-person', 'edit-file-type', 'edit-file-folder', 'note-person-select', 'note-folder-select',
    'otp-code', 'otp-institution', 'otp-sender', 'otp-account', 'otp-time', 'otp-status', 'quick-fill-toast'
  ].forEach((id) => document.getElementById(id)?.replaceChildren());
  ['open-modal-title', 'file-viewer-title'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.textContent = 'Document';
  });
  const noteTitle = document.getElementById('view-note-title');
  if (noteTitle) noteTitle.textContent = 'CATÉGORIE';
  const searchInput = document.getElementById('search-input');
  if (searchInput) searchInput.value = '';
  window.getSelection?.()?.removeAllRanges();
  document.body.classList.remove('focus-blur');
}

function clearClipboardBestEffort() {
  clipboardJob?.flush();
}

// Efface la clé et les données en mémoire (reporté si un envoi est en cours)
function finishKeyPurge() {
  if (!pendingKeyPurge) return;
  pendingKeyPurge = false;
  lockVaultMemory();
  vaultData = { folders: [], files: [], people: [] };
  linkIndex = new Map();
  otpPushConfig = null;
  displayedOtpCode = '';
  activeFolderId = 'all';
  activePersonId = 'all';
  activeTypeId = 'all';
  searchQuery = '';
  const worker = tesseractWorkerPromise;
  tesseractWorkerPromise = null;
  worker?.then((w) => w.terminate?.()).catch(() => {});
  purgeUploadUi();
  document.getElementById('vault-status')?.replaceChildren();
}

function lockNow(reason = 'manual', { broadcast = true } = {}) {
  autoLock.stop();
  uiLocked = true;
  document.body.classList.add('vault-locked');
  purgeSensitiveUi();
  document.getElementById('vault-view')?.classList.add('hidden');
  document.getElementById('login-view')?.classList.remove('hidden');
  document.getElementById('login-status').textContent = LOCK_MESSAGES[reason] || LOCK_MESSAGES.manual;
  refreshLoginMode();
  clearClipboardBestEffort();
  if (broadcast) lockChannel?.postMessage({ type: 'lock', id: tabId });
  pendingKeyPurge = true;
  // Les noms de fichiers des lignes terminées disparaissent tout de suite ; la clé n'attend la fin des envois que pour une durée bornée
  purgeUploadUi();
  onUploadsIdle(finishKeyPurge);
  clearTimeout(keyPurgeDeadline);
  keyPurgeDeadline = setTimeout(() => {
    if (!pendingKeyPurge) return;
    abortAllUploads();
    finishKeyPurge();
  }, KEY_PURGE_MAX_WAIT_MS);
}

document.getElementById('btn-lock-manual').onclick = () => lockNow('manual');

lockChannel?.addEventListener('message', (e) => {
  if (e.data?.type === 'lock' && e.data.id !== tabId && (!uiLocked || isUnlocked())) lockNow('other-tab', { broadcast: false });
});

['pointerdown', 'keydown', 'wheel', 'scroll', 'touchstart'].forEach((type) => {
  document.addEventListener(type, () => autoLock.activity(), { passive: true, capture: true });
});
setInterval(() => autoLock.tick(), 1000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') autoLock.hidden();
  else autoLock.visible();
});
window.addEventListener('pagehide', () => autoLock.hidden());
window.addEventListener('pageshow', (e) => { if (e.persisted) autoLock.visible(); });
// Le sélecteur de fichiers met la page en arrière-plan sur Android
document.addEventListener('click', (e) => {
  if (e.target instanceof HTMLInputElement && e.target.type === 'file') suspendAutoLock();
}, true);
document.getElementById('btn-autolock-stay')?.addEventListener('click', () => autoLock.keepAlive());

// Option PC : flou quand la fenêtre perd le focus
const hasFinePointer = window.matchMedia?.('(pointer: fine)').matches;
window.addEventListener('blur', () => {
  if (settings.blurOnFocusLoss && hasFinePointer && !uiLocked && document.visibilityState === 'visible') {
    document.body.classList.add('focus-blur');
  }
});
window.addEventListener('focus', () => document.body.classList.remove('focus-blur'));

// --- RÉGLAGES (écran unique ; réglages par appareil en localStorage, réglages partagés dans l'index chiffré) ---
const settingsState = { securityMessage: '' };
const LAST_PUSH_TEST_KEY = 'vault_push_test_v1';
const GRACE_REAUTH_MS = SYSTEM_PROMPT_GRACE_MS;
let settingsPoll = null;
let pushTestWaiter = null;
let versionCache = { current: null, latest: null, checkedAt: 0 };
const startupVersion = fetchVersionInfo();

async function fetchVersionInfo() {
  try {
    const res = await fetch('./version.json', { cache: 'no-store' });
    return res.ok ? await res.json() : {};
  } catch (_) {
    return {};
  }
}

async function reauthenticate() {
  suspendAutoLock(GRACE_REAUTH_MS);
  await verifySensitiveAction();
  autoLock.keepAlive();
}

// Toute baisse de sécurité exige une ré-authentification
async function setDeviceSetting(key, value) {
  const candidate = normalizeDeviceSettings({ ...settings, [key]: value })[key];
  const previous = settings[key];
  if (candidate === previous) return true;
  try {
    if (isSecurityDowngrade(key, previous, candidate)) await reauthenticate();
  } catch (err) {
    settingsState.securityMessage = `Modification annulée : ${err.message}`;
    return false;
  }
  Object.assign(settings, saveDeviceSettings(localStorage, { [key]: value }));
  settingsState.securityMessage = '';
  if (key === 'blurOnFocusLoss' && !settings.blurOnFocusLoss) document.body.classList.remove('focus-blur');
  if (key === 'otpHistoryMinutes') renderOtpHistory();
  autoLock.keepAlive();
  return true;
}

async function setSharedSetting(patch) {
  vaultData.settings = normalizeSharedSettings({ ...vaultData.settings, ...patch });
  await saveVault();
}

function loadLastPushTest() {
  try { return JSON.parse(localStorage.getItem(LAST_PUSH_TEST_KEY)); } catch (_) { return null; }
}

function recordPushTest(result) {
  try { localStorage.setItem(LAST_PUSH_TEST_KEY, JSON.stringify({ at: Date.now(), result })); } catch (_) {}
}

async function getSettingsInfo() {
  const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  let subscribed = false;
  if (supported) {
    try {
      const reg = await navigator.serviceWorker.getRegistration('/vault/');
      subscribed = Boolean(await reg?.pushManager.getSubscription());
    } catch (_) { /* statut inconnu */ }
  }
  let storage = null;
  try {
    const estimate = await navigator.storage?.estimate?.();
    if (estimate) storage = { usage: estimate.usage || 0, quota: estimate.quota || 0 };
  } catch (_) { /* indisponible */ }
  if (!versionCache.current) versionCache.current = await startupVersion;
  if (!versionCache.latest) await refreshLatestVersion();
  const { current, latest } = versionCache;
  return {
    push: { supported, permission: supported ? Notification.permission : 'unsupported', subscribed },
    lastPushTest: loadLastPushTest(),
    storage,
    uploads: uploadSummary(),
    sync: { ...syncState },
    version: current || {},
    updateAvailable: Boolean(current?.commit && latest?.commit && current.commit !== latest.commit),
    ocrStatus: isOcrIndexing ? ocrStatusText : ''
  };
}

async function refreshLatestVersion() {
  versionCache.latest = await fetchVersionInfo();
  versionCache.checkedAt = Date.now();
}

function downloadJson(name, data) {
  const url = createBlobUrl(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  suspendAutoLock(20000);
  a.click();
  a.remove();
  setTimeout(() => revokeBlobUrl(url), 4000);
}

async function showMasterKeyBackup() {
  try {
    await reauthenticate();
    const b64 = await exportRawMasterKeyB64();
    prompt('Copiez cette Clé Maître pour lier un autre appareil ou la sauvegarder :', b64);
    settingsState.securityMessage = '';
  } catch (err) {
    settingsState.securityMessage = `Clé maître non affichée : ${err.message}`;
  }
}

async function runPushTest() {
  const outcome = new Promise((resolve) => {
    pushTestWaiter = resolve;
    setTimeout(() => resolve(false), 8000);
  });
  try {
    await apiCall({ action: 'push-test' });
    const received = await outcome;
    recordPushTest(received ? 'reçu sur cet appareil ✓' : 'envoyé, réception non confirmée');
  } catch (err) {
    if (/Action inconnue/i.test(err.message)) {
      // Serveur non mis à jour : test local de l'affichage des notifications
      try {
        const reg = await ensureServiceWorkerRegistration();
        await reg.showNotification('Test des notifications', { body: 'Notification locale (le serveur ne gère pas encore le test complet).', icon: 'icon-192.png' });
        recordPushTest('serveur pas à jour (déployez le nouveau handler.js) — notification locale seulement');
      } catch (localErr) {
        recordPushTest(`échec : ${localErr.message}`);
      }
    } else {
      recordPushTest(`échec : ${err.message}`);
    }
  } finally {
    pushTestWaiter = null;
  }
}

navigator.serviceWorker?.addEventListener('message', (event) => {
  if (event.data?.type === 'VAULT_PUSH_TEST_OK') pushTestWaiter?.(true);
});

const settingsContext = {
  device: settings,
  state: settingsState,
  getShared: () => vaultData.settings || normalizeSharedSettings(),
  setShared: setSharedSetting,
  setDevice: setDeviceSetting,
  getFiles: () => vaultData.files,
  getInfo: getSettingsInfo,
  isOcrEligible,
  typeOf: getItemTypeId,
  typeMeta: (id) => TYPE_BY_ID[id] || { icon: '📎', label: id },
  hasLocalPin: hasLocalPinAccount,
  getLinkStats: () => ({ total: (vaultData.links || []).length, orphans: orphanLinkCount() }),
  actions: {
    cleanOrphanLinks: cleanOrphanLinks,
    openDevices: () => openDevices(),
    openJoinLink,
    showMasterKey: showMasterKeyBackup,
    changePin: async () => {
      try {
        suspendAutoLock(GRACE_REAUTH_MS);
        const oldPin = prompt('Code PIN / mot de passe actuel :');
        if (!oldPin) return;
        const newPin = prompt('Nouveau code PIN / mot de passe (4 caractères minimum) :');
        if (!newPin) return;
        await changeLocalPin(oldPin, newPin);
        settingsState.securityMessage = 'Code PIN modifié.';
      } catch (err) {
        settingsState.securityMessage = `Code PIN inchangé : ${err.message}`;
      }
    },
    activatePush: async () => { await activateOtpPush(); },
    testPush: runPushTest,
    ocrContinue: () => { runOcrIndexing('continue'); },
    ocrRebuild: () => {
      if (confirm('Reconstruire l’index de recherche ? Tous les documents seront déchiffrés et analysés à nouveau.')) runOcrIndexing('rebuild');
    },
    showInterrupted: () => { closeSettings(); showInterruptedUploads(); },
    syncNow: async () => {
      try { await loadVault({ ifIdle: true }); } catch (err) { syncState.lastError = err.message; }
    },
    checkUpdate: refreshLatestVersion,
    reload: () => location.reload(),
    exportIndex: async () => {
      try {
        await reauthenticate();
        downloadJson(`vault-index-${new Date().toISOString().slice(0, 10)}.json`, exportableIndex(vaultData));
        settingsState.securityMessage = 'Index exporté (sans secrets).';
      } catch (err) {
        settingsState.securityMessage = `Export annulé : ${err.message}`;
      }
    }
  }
};

function renderSettingsNow() {
  return renderSettings(document.getElementById('settings-body'), settingsContext);
}

function openSettings() {
  document.getElementById('settings-modal').classList.remove('hidden');
  renderSettingsNow();
  clearInterval(settingsPoll);
  // Suivi de l'indexation et des envois sans recharger toute la page
  settingsPoll = setInterval(() => {
    const open = !document.getElementById('settings-modal').classList.contains('hidden');
    const modalBusy = document.getElementById('devices-modal') && !document.getElementById('devices-modal').classList.contains('hidden');
    if (open && !modalBusy && (isOcrIndexing || hasActiveUploads())) renderSettingsNow();
  }, 2000);
}

function closeSettings() {
  clearInterval(settingsPoll);
  settingsPoll = null;
  document.getElementById('settings-modal')?.classList.add('hidden');
  document.getElementById('settings-body')?.replaceChildren();
  settingsState.securityMessage = '';
}

document.getElementById('btn-open-settings')?.addEventListener('click', openSettings);
document.getElementById('btn-close-settings')?.addEventListener('click', closeSettings);

// --- APPAREILS AUTORISÉS ---
async function registerCurrentDevice() {
  const current = getCurrentDevice();
  if (!current || !isUnlocked()) return;
  const fingerprint = await deviceFingerprint(current.id);
  vaultData.devices = touchDevice(vaultData.devices, current, fingerprint);
  await saveVault();
}

let cachedServerDeviceIds = null;

async function renderDevices(serverDevices = cachedServerDeviceIds) {
  const list = document.getElementById('devices-list');
  if (!list) return;
  const current = getCurrentDevice();
  const known = normalizeDevices(vaultData.devices);
  const byId = new Map(known.map((d) => [d.id, d]));
  let merged = known;
  if (Array.isArray(serverDevices)) {
    const serverSet = new Set(serverDevices.map((d) => d.id));
    merged = [
      ...known.filter((d) => serverSet.has(d.id)),
      ...(await Promise.all(serverDevices
        .filter((d) => !byId.has(d.id))
        .map(async (d) => ({
          id: d.id,
          name: 'Appareil autorisé (non encore connecté)',
          kind: 'mobile',
          fingerprint: await deviceFingerprint(d.id),
          lastAccess: 0,
          serverOnly: true
        }))))
    ];
  }
  list.replaceChildren();
  if (merged.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'otp-history-empty';
    empty.textContent = 'Aucun appareil autorisé pour l’instant.';
    list.appendChild(empty);
    return;
  }
  merged.forEach((device) => {
    const isCurrent = current?.id === device.id;
    const item = document.createElement('div');
    item.className = 'otp-history-item';
    const head = document.createElement('div');
    head.className = 'otp-history-head';
    const name = document.createElement('span');
    name.textContent = `${device.serverOnly ? '🔑' : (device.kind === 'mobile' ? '📱' : '💻')} ${device.name}${isCurrent ? ' (cet appareil)' : ''}`;
    head.appendChild(name);
    const meta = document.createElement('div');
    meta.className = 'otp-history-meta';
    meta.textContent = `Empreinte ${device.fingerprint || '—'}${device.lastAccess ? ` · dernier accès ${new Date(device.lastAccess).toLocaleString('fr-FR')}` : ''}`;
    const actions = document.createElement('div');
    actions.className = 'otp-history-actions';
    if (!device.serverOnly) {
      const rename = document.createElement('button');
      rename.type = 'button';
      rename.className = 'icon-btn';
      rename.textContent = 'Renommer';
      rename.onclick = async () => {
        suspendAutoLock();
        const next = prompt('Nom de l’appareil :', device.name);
        if (!next) return;
        vaultData.devices = renameDevice(vaultData.devices, device.id, next);
        await saveVault();
        renderDevices();
      };
      actions.appendChild(rename);
    }
    const revoke = document.createElement('button');
    revoke.type = 'button';
    revoke.className = 'icon-btn danger';
    revoke.textContent = 'Révoquer';
    revoke.disabled = isCurrent;
    revoke.title = isCurrent ? 'Vous ne pouvez pas révoquer l’appareil que vous utilisez' : '';
    revoke.onclick = () => revokeDevice(device);
    actions.appendChild(revoke);
    item.append(head, meta, actions);
    list.appendChild(item);
  });
}

async function revokeDevice(device) {
  const result = document.getElementById('devices-revoke-result');
  if (!confirm(`Révoquer « ${device.name} » (${device.fingerprint || device.id}) ? Cet appareil ne pourra plus déverrouiller le coffre.`)) return;
  try {
    await reauthenticate();
    await revokeDeviceBackend(device.id);
    if (device.kind === 'mobile') await deleteDeviceKey(device.id).catch(() => {});
    vaultData.devices = removeDevice(vaultData.devices, device.id);
    if (Array.isArray(cachedServerDeviceIds)) {
      cachedServerDeviceIds = cachedServerDeviceIds.filter((d) => d.id !== device.id);
    }
    await saveVault();
    await renderDevices();
    result.textContent = `« ${device.name} » révoqué et retiré du serveur.`;
  } catch (err) {
    result.textContent = `Révocation impossible : ${err.message}`;
  }
}

async function openDevices() {
  const result = document.getElementById('devices-revoke-result');
  result.textContent = 'Chargement des autorisations…';
  document.getElementById('devices-modal').classList.remove('hidden');
  cachedServerDeviceIds = await listAuthorizedDevices().catch(() => null);
  result.textContent = cachedServerDeviceIds ? '' : 'Liste serveur indisponible : affichage local uniquement.';
  await renderDevices();
}

function closeDevices() {
  document.getElementById('devices-modal')?.classList.add('hidden');
  document.getElementById('devices-list')?.replaceChildren();
  document.getElementById('devices-revoke-result').textContent = '';
}

document.getElementById('btn-close-devices')?.addEventListener('click', closeDevices);

document.getElementById('btn-device-enroll')?.addEventListener('click', async () => {
  const input = document.getElementById('device-enroll-input');
  const result = document.getElementById('devices-revoke-result');
  try {
    const parsed = JSON.parse(input.value.trim());
    const check = validateUserEntry(parsed);
    if (!check.ok) throw new Error(check.errors.join(' '));
    await enrollDeviceEntry(parsed);
    input.value = '';
    cachedServerDeviceIds = await listAuthorizedDevices().catch(() => cachedServerDeviceIds);
    await renderDevices();
    result.textContent = '✔ Appareil autorisé sur le serveur.';
  } catch (err) {
    result.textContent = `Autorisation impossible : ${err.message}`;
  }
});

document.getElementById('btn-devices-join-link')?.addEventListener('click', () => {
  closeDevices();
  openJoinLink();
});

// --- LIEN POUR LIER UN AUTRE APPAREIL (génération) ---
let joinLinkTimer = null;
let joinLinkCurrent = null;

function closeJoinLink() {
  clearInterval(joinLinkTimer);
  joinLinkTimer = null;
  joinLinkCurrent = null;
  document.getElementById('join-link-modal')?.classList.add('hidden');
  ['join-link-qr', 'join-link-code'].forEach((id) => document.getElementById(id)?.replaceChildren());
  const url = document.getElementById('join-link-url');
  if (url) url.value = '';
  ['join-link-remaining', 'join-link-status'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.textContent = '';
  });
}

function expireJoinLink() {
  clearInterval(joinLinkTimer);
  joinLinkTimer = null;
  joinLinkCurrent = null;
  document.getElementById('join-link-url').value = '';
  ['join-link-qr', 'join-link-code'].forEach((id) => document.getElementById(id)?.replaceChildren());
  document.getElementById('join-link-remaining').textContent = 'expiré';
  document.getElementById('join-link-status').textContent = 'Lien expiré. Cliquez sur « Nouveau lien » pour en générer un autre.';
}

async function renderJoinLink() {
  const status = document.getElementById('join-link-status');
  const remaining = document.getElementById('join-link-remaining');
  status.textContent = 'Chiffrement du lien…';
  const code = generateJoinCode();
  const enrollToken = await requestEnrollToken().catch(() => null);
  const { payload, expiresAt } = await createJoinPayload(await exportRawMasterKeyB64(), code, { enrollToken });
  const link = buildJoinLink(location.origin + location.pathname, payload);
  const qrLink = buildJoinQrLink(location.origin + location.pathname, payload, code);
  joinLinkCurrent = { link, expiresAt };

  document.getElementById('join-link-url').value = link;
  document.getElementById('join-link-code').textContent = formatJoinCode(code);
  document.getElementById('btn-join-share').classList.toggle('hidden', !navigator.share);
  const qrBox = document.getElementById('join-link-qr');
  try {
    const qr = qrcode(0, 'M');
    qr.addData(qrLink);
    qr.make();
    qrBox.innerHTML = qr.createSvgTag({ scalable: true, margin: 0, cellSize: 4 });
  } catch (_) {
    qrBox.textContent = 'QR code indisponible : copiez le lien.';
  }

  const tick = () => {
    const left = expiresAt - Date.now();
    if (left <= 0) { expireJoinLink(); return; }
    remaining.textContent = `expire dans ${Math.floor(left / 60000)}:${String(Math.floor(left / 1000) % 60).padStart(2, '0')}`;
  };
  clearInterval(joinLinkTimer);
  tick();
  joinLinkTimer = setInterval(tick, 1000);
  status.textContent = '';
}

async function openJoinLink() {
  try {
    await reauthenticate();
    document.getElementById('join-link-modal').classList.remove('hidden');
    await renderJoinLink();
    settingsState.securityMessage = '';
  } catch (err) {
    closeJoinLink();
    settingsState.securityMessage = `Lien non généré : ${err.message}`;
  }
}

document.getElementById('btn-close-join-link')?.addEventListener('click', closeJoinLink);
document.getElementById('btn-join-regenerate')?.addEventListener('click', () => {
  renderJoinLink().catch((err) => {
    closeJoinLink();
    settingsState.securityMessage = `Lien non généré : ${err.message}`;
  });
});
document.getElementById('btn-join-copy')?.addEventListener('click', async (e) => {
  if (!joinLinkCurrent) return;
  const ok = await copyToClipboard(joinLinkCurrent.link, e.currentTarget, 'Copié ✓');
  document.getElementById('join-link-status').textContent = ok ? 'Lien copié (effacé du presse-papiers selon vos réglages).' : 'Copie impossible : sélectionnez le lien manuellement.';
});
document.getElementById('btn-join-share')?.addEventListener('click', async () => {
  if (!joinLinkCurrent) return;
  try {
    suspendAutoLock();
    await navigator.share({ title: 'Lier un appareil au coffre', url: joinLinkCurrent.link });
  } catch (err) {
    if (err.name !== 'AbortError') document.getElementById('join-link-status').textContent = 'Partage impossible : copiez le lien.';
  }
});

// --- RECHERCHE ---
document.getElementById('search-input').oninput = (e) => {
  searchQuery = e.target.value;
  renderFiles();
};

// --- DOSSIERS ---
function renderFolders() {
  const bar = document.getElementById('folders-bar');
  if (!bar) return;
  bar.innerHTML = '';

  const addPill = (id, label, editable = false) => {
    const pill = document.createElement('div');
    pill.className = 'pill' + (activeFolderId === id ? ' active' : '');
    const span = document.createElement('span');
    span.textContent = label;
    pill.appendChild(span);

    pill.onclick = () => {
      activeFolderId = id;
      renderFolders();
      renderFiles();
    };

    if (editable) {
      const editBtn = document.createElement('span');
      editBtn.className = 'pill-edit';
      editBtn.innerHTML = ICON_EDIT_SMALL_SVG;
      editBtn.style.display = 'inline-flex';
      editBtn.style.alignItems = 'center';
      editBtn.onclick = async (e) => {
        e.stopPropagation();
        await editOrDeleteFolder(id);
      };
      pill.appendChild(editBtn);
    }

    bar.appendChild(pill);
  };

  addPill('all', 'Tous');
  vaultData.folders.forEach((folder) => addPill(folder.id, '📁 ' + folder.name, true));

  const newBtn = document.createElement('button');
  newBtn.className = 'pill';
  newBtn.style.borderStyle = 'dashed';
  newBtn.textContent = '+ Dossier';
  newBtn.onclick = createFolder;
  bar.appendChild(newBtn);

  if (vaultData.folders.length === 0) {
    const suggestBtn = document.createElement('button');
    suggestBtn.className = 'pill';
    suggestBtn.style.borderStyle = 'dashed';
    suggestBtn.textContent = '✨ Dossiers conseillés';
    suggestBtn.title = `Crée : ${DEFAULT_FOLDER_NAMES.join(', ')}`;
    suggestBtn.onclick = createSuggestedFolders;
    bar.appendChild(suggestBtn);
  }
}

// --- PERSONNES (Moi, Elle, Enfants, Foyer… modifiables) ---
const getPerson = (id) => vaultData.people.find((p) => p.id === id) || null;
const personLabel = (id) => getPerson(id)?.name || '';

function defaultPersonForNew() {
  if (getPerson(activePersonId)) return activePersonId;
  return getPerson(HOUSEHOLD_ID) ? HOUSEHOLD_ID : null;
}

const unassignedCount = () => vaultData.files.filter((f) => !getPerson(f.personId)).length;

function renderPeopleBar() {
  const bar = document.getElementById('people-bar');
  if (!bar) return;
  bar.innerHTML = '';

  const addPill = (id, label, editable = false) => {
    const pill = document.createElement('div');
    pill.className = 'pill person-pill' + (activePersonId === id ? ' active' : '');
    const span = document.createElement('span');
    span.textContent = label;
    pill.appendChild(span);
    pill.onclick = () => {
      activePersonId = (activePersonId === id && id !== 'all') ? 'all' : id;
      renderPeopleBar();
      renderFiles();
    };
    if (editable) {
      const editBtn = document.createElement('span');
      editBtn.className = 'pill-edit';
      editBtn.innerHTML = ICON_EDIT_SMALL_SVG;
      editBtn.style.display = 'inline-flex';
      editBtn.style.alignItems = 'center';
      editBtn.onclick = async (e) => {
        e.stopPropagation();
        await editOrDeletePerson(id);
      };
      pill.appendChild(editBtn);
    }
    bar.appendChild(pill);
  };

  addPill('all', '👥 Tout le monde');
  vaultData.people.forEach((p) => addPill(p.id, '👤 ' + p.name, true));
  const pending = unassignedCount();
  if (pending > 0) addPill('unassigned', `❔ À attribuer (${pending})`);

  const newBtn = document.createElement('button');
  newBtn.className = 'pill';
  newBtn.style.borderStyle = 'dashed';
  newBtn.textContent = '+ Personne';
  newBtn.onclick = createPerson;
  bar.appendChild(newBtn);
}

async function createPerson() {
  const name = prompt('Prénom ou nom de la personne :');
  if (!name || !name.trim()) return;
  const status = document.getElementById('vault-status');
  try {
    vaultData.people.push({ id: crypto.randomUUID(), name: name.trim() });
    await saveVault();
    renderPeopleBar();
  } catch (e) {
    status.textContent = 'Erreur : ' + e.message;
  }
}

async function editOrDeletePerson(personId) {
  openManageEntityModal('person', personId);
}

async function createSuggestedFolders() {
  const existing = new Set(vaultData.folders.map((f) => normalizeStr(f.name)));
  DEFAULT_FOLDER_NAMES.forEach((name) => {
    if (!existing.has(normalizeStr(name))) vaultData.folders.push({ id: crypto.randomUUID(), name });
  });
  try {
    await saveVault();
    renderFolders();
    renderFiles();
  } catch (e) {
    document.getElementById('vault-status').textContent = 'Erreur : ' + e.message;
  }
}

// Retourne le dossier du même nom (sans tenir compte des accents/majuscules) ou le crée
async function ensureFolder(name) {
  let folder = vaultData.folders.find((f) => normalizeStr(f.name) === normalizeStr(name));
  if (folder) return folder;
  folder = { id: crypto.randomUUID(), name };
  vaultData.folders.push(folder);
  try {
    await saveVault();
  } catch (err) {
    vaultData.folders = vaultData.folders.filter((f) => f !== folder);
    throw err;
  }
  renderFolders();
  return folder;
}

// Type de document détecté (mis en cache tant que le nom / le texte OCR ne changent pas)
const typeCache = new WeakMap();
function getItemTypeId(item) {
  const sig = `${item.name}|${item.docType || ''}|${item.templateId || ''}|${item.kind || ''}|${(item.ocrText || '').length}`;
  const cached = typeCache.get(item);
  if (cached && cached.sig === sig) return cached.type;
  const type = detectDocType(item);
  typeCache.set(item, { sig, type });
  return type;
}

async function createFolder() {
  const name = prompt('Nom du nouveau dossier :');
  if (!name || !name.trim()) return;
  const status = document.getElementById('vault-status');
  try {
    status.textContent = 'Création du dossier...';
    const newFolder = { id: crypto.randomUUID(), name: name.trim() };
    vaultData.folders.push(newFolder);
    await saveVault();
    activeFolderId = newFolder.id;
    renderFolders();
    renderFiles();
    status.textContent = '';
  } catch (e) {
    status.textContent = 'Erreur : ' + e.message;
  }
}

async function editOrDeleteFolder(folderId) {
  openManageEntityModal('folder', folderId);
}

// --- GÉRER UNE PERSONNE / UN DOSSIER : renommer ou supprimer (les documents ne sont jamais supprimés) ---
let manageEntity = null;

function closeManageEntityModal() {
  document.getElementById('manage-entity-modal')?.classList.add('hidden');
  manageEntity = null;
}

function openManageEntityModal(kind, id) {
  const isPerson = kind === 'person';
  const entity = isPerson ? getPerson(id) : vaultData.folders.find((f) => f.id === id);
  if (!entity) return;
  manageEntity = { kind, id };

  const count = vaultData.files.filter((f) => (isPerson ? f.personId : f.folderId) === id).length;
  const noun = isPerson ? 'cette personne' : 'ce dossier';
  document.getElementById('manage-entity-title').textContent = isPerson ? '👤 Gérer la personne' : '📁 Gérer le dossier';
  document.getElementById('manage-entity-label').textContent = `Nom ${isPerson ? 'de la personne' : 'du dossier'}`;
  document.getElementById('manage-entity-name').value = entity.name;
  document.getElementById('manage-entity-info').textContent = count === 0
    ? `Aucun document n’est rattaché à ${noun}.`
    : `${count} document${count > 1 ? 's' : ''} rattaché${count > 1 ? 's' : ''} : ${count > 1 ? 'ils ne seront' : 'il ne sera'} pas supprimé${count > 1 ? 's' : ''} si vous supprimez ${noun} (${isPerson ? 'ils passeront en « À attribuer »' : 'ils redeviendront « Non classé »'}).`;
  document.getElementById('manage-entity-modal')?.classList.remove('hidden');
  document.getElementById('manage-entity-name')?.focus();
}

async function saveManagedEntityName() {
  if (!manageEntity) return;
  const { kind, id } = manageEntity;
  const name = document.getElementById('manage-entity-name').value.trim();
  if (!name) { document.getElementById('manage-entity-name').focus(); return; }
  const entity = kind === 'person' ? getPerson(id) : vaultData.folders.find((f) => f.id === id);
  if (!entity) return;
  const status = document.getElementById('vault-status');
  try {
    entity.name = name;
    closeManageEntityModal();
    await saveVault();
    if (kind === 'person') renderPeopleBar(); else renderFolders();
    renderFiles();
  } catch (e) {
    status.textContent = 'Erreur : ' + e.message;
  }
}

async function deleteManagedEntity() {
  if (!manageEntity) return;
  const { kind, id } = manageEntity;
  const isPerson = kind === 'person';
  const entity = isPerson ? getPerson(id) : vaultData.folders.find((f) => f.id === id);
  if (!entity) return;
  const count = vaultData.files.filter((f) => (isPerson ? f.personId : f.folderId) === id).length;
  const consequence = count === 0
    ? ''
    : `\n\n${count} document${count > 1 ? 's' : ''} ${count > 1 ? 'seront conservés' : 'sera conservé'} (${isPerson ? 'à attribuer' : 'non classé'}).`;
  if (!confirm(`Supprimer ${isPerson ? 'la personne' : 'le dossier'} « ${entity.name} » ?${consequence}`)) return;

  const status = document.getElementById('vault-status');
  try {
    if (!isPerson) {
      status.textContent = 'Confirmation requise pour supprimer le dossier...';
      await verifySensitiveAction();
    }
    closeManageEntityModal();
    if (isPerson) {
      vaultData.people = vaultData.people.filter((p) => p.id !== id);
      vaultData.files.forEach((f) => { if (f.personId === id) delete f.personId; });
      if (activePersonId === id) activePersonId = 'all';
    } else {
      vaultData.folders = vaultData.folders.filter((f) => f.id !== id);
      vaultData.files.forEach((f) => { if (f.folderId === id) f.folderId = null; });
      if (activeFolderId === id) activeFolderId = 'all';
    }
    status.textContent = 'Enregistrement...';
    await saveVault();
    renderPeopleBar();
    renderFolders();
    renderFiles();
    status.textContent = `${isPerson ? 'Personne' : 'Dossier'} supprimé${isPerson ? 'e' : ''}.`;
  } catch (e) {
    status.textContent = 'Erreur : ' + e.message;
  }
}

document.getElementById('btn-close-manage-entity')?.addEventListener('click', closeManageEntityModal);
document.getElementById('btn-manage-entity-save')?.addEventListener('click', saveManagedEntityName);
document.getElementById('btn-manage-entity-delete')?.addEventListener('click', deleteManagedEntity);
document.getElementById('manage-entity-name')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); saveManagedEntityName(); }
});
document.getElementById('manage-entity-modal')?.addEventListener('click', (e) => {
  if (e.target === e.currentTarget) closeManageEntityModal();
});

// --- FICHIERS & NOTES CHIFFRÉES ---
function getFileIcon(mime, item) {
  if (item?.kind === 'note') {
    if (item.templateId) {
      const tpl = NOTE_TEMPLATES.find(t => t.id === item.templateId);
      if (tpl && tpl.icon) return tpl.icon;
    }
    return (item.secrets && item.secrets.length > 0) ? '🔐' : '🗒️';
  }
  if (mime.startsWith('image/')) return '🖼️';
  if (mime.startsWith('video/')) return '🎬';
  if (mime.startsWith('audio/')) return '🎵';
  if (mime === 'application/pdf') return '📄';
  if (mime.startsWith('text/')) return '📝';
  return '📎';
}

function getOcrMatchSnippet(text, terms) {
  if (!text || !terms || terms.length === 0) return '';
  const normText = normalizeStr(text);
  for (const term of terms) {
    const idx = normText.indexOf(term);
    if (idx !== -1) {
      const start = Math.max(0, idx - 30);
      const end = Math.min(text.length, idx + term.length + 55);
      const prefix = start > 0 ? '…' : '';
      const suffix = end < text.length ? '…' : '';
      return `${prefix}${text.slice(start, end).replace(/\s+/g, ' ').trim()}${suffix}`;
    }
  }
  return '';
}

const ITEM_TYPE_GROUPS = DOC_TYPES;

function createItemRow(f, terms) {
  const folder = vaultData.folders.find(fld => fld.id === f.folderId);
  const isNote = f.kind === 'note';
  const mime = isNote ? 'application/x-vault-note' : inferMimeType(f);
  const row = document.createElement('div');
  row.className = 'file-row';

  const main = document.createElement('div');
  main.className = 'file-main';
  main.onclick = () => {
    if (isNote) openViewNoteModal(f); else openDocumentModal(f);
  };

  const personName = personLabel(f.personId);
  const personChipHtml = personName ? `<span class="person-chip">👤 ${escapeHtml(personName)}</span>` : '';
  const attachCount = isNote && Array.isArray(f.attachments) ? f.attachments.length : 0;
  const attachChipHtml = attachCount > 0
    ? `<span class="attach-chip" title="${attachCount} pièce${attachCount > 1 ? 's' : ''} jointe${attachCount > 1 ? 's' : ''}">📎 ${attachCount}</span>`
    : '';

  const snippetText = (terms.length > 0 && f.ocrText)
    ? getOcrMatchSnippet(f.ocrText, terms)
    : '';
  const snippetHtml = snippetText
    ? `<div class="ocr-snippet">🔎 « ${escapeHtml(snippetText)} »</div>`
    : '';

  main.innerHTML = `
    <div class="file-badge">${getFileIcon(mime, f)}</div>
    <div class="file-meta">
      <div class="file-title">${escapeHtml(f.name)}</div>
      <div class="file-sub">
        ${personChipHtml}
        ${folder ? `<span class="tag-folder">📁 ${escapeHtml(folder.name)}</span>` : ''}
        ${attachChipHtml}
      </div>
      ${snippetHtml}
    </div>
  `;

  row.appendChild(main);
  return row;
}

function matchesActiveFilters(f) {
  if (activeFolderId !== 'all' && f.folderId !== activeFolderId) return false;
  if (activePersonId === 'unassigned') {
    if (getPerson(f.personId)) return false;
  } else if (activePersonId !== 'all' && f.personId !== activePersonId) {
    return false;
  }
  if (activeTypeId !== 'all' && getItemTypeId(f) !== activeTypeId) return false;
  return true;
}

function renderActiveFilters() {
  const wrap = document.getElementById('active-filters');
  if (!wrap) return;
  wrap.replaceChildren();
  const addChip = (label, onClear) => {
    const chip = document.createElement('span');
    chip.className = 'filter-chip';
    chip.append(label);
    const x = document.createElement('button');
    x.type = 'button';
    x.textContent = '✕';
    x.title = 'Retirer ce filtre';
    x.setAttribute('aria-label', `Retirer le filtre ${label}`);
    x.onclick = onClear;
    chip.appendChild(x);
    wrap.appendChild(chip);
  };
  if (activeTypeId !== 'all') {
    const t = TYPE_BY_ID[activeTypeId];
    addChip(`${t?.icon || ''} ${t?.label || activeTypeId}`, () => { activeTypeId = 'all'; renderFiles(); });
  }
}

// Recherche texte partagée (liste principale et sélecteur de liens)
function matchesSearchTerms(f, terms) {
  if (terms.length === 0) return true;
  const folderName = vaultData.folders.find(fld => fld.id === f.folderId)?.name || '';
  const tagsStr = (f.tags || []).join(' ');
  const secretText = (f.secrets || []).map(s => `${s.label} ${s.masked === false ? s.value : ''}`).join(' ');
  const noteText = f.kind === 'note' ? (f.content || '') : '';
  const attachText = (f.attachments || []).map(a => `${a.name || ''} ${a.ocrText || ''}`).join(' ');
  const ocrStr = f.ocrText || '';
  const typeLabel = TYPE_BY_ID[getItemTypeId(f)]?.label || '';
  const haystack = normalizeStr(`${f.name} ${folderName} ${personLabel(f.personId)} ${typeLabel} ${tagsStr} ${secretText} ${noteText} ${attachText} ${ocrStr}`);
  return terms.every(term => haystack.includes(term));
}

const searchTerms = (query) => normalizeStr(query).replace(/#/g, '').split(/\s+/).filter(Boolean);

function renderFiles() {
  const list = document.getElementById('file-list');
  if (!list || uiLocked) return;
  list.innerHTML = '';
  renderPeopleBar();
  renderActiveFilters();

  const terms = searchTerms(searchQuery);

  const filtered = vaultData.files.filter((f) => matchesActiveFilters(f) && matchesSearchTerms(f, terms));

  if (filtered.length === 0) {
    list.innerHTML = `<div class="empty-state">Aucun document ou note trouvé.</div>`;
    return;
  }

  ITEM_TYPE_GROUPS.forEach((group) => {
    const groupItems = filtered
      .filter(item => getItemTypeId(item) === group.id)
      .sort((a, b) => (a.name || '').localeCompare(b.name || '', 'fr', { sensitivity: 'base' }));

    if (groupItems.length === 0) return;

    const section = document.createElement('div');
    section.className = 'category-section';

    const header = document.createElement('div');
    header.className = 'category-header clickable';
    header.title = activeTypeId === group.id ? 'Afficher tous les types' : `Filtrer : ${group.label}`;
    header.innerHTML = `
      <span>${group.icon} ${escapeHtml(group.label)}</span>
      <span class="category-count">${groupItems.length}</span>
    `;
    header.onclick = () => {
      activeTypeId = activeTypeId === group.id ? 'all' : group.id;
      renderFiles();
    };
    section.appendChild(header);

    groupItems.forEach((f) => {
      section.appendChild(createItemRow(f, terms));
    });

    list.appendChild(section);
  });
}

// --- PARTAGE DE PAGES D'UN PDF (génération dans un Web Worker, pdf-lib hébergé localement) ---
const SHARE_NOTICE_KEY = 'vault_share_notice_v1';
let pdfShare = null;

const shareEl = (id) => document.getElementById(id);

function setShareStatus(message) {
  shareEl('pdf-share-status').textContent = message;
}

function invalidatePreparedShare(message = '') {
  if (!pdfShare) return;
  pdfShare.prepared = null;
  shareEl('btn-pdf-share-send').disabled = true;
  if (message) setShareStatus(message);
}

function updateShareSelectionUi(source) {
  if (!pdfShare) return;
  const pages = [...pdfShare.selected].sort((a, b) => a - b);
  if (source !== 'range') shareEl('pdf-share-range').value = formatPageRange(pages);
  shareEl('pdf-share-count').textContent = `${pages.length} page${pages.length > 1 ? 's' : ''} sélectionnée${pages.length > 1 ? 's' : ''} sur ${pdfShare.total}`;
  pdfShare.checkboxes.forEach((box, page) => {
    box.checked = pdfShare.selected.has(page);
    box.closest('.pdf-thumb')?.classList.toggle('selected', box.checked);
  });
}

function setShareSelection(pages, source) {
  if (!pdfShare) return;
  pdfShare.selected = new Set(pages);
  updateShareSelectionUi(source);
  invalidatePreparedShare('Sélection modifiée : préparez à nouveau le fichier.');
}

async function renderShareThumb(entry) {
  const state = pdfShare;
  if (!state || entry.done) return;
  entry.done = true;
  try {
    const page = await state.pdf.getPage(entry.page);
    if (pdfShare !== state) return;
    const viewport = page.getViewport({ scale: 0.25 });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.floor(viewport.width));
    canvas.height = Math.max(1, Math.floor(viewport.height));
    await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
    if (pdfShare !== state) { canvas.width = 0; return; }
    entry.holder.replaceChildren(canvas);
  } catch (_) {
    entry.holder.textContent = '—';
  }
}

function openPdfShare({ pdf, decBuffer, fileMeta, getCurrentPage }) {
  closePdfShare();
  const total = pdf.numPages;
  pdfShare = { pdf, decBuffer, fileMeta, total, getCurrentPage, selected: new Set(), checkboxes: new Map(), prepared: null, observer: null };
  const grid = shareEl('pdf-share-thumbs');
  grid.replaceChildren();
  const entries = new Map();
  for (let page = 1; page <= total; page++) {
    const label = document.createElement('label');
    label.className = 'pdf-thumb';
    const holder = document.createElement('div');
    holder.style.width = '100%';
    holder.style.minHeight = '56px';
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.setAttribute('aria-label', `Page ${page}`);
    check.addEventListener('change', () => {
      if (check.checked) pdfShare.selected.add(page); else pdfShare.selected.delete(page);
      updateShareSelectionUi();
      invalidatePreparedShare('Sélection modifiée : préparez à nouveau le fichier.');
    });
    const text = document.createElement('span');
    text.textContent = `Page ${page}`;
    label.append(holder, check, text);
    grid.appendChild(label);
    pdfShare.checkboxes.set(page, check);
    entries.set(label, { page, holder, done: false });
  }
  // Miniatures rendues à la demande (un PDF de 200 pages ne génère pas 200 canvas d'un coup)
  pdfShare.observer = new IntersectionObserver((list) => {
    list.filter((e) => e.isIntersecting).forEach((e) => renderShareThumb(entries.get(e.target)));
  }, { root: grid, rootMargin: '200px' });
  entries.forEach((_, label) => pdfShare.observer.observe(label));

  shareEl('pdf-share-range').value = '';
  shareEl('pdf-share-recipient').value = '';
  ['pdf-share-watermark', 'pdf-share-flatten', 'pdf-share-save'].forEach((id) => { shareEl(id).checked = false; });
  shareEl('pdf-share-save').disabled = false;
  shareEl('btn-pdf-share-send').disabled = true;
  setShareStatus('');
  const needsNotice = !localStorage.getItem(SHARE_NOTICE_KEY);
  shareEl('pdf-share-notice').classList.toggle('hidden', !needsNotice);
  shareEl('btn-pdf-share-prepare').disabled = needsNotice;
  updateShareSelectionUi();
  shareEl('pdf-share-modal').classList.remove('hidden');
  shareEl('pdf-share-range').focus();
}

function closePdfShare() {
  if (pdfShare?.observer) pdfShare.observer.disconnect();
  const grid = shareEl('pdf-share-thumbs');
  grid?.querySelectorAll('canvas').forEach((c) => { c.width = 0; c.height = 0; });
  grid?.replaceChildren();
  shareEl('pdf-share-modal')?.classList.add('hidden');
  if (shareEl('pdf-share-range')) shareEl('pdf-share-range').value = '';
  if (shareEl('pdf-share-recipient')) shareEl('pdf-share-recipient').value = '';
  if (shareEl('pdf-share-status')) setShareStatus('');
  pdfShare = null;
}

async function preparePdfShare() {
  const state = pdfShare;
  if (!state) return;
  const pages = [...state.selected].sort((a, b) => a - b);
  if (pages.length === 0) {
    setShareStatus('Sélectionnez au moins une page.');
    return;
  }
  const prepare = shareEl('btn-pdf-share-prepare');
  prepare.disabled = true;
  shareEl('btn-pdf-share-send').disabled = true;
  try {
    const watermark = shareEl('pdf-share-watermark').checked ? watermarkText(shareEl('pdf-share-recipient').value) : null;
    let bytes;
    if (shareEl('pdf-share-flatten').checked) {
      bytes = await flattenPdfPages(state.pdf, pages, {
        watermark,
        onProgress: (done, count) => setShareStatus(`Rendu des pages en images : ${done}/${count}…`),
        isCancelled: () => pdfShare !== state
      });
    } else {
      setShareStatus('Génération du PDF…');
      bytes = await extractPdfPages(state.decBuffer, pages, { watermark });
    }
    if (pdfShare !== state) return;
    const name = sharedFileName(state.fileMeta.name, pages);
    state.prepared = new File([bytes], name, { type: 'application/pdf' });
    setShareStatus(`Prêt : ${name} — ${formatBytes(state.prepared.size)}, ${pages.length} page${pages.length > 1 ? 's' : ''}. Touchez « Partager ».`);
    shareEl('btn-pdf-share-send').disabled = false;
    shareEl('btn-pdf-share-send').focus();
  } catch (err) {
    if (pdfShare === state) setShareStatus(`Préparation impossible : ${explainPdfError(err)}`);
  } finally {
    prepare.disabled = false;
  }
}

function downloadPreparedShare(file) {
  const url = createBlobUrl(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = file.name;
  document.body.appendChild(a);
  suspendAutoLock(20000);
  a.click();
  a.remove();
  setTimeout(() => revokeBlobUrl(url), 4000);
}

// Enregistre la copie dans le coffre et la lie à l'original (si celui-ci est un élément de l'index)
async function saveSharedCopyToVault(file, original) {
  const results = await addFilesToVault([file]);
  const fileId = results?.[0]?.fileId;
  if (results?.[0]?.ok && fileId && itemById(original.id)) {
    const link = addLink(vaultData.links || [], original.id, fileId, 'relatedTo');
    if (link.added) await persistLinks(link.links, { mergeRemote: true });
  }
  return Boolean(results?.[0]?.ok);
}

async function sendPdfShare() {
  const state = pdfShare;
  if (!state?.prepared) return;
  const file = state.prepared;
  const saveCopy = shareEl('pdf-share-save').checked;
  let outcome = '';
  suspendAutoLock();
  // « Partager » est un second geste : navigator.share exige une activation utilisateur récente
  try {
    if (navigator.canShare?.({ files: [file] })) {
      await navigator.share({ files: [file], title: file.name });
      outcome = 'Partagé.';
    } else {
      downloadPreparedShare(file);
      outcome = 'Partage non pris en charge ici : le fichier a été téléchargé.';
    }
  } catch (err) {
    if (err?.name === 'AbortError') outcome = 'Partage annulé.';
    else {
      downloadPreparedShare(file);
      outcome = 'Partage impossible : le fichier a été téléchargé.';
    }
  }
  setShareStatus(outcome);
  if (saveCopy) {
    try {
      setShareStatus(`${outcome} Enregistrement dans le coffre…`);
      const saved = await saveSharedCopyToVault(file, state.fileMeta);
      if (pdfShare === state) setShareStatus(`${outcome} ${saved ? 'Copie enregistrée dans le coffre.' : 'Enregistrement dans le coffre échoué.'}`);
    } catch (err) {
      if (pdfShare === state) setShareStatus(`${outcome} Enregistrement impossible : ${err.message}`);
    }
  }
}

shareEl('btn-close-pdf-share')?.addEventListener('click', closePdfShare);
shareEl('btn-pdf-share-ack')?.addEventListener('click', () => {
  try { localStorage.setItem(SHARE_NOTICE_KEY, '1'); } catch (_) {}
  shareEl('pdf-share-notice').classList.add('hidden');
  shareEl('btn-pdf-share-prepare').disabled = false;
});
shareEl('pdf-share-range')?.addEventListener('input', () => {
  if (!pdfShare) return;
  const { pages, error } = parsePageRange(shareEl('pdf-share-range').value, pdfShare.total);
  if (error) {
    shareEl('pdf-share-count').textContent = error;
    return;
  }
  setShareSelection(pages, 'range');
});
shareEl('btn-pdf-share-current')?.addEventListener('click', () => {
  if (pdfShare) setShareSelection([...pdfShare.selected, pdfShare.getCurrentPage()]);
});
shareEl('btn-pdf-share-all')?.addEventListener('click', () => {
  if (pdfShare) setShareSelection(Array.from({ length: pdfShare.total }, (_, i) => i + 1));
});
shareEl('btn-pdf-share-none')?.addEventListener('click', () => setShareSelection([]));
shareEl('btn-pdf-share-prepare')?.addEventListener('click', preparePdfShare);
shareEl('btn-pdf-share-send')?.addEventListener('click', sendPdfShare);
['pdf-share-watermark', 'pdf-share-flatten', 'pdf-share-recipient'].forEach((id) => {
  shareEl(id)?.addEventListener('input', () => invalidatePreparedShare('Options modifiées : préparez à nouveau le fichier.'));
  shareEl(id)?.addEventListener('change', () => invalidatePreparedShare('Options modifiées : préparez à nouveau le fichier.'));
});

// --- LIENS ENTRE ÉLÉMENTS (document ↔ fiche) ---
let linkIndex = new Map();
let linkNavStack = [];
let linkNavigating = false;
let linkPickerItem = null;

function rebuildLinkIndex() {
  linkIndex = buildLinkIndex(vaultData.links || []);
}

const itemById = (id) => vaultData.files.find((f) => f.id === id);
const itemIconFor = (item) => getFileIcon(item.kind === 'note' ? 'application/x-vault-note' : inferMimeType(item), item);

function openItem(item) {
  if (item.kind === 'note') openViewNoteModal(item);
  else openDocumentModal(item);
}

function navigateToLinked(fromItem, target) {
  linkNavigating = true;
  linkNavStack.push(fromItem.id);
  closeOpenModal();
  closeViewNoteModal();
  openItem(target);
  linkNavigating = false;
}

function navigateBackFromLink() {
  const previous = itemById(linkNavStack.pop());
  if (!previous) return;
  linkNavigating = true;
  closeOpenModal();
  closeViewNoteModal();
  openItem(previous);
  linkNavigating = false;
}

// Ajout : fusion par union d'id avec la version distante (écritures concurrentes depuis un autre appareil)
async function persistLinks(nextLinks, { mergeRemote = false } = {}) {
  let links = nextLinks;
  if (mergeRemote) {
    try {
      const remote = await readEncryptedJson('index.json.enc', null);
      if (remote && Array.isArray(remote.links)) links = mergeLinks(nextLinks, remote.links);
    } catch (_) { /* hors ligne : on garde la version locale */ }
  }
  vaultData.links = links;
  rebuildLinkIndex();
  await saveVault();
}

// Pastilles « icône + nom » : jamais de champ secret
function renderLinkedSection(container, item) {
  if (!container) return;
  container.replaceChildren();
  const heading = document.createElement('h3');
  heading.textContent = 'Éléments liés';
  const chips = document.createElement('div');
  chips.className = 'linked-chips';
  const edges = linkIndex.get(item.id) || [];
  edges.forEach((edge) => {
    const target = itemById(otherEnd(edge, item.id));
    const chip = document.createElement('span');
    chip.className = 'link-chip';
    const open = document.createElement('button');
    open.type = 'button';
    const label = document.createElement('span');
    label.textContent = target ? `${itemIconFor(target)} ${target.name}` : '⚠ Élément introuvable';
    const kind = document.createElement('small');
    kind.textContent = LINK_KINDS[edge.kind] || '';
    open.append(label, kind);
    if (target) {
      open.setAttribute('aria-label', `Ouvrir ${target.name} (${LINK_KINDS[edge.kind]})`);
      open.onclick = () => navigateToLinked(item, target);
    } else {
      open.disabled = true;
    }
    const unlink = document.createElement('button');
    unlink.type = 'button';
    unlink.textContent = '✕';
    unlink.title = 'Retirer le lien';
    unlink.setAttribute('aria-label', `Retirer le lien${target ? ` avec ${target.name}` : ''}`);
    unlink.onclick = async () => {
      await persistLinks(removeLink(vaultData.links, edge.id));
      renderLinkedSection(container, item);
    };
    chip.append(open, unlink);
    chips.appendChild(chip);
  });
  if (edges.length === 0) {
    const none = document.createElement('span');
    none.className = 'settings-note';
    none.textContent = 'Aucun élément lié.';
    chips.appendChild(none);
  }
  const actions = document.createElement('div');
  actions.className = 'settings-actions';
  if (linkNavStack.length > 0) {
    const back = document.createElement('button');
    back.type = 'button';
    back.textContent = '← Retour';
    back.onclick = navigateBackFromLink;
    actions.appendChild(back);
  }
  const add = document.createElement('button');
  add.type = 'button';
  add.textContent = '🔗 Lier à…';
  add.onclick = () => openLinkPicker(item, () => renderLinkedSection(container, item));
  actions.appendChild(add);
  container.append(heading, chips, actions);
}

let linkPickerDone = null;

function renderLinkPickerResults() {
  const list = document.getElementById('link-picker-list');
  if (!list || !linkPickerItem) return;
  list.replaceChildren();
  const terms = searchTerms(document.getElementById('link-picker-search').value);
  const typeId = document.getElementById('link-picker-type').value;
  const candidates = unlinkedCandidates(vaultData.files, linkPickerItem.id, vaultData.links)
    .filter((f) => (typeId === 'all' || getItemTypeId(f) === typeId) && matchesSearchTerms(f, terms))
    .sort((a, b) => (a.name || '').localeCompare(b.name || '', 'fr', { sensitivity: 'base' }))
    .slice(0, 50);
  if (candidates.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'otp-history-empty';
    empty.textContent = 'Aucun élément disponible.';
    list.appendChild(empty);
    return;
  }
  candidates.forEach((candidate) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'icon-btn';
    button.style.textAlign = 'left';
    button.textContent = `${itemIconFor(candidate)} ${candidate.name} — ${TYPE_BY_ID[getItemTypeId(candidate)]?.label || ''}`;
    button.onclick = async () => {
      const result = addLink(vaultData.links, linkPickerItem.id, candidate.id, document.getElementById('link-picker-kind').value);
      if (result.added) await persistLinks(result.links, { mergeRemote: true });
      const done = linkPickerDone;
      closeLinkPicker();
      done?.();
    };
    list.appendChild(button);
  });
}

function openLinkPicker(item, onDone) {
  linkPickerItem = item;
  linkPickerDone = onDone;
  const kind = document.getElementById('link-picker-kind');
  const type = document.getElementById('link-picker-type');
  if (!kind.options.length) Object.entries(LINK_KINDS).forEach(([value, label]) => kind.add(new Option(label, value)));
  type.replaceChildren(new Option('Tous les types', 'all'), ...DOC_TYPES.map((t) => new Option(`${t.icon} ${t.label}`, t.id)));
  document.getElementById('link-picker-search').value = '';
  renderLinkPickerResults();
  document.getElementById('link-picker-modal').classList.remove('hidden');
  document.getElementById('link-picker-search').focus();
}

function closeLinkPicker() {
  document.getElementById('link-picker-modal')?.classList.add('hidden');
  document.getElementById('link-picker-list')?.replaceChildren();
  const search = document.getElementById('link-picker-search');
  if (search) search.value = '';
  linkPickerItem = null;
  linkPickerDone = null;
}

document.getElementById('link-picker-search')?.addEventListener('input', renderLinkPickerResults);
document.getElementById('link-picker-type')?.addEventListener('change', renderLinkPickerResults);
document.getElementById('btn-close-link-picker')?.addEventListener('click', closeLinkPicker);

// Liens orphelins (éléments supprimés ailleurs) : comptage et nettoyage depuis les réglages
const orphanLinkCount = () => findOrphanLinks(vaultData.links || [], new Set(vaultData.files.map((f) => f.id))).length;

async function cleanOrphanLinks() {
  await persistLinks(removeOrphanLinks(vaultData.links || [], new Set(vaultData.files.map((f) => f.id))));
}

// --- MODALE APERÇU PAGE 1 + DÉTAILS + OUVERTURE ---
async function openDocumentModal(fileMeta) {
  const status = document.getElementById('vault-status');
  try {
    status.textContent = `Déchiffrement de ${fileMeta.name}...`;
    showLoadingOverlay(`Déchiffrement de ${fileMeta.name}...`);
    const decBuffer = await downloadDecryptedFile(fileMeta.id, fileMeta);
    const mime = inferMimeType(fileMeta);
    const blob = new Blob([decBuffer], { type: mime });
    const fileObj = new File([blob], fileMeta.name, { type: mime, lastModified: Date.now() });

    if (currentPreviewUrl) revokeBlobUrl(currentPreviewUrl);
    currentPreviewUrl = createBlobUrl(blob);

    const titleEl = document.getElementById('open-modal-title');
    if (titleEl) titleEl.textContent = fileMeta.name;

    const previewBox = document.getElementById('preview-container');
    if (previewBox) {
      previewBox.innerHTML = '<span style="font-size:13px; color:var(--text-muted);">Génération de l\'aperçu...</span>';

      if (mime === 'application/pdf') {
        try {
          const pdfjs = await getPdfJs();
          const pdf = await pdfjs.getDocument({ data: new Uint8Array(decBuffer.slice(0)) }).promise;
          const page = await pdf.getPage(1);
          const viewport = page.getViewport({ scale: 1.4 });
          const canvas = document.createElement('canvas');
          canvas.width = viewport.width;
          canvas.height = viewport.height;
          await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;

          previewBox.innerHTML = '';
          previewBox.appendChild(canvas);
          const badge = document.createElement('span');
          badge.className = 'preview-badge';
          badge.textContent = `Page 1 / ${pdf.numPages}`;
          previewBox.appendChild(badge);
          pdf.destroy();
        } catch (_) {
          previewBox.innerHTML = '<span style="font-size:13px; color:var(--text-muted);">📄 Aperçu PDF indisponible</span>';
        }
      } else if (mime.startsWith('image/')) {
        previewBox.innerHTML = '';
        const img = document.createElement('img');
        img.src = currentPreviewUrl;
        previewBox.appendChild(img);
      } else if (mime.startsWith('video/')) {
        previewBox.innerHTML = '';
        const video = document.createElement('video');
        video.src = `${currentPreviewUrl}#t=0.1`;
        video.preload = 'metadata';
        video.muted = true;
        video.playsInline = true;
        video.style.pointerEvents = 'none';
        previewBox.appendChild(video);
        const badge = document.createElement('span');
        badge.className = 'preview-badge';
        badge.textContent = '▶ Lire';
        previewBox.appendChild(badge);
      } else if (mime.startsWith('audio/')) {
        previewBox.innerHTML = '<span style="font-size:36px;">🎵</span>';
        const badge = document.createElement('span');
        badge.className = 'preview-badge';
        badge.textContent = '▶ Écouter';
        previewBox.appendChild(badge);
      } else if (mime.startsWith('text/')) {
        const text = new TextDecoder().decode(decBuffer).slice(0, 1200);
        previewBox.innerHTML = '';
        const previewText = document.createElement('div');
        previewText.className = 'preview-text';
        previewText.textContent = text;
        previewBox.appendChild(previewText);
      } else {
        previewBox.innerHTML = `<span style="font-size:36px;">${getFileIcon(mime)}</span>`;
      }
      previewBox.title = 'Cliquer pour agrandir dans l’application';
      previewBox.setAttribute('aria-label', `Ouvrir l’aperçu complet de ${fileMeta.name}`);
      previewBox.onclick = () => openFileViewer(fileMeta, mime, decBuffer);
      previewBox.onkeydown = (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          openFileViewer(fileMeta, mime, decBuffer);
        }
      };
    }

    const folderName = vaultData.folders.find(fld => fld.id === fileMeta.folderId)?.name || 'Non classé';

    const detailsGrid = document.getElementById('file-details-grid');
    if (detailsGrid) {
      detailsGrid.innerHTML = `
        <div class="details-label">Personne</div>
        <div class="details-value">${personLabel(fileMeta.personId) ? '👤 ' + escapeHtml(personLabel(fileMeta.personId)) : 'Non attribuée'}</div>
        <div class="details-label">Type</div>
        <div class="details-value">${escapeHtml((TYPE_BY_ID[getItemTypeId(fileMeta)] || {}).icon || '')} ${escapeHtml((TYPE_BY_ID[getItemTypeId(fileMeta)] || {}).label || '')}</div>
        <div class="details-label">Dossier</div>
        <div class="details-value">📁 ${escapeHtml(folderName)}</div>
        <div class="details-label">Ajouté le</div>
        <div class="details-value">${escapeHtml(fileMeta.date)}</div>
        ${fileMeta.expiresAt ? `<div class="details-label">Expire le</div><div class="details-value">${escapeHtml(formatIsoDateFr(fileMeta.expiresAt))}${fileMeta.expiryAuto ? ' (détectée)' : ''}</div>` : ''}
      `;
    }

    const btnOpenApp = document.getElementById('btn-action-open-app');
    if (btnOpenApp) {
      btnOpenApp.onclick = async () => {
        if (navigator.canShare && navigator.canShare({ files: [fileObj] })) {
          try {
            suspendAutoLock();
            await navigator.share({ files: [fileObj], title: fileMeta.name });
            return;
          } catch (err) {
            if (err.name === 'AbortError') return;
          }
        }
        suspendAutoLock();
        window.open(currentPreviewUrl, '_blank');
      };
    }

    const btnDownload = document.getElementById('btn-action-download');
    if (btnDownload) {
      btnDownload.onclick = () => {
        const a = document.createElement('a');
        a.href = currentPreviewUrl;
        a.download = fileMeta.name;
        document.body.appendChild(a);
        suspendAutoLock(20000);
        a.click();
        a.remove();
      };
    }

    const btnEditFile = document.getElementById('btn-action-edit-file');
    if (btnEditFile) {
      btnEditFile.onclick = () => {
        closeOpenModal();
        openEditFileModal(fileMeta, false);
      };
    }

    const btnDeleteFile = document.getElementById('btn-action-delete-file');
    if (btnDeleteFile) {
      btnDeleteFile.onclick = async () => {
        closeOpenModal();
        await deleteFileProtected(fileMeta);
      };
    }

    status.textContent = '';
    renderLinkedSection(document.getElementById('open-linked'), fileMeta);
    document.getElementById('open-modal')?.classList.remove('hidden');
  } catch (e) {
    status.textContent = 'Erreur : ' + e.message;
  } finally {
    hideLoadingOverlay();
  }
}

function closeFileViewer() {
  viewerRequestId++;
  if (viewerCleanup) { viewerCleanup(); viewerCleanup = null; }
  releaseTransientPreview();
  document.getElementById('file-viewer-modal')?.classList.add('hidden');
  document.getElementById('file-viewer-content')?.replaceChildren();
  document.getElementById('file-viewer-toolbar')?.replaceChildren();
}

function closeOpenModal() {
  closeFileViewer();
  if (!linkNavigating) linkNavStack = [];
  document.getElementById('open-linked')?.replaceChildren();
  document.getElementById('open-modal')?.classList.add('hidden');
  const previewBox = document.getElementById('preview-container');
  if (previewBox) {
    previewBox.innerHTML = '';
    previewBox.onclick = null;
    previewBox.onkeydown = null;
  }
  if (currentPreviewUrl) {
    revokeBlobUrl(currentPreviewUrl);
    currentPreviewUrl = null;
  }
}

document.getElementById('btn-close-open-modal')?.addEventListener('click', closeOpenModal);
document.getElementById('btn-close-file-viewer')?.addEventListener('click', closeFileViewer);

// --- MODALE ÉDITION (1 OU PLUSIEURS FICHIERS) ---
function openEditFileModal(targetOrList, isNewUpload = false) {
  const targets = Array.isArray(targetOrList) ? targetOrList : [targetOrList];
  const isBatch = targets.length > 1;
  const firstMeta = targets[0];
  if (!firstMeta) return;

  const heading = document.getElementById('edit-modal-heading');
  if (heading) {
    if (isBatch) {
      heading.textContent = `Classer les ${targets.length} nouveaux documents`;
    } else {
      heading.textContent = isNewUpload ? 'Classer le nouveau document' : 'Modifier le document';
    }
  }

  const nameWrap = document.getElementById('edit-file-name-wrap');
  const nameInput = document.getElementById('edit-file-name');
  if (isBatch) {
    nameWrap?.classList.add('hidden');
  } else {
    nameWrap?.classList.remove('hidden');
    if (nameInput) nameInput.value = firstMeta.name;
  }

  // Aperçu des nouveaux documents pour pouvoir les classer en connaissance de cause
  const previewList = document.getElementById('edit-file-preview');
  if (previewList) {
    previewList.replaceChildren();
    (isNewUpload ? targets : []).forEach((meta) => {
      const row = document.createElement('div');
      row.className = 'edit-preview-row';
      const label = document.createElement('span');
      label.textContent = isBatch ? meta.name : 'Aperçu du document';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = '👁 Voir';
      btn.setAttribute('aria-label', `Voir ${meta.name}`);
      btn.onclick = async () => {
        btn.disabled = true;
        try { await previewVaultFile(meta); } finally { btn.disabled = false; }
      };
      row.append(label, btn);
      previewList.appendChild(row);
    });
    previewList.classList.toggle('hidden', previewList.children.length === 0);
  }

  const tagsInput = document.getElementById('edit-file-tags');
  if (tagsInput) tagsInput.value = (firstMeta.tags || []).join(', ');

  // Date d'expiration : champ affiché seulement si une date existe déjà / est détectée, ou si le document s'y prête
  const expiryWrap = document.getElementById('edit-file-expiry-wrap');
  const expiryInput = document.getElementById('edit-file-expiry');
  const expiryAutoLabel = document.getElementById('edit-file-expiry-auto');
  const showExpiryBtn = document.getElementById('btn-show-expiry');
  const clearExpiryBtn = document.getElementById('btn-clear-expiry');
  const revealExpiry = () => {
    expiryWrap?.classList.remove('hidden');
    showExpiryBtn?.classList.add('hidden');
  };
  expiryWrap?.classList.add('hidden');
  showExpiryBtn?.classList.add('hidden');
  expiryAutoLabel?.classList.toggle('hidden', !(firstMeta.expiryAuto && firstMeta.expiresAt));
  if (expiryInput) expiryInput.value = firstMeta.expiresAt || '';
  if (!isBatch && firstMeta.kind !== 'note') {
    if (shouldShowExpiryField(firstMeta)) revealExpiry();
    else showExpiryBtn?.classList.remove('hidden');
  }
  if (showExpiryBtn) showExpiryBtn.onclick = () => { revealExpiry(); expiryInput?.focus(); };
  if (clearExpiryBtn) clearExpiryBtn.onclick = () => {
    if (expiryInput) expiryInput.value = '';
    expiryAutoLabel?.classList.add('hidden');
  };

  const AUTO = '__auto__';
  const autoMode = isNewUpload && isBatch;
  const select = document.getElementById('edit-file-folder');
  const personSelect = document.getElementById('edit-file-person');
  const typeSelect = document.getElementById('edit-file-type');
  const suggestBox = document.getElementById('edit-file-suggest');

  // Suggestions pour un nouveau document unique (type, personne, dossier, nom) ; en lot, tout est attribué document par document
  const suggestions = (isNewUpload && !isBatch) ? { typeId: detectDocType(firstMeta), personId: suggestPersonId(firstMeta, vaultData.people) } : null;
  if (suggestions) {
    suggestions.folderId = suggestFolderId(suggestions.typeId, vaultData.folders);
    suggestions.folderToCreate = suggestFolderToCreate(suggestions.typeId, vaultData.folders);
  }

  const populateFolderOptions = (selectedId) => {
    if (!select) return;
    select.innerHTML = '';
    if (autoMode) select.add(new Option('✨ Automatique (selon le contenu)', AUTO));
    select.add(new Option('Non classé', ''));
    vaultData.folders.forEach((fld) => select.add(new Option(fld.name, fld.id)));
    select.value = selectedId ?? '';
  };
  populateFolderOptions(autoMode ? AUTO : (firstMeta.folderId || suggestions?.folderId || ''));

  const populatePersonOptions = (selectedId) => {
    if (!personSelect) return;
    personSelect.innerHTML = '';
    if (autoMode) personSelect.add(new Option('✨ Automatique (selon le contenu)', AUTO));
    personSelect.add(new Option('Non attribuée', ''));
    vaultData.people.forEach((p) => personSelect.add(new Option('👤 ' + p.name, p.id)));
    personSelect.value = selectedId ?? '';
  };
  populatePersonOptions(autoMode
    ? AUTO
    : (getPerson(firstMeta.personId) ? firstMeta.personId : (isNewUpload ? (suggestions?.personId || defaultPersonForNew() || '') : '')));

  if (typeSelect) {
    typeSelect.innerHTML = '';
    const autoTypeId = detectDocType({ ...firstMeta, docType: undefined });
    typeSelect.add(new Option(`Automatique (${TYPE_BY_ID[autoTypeId]?.label || 'Autres fichiers'})`, ''));
    DOC_TYPES.forEach((t) => typeSelect.add(new Option(`${t.icon} ${t.label}`, t.id)));
    typeSelect.value = firstMeta.docType || '';
    typeSelect.parentElement?.classList.toggle('hidden', isBatch);
  }

  const renderSuggestBox = () => {
    if (!suggestBox) return;
    suggestBox.replaceChildren();
    if (autoMode) {
      suggestBox.textContent = '✨ Les personnes et dossiers seront attribués automatiquement selon le contenu de chaque document. Vous pouvez les imposer ci-dessous.';
      suggestBox.classList.remove('hidden');
      return;
    }
    if (!suggestions) { suggestBox.classList.add('hidden'); return; }

    const parts = [];
    const type = TYPE_BY_ID[suggestions.typeId];
    if (suggestions.typeId !== 'fichiers' && type) parts.push(`${type.icon} ${type.label}`);
    if (suggestions.personId) parts.push(`👤 ${personLabel(suggestions.personId)}`);
    const suggestedName = suggestFileName(firstMeta, getPerson(personSelect?.value));
    // Liens suggérés (institution détectée par OCR) : proposés, jamais créés automatiquement
    const institution = findBank(firstMeta.ocrText || '');
    const linkTargets = suggestLinkTargets(institution, vaultData.files, normalizeStr, { excludeId: firstMeta.id })
      .filter((t) => !(linkIndex.get(firstMeta.id) || []).some((e) => otherEnd(e, firstMeta.id) === t.id));
    if (parts.length === 0 && !suggestedName && !suggestions.folderToCreate && linkTargets.length === 0) { suggestBox.classList.add('hidden'); return; }

    const text = document.createElement('div');
    text.textContent = parts.length > 0 ? `✨ Détecté : ${parts.join(' · ')}` : '✨ Suggestions';
    suggestBox.appendChild(text);

    const actions = document.createElement('div');
    actions.className = 'suggest-actions';
    if (suggestions.folderToCreate) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = `📁 Créer le dossier « ${suggestions.folderToCreate} »`;
      b.onclick = async () => {
        try {
          const folder = await ensureFolder(suggestions.folderToCreate);
          suggestions.folderId = folder.id;
          suggestions.folderToCreate = null;
          populateFolderOptions(folder.id);
          renderSuggestBox();
        } catch (err) {
          alert('Impossible de créer le dossier : ' + err.message);
        }
      };
      actions.appendChild(b);
    }
    if (suggestedName && nameInput) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = `✏️ Renommer : ${suggestedName}`;
      b.onclick = () => { nameInput.value = suggestedName; };
      actions.appendChild(b);
    }
    linkTargets.forEach((target) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'link-suggest';
      b.textContent = `🔗 Lier à « ${target.name} » (${institution})`;
      b.onclick = async () => {
        const result = addLink(vaultData.links || [], firstMeta.id, target.id, 'relatedTo');
        if (result.added) await persistLinks(result.links, { mergeRemote: true });
        renderSuggestBox();
      };
      actions.appendChild(b);
    });
    if (actions.children.length > 0) suggestBox.appendChild(actions);
    suggestBox.classList.remove('hidden');
  };
  if (personSelect) personSelect.onchange = renderSuggestBox;
  renderSuggestBox();

  // Création rapide d'un dossier sans quitter la fenêtre de classement
  const newFolderRow = document.getElementById('edit-file-new-folder-row');
  const newFolderInput = document.getElementById('edit-file-new-folder-name');
  const newFolderToggle = document.getElementById('btn-edit-file-new-folder');
  const newFolderCreate = document.getElementById('btn-edit-file-create-folder');
  newFolderRow?.classList.add('hidden');
  if (newFolderInput) newFolderInput.value = '';

  const createFolderInline = async () => {
    const name = (newFolderInput?.value || '').trim();
    if (!name) { newFolderInput?.focus(); return; }
    if (newFolderCreate) newFolderCreate.disabled = true;
    try {
      const folder = await ensureFolder(name);
      populateFolderOptions(folder.id);
      newFolderRow?.classList.add('hidden');
      if (newFolderInput) newFolderInput.value = '';
    } catch (err) {
      alert('Impossible de créer le dossier : ' + err.message);
    } finally {
      if (newFolderCreate) newFolderCreate.disabled = false;
    }
  };

  if (newFolderToggle) newFolderToggle.onclick = () => {
    newFolderRow?.classList.toggle('hidden');
    if (!newFolderRow?.classList.contains('hidden')) newFolderInput?.focus();
  };
  if (newFolderCreate) newFolderCreate.onclick = createFolderInline;
  if (newFolderInput) newFolderInput.onkeydown = (e) => {
    if (e.key === 'Enter') { e.preventDefault(); createFolderInline(); }
  };

  const saveBtn = document.getElementById('btn-save-file-meta');
  if (saveBtn) {
    saveBtn.onclick = async () => {
      if (!isBatch) {
        const newName = nameInput ? nameInput.value.trim() : firstMeta.name;
        if (!newName) return;
        firstMeta.name = newName;
      }
      const folderChoice = select ? select.value : '';
      const personChoice = personSelect ? personSelect.value : '';
      const chosenTags = tagsInput ? parseTagsInput(tagsInput.value) : [];

      targets.forEach((item) => {
        // « Automatique » (lot de nouveaux documents) : on retient la suggestion propre à chaque document
        item.folderId = folderChoice === AUTO
          ? (suggestFolderId(getItemTypeId(item), vaultData.folders) || item.folderId || null)
          : (folderChoice || null);
        const personId = personChoice === AUTO
          ? (suggestPersonId(item, vaultData.people) || (getPerson(item.personId) ? item.personId : null) || defaultPersonForNew())
          : (personChoice || null);
        if (personId) item.personId = personId; else delete item.personId;
        item.tags = [...chosenTags];
      });

      if (!isBatch && typeSelect) {
        if (typeSelect.value) firstMeta.docType = typeSelect.value; else delete firstMeta.docType;
      }

      if (!isBatch && expiryInput && !expiryWrap?.classList.contains('hidden')) {
        const chosenExpiry = expiryInput.value || '';
        if (chosenExpiry !== (firstMeta.expiresAt || '')) {
          // Modification manuelle : la détection automatique ne l'écrasera plus
          firstMeta.expiryManual = true;
          firstMeta.expiryAuto = false;
          if (chosenExpiry) firstMeta.expiresAt = chosenExpiry;
          else delete firstMeta.expiresAt;
        }
      }

      document.getElementById('edit-file-modal')?.classList.add('hidden');
      const status = document.getElementById('vault-status');
      status.textContent = 'Enregistrement des informations...';
      await saveVault();
      renderFiles();
      status.textContent = '';
    };
  }

  document.getElementById('edit-file-modal')?.classList.remove('hidden');
}

document.getElementById('btn-close-edit-modal')?.addEventListener('click', () => {
  document.getElementById('edit-file-modal')?.classList.add('hidden');
});

// --- SUPPRESSION PROTÉGÉE ---
async function deleteFileProtected(fileMeta) {
  const linkedCount = countLinks(vaultData.links || [], fileMeta.id);
  const linkedWarning = linkedCount > 0
    ? `\n\nCet élément est lié à ${linkedCount} élément${linkedCount > 1 ? 's' : ''} : ces liens seront supprimés (les éléments liés ne le sont pas).`
    : '';
  if (!confirm(`Supprimer définitivement "${fileMeta.name}" ?${linkedWarning}`)) return;
  const status = document.getElementById('vault-status');
  try {
    status.textContent = 'Confirmation requise pour supprimer...';
    await verifySensitiveAction();

    status.textContent = 'Suppression chiffrée en cours...';
    if (fileMeta.kind !== 'note') {
      await deleteStoredFile(fileMeta.id, fileMeta);
    } else if (Array.isArray(fileMeta.attachments)) {
      for (const att of fileMeta.attachments) {
        if (att?.id) {
          await deleteStoredFile(att.id, att).catch(() => {});
        }
      }
    }
    vaultData.files = vaultData.files.filter(item => item.id !== fileMeta.id);
    vaultData.links = removeLinksForItem(vaultData.links || [], fileMeta.id);
    rebuildLinkIndex();
    await saveVault();
    renderFiles();
    status.textContent = 'Élément supprimé.';
  } catch (e) {
    status.textContent = 'Suppression annulée : ' + e.message;
  }
}

// --- NOTES SÉCURISÉES & COFFRE À SECRETS ---
// Module de copie commun (fiches, modale 2FA) : copie avec repli, puis effacement programmé
async function copyToClipboard(text, btnEl, feedback = '✅', isSensitive = true, { clearAfterMs } = {}) {
  const value = text || '';
  const method = await writeClipboard(value);
  if (!method) return false;
  if (btnEl) {
    const prevHtml = btnEl.innerHTML;
    btnEl.textContent = feedback;
    setTimeout(() => { btnEl.innerHTML = prevHtml; }, 1400);
  }
  if (isSensitive) {
    clipboardJob?.cancel();
    clipboardJob = scheduleClipboardClear(value, clearAfterMs ?? settings.clipboardClearMs, {
      onDone: () => { clipboardJob = null; }
    });
  }
  return true;
}

// --- SYSTÈME DE NOTIFICATION MASQUÉE AVEC COPIE PAR LIGNE (STYLE DASHLANE) ---
let quickFillInterval = null;

function formatNotificationMaskedPreview(sec) {
  const raw = String(sec.value || '').trim();
  if (!raw) return '';
  const lbl = (sec.label || '').toLowerCase();
  const isMasked = sec.masked !== false;

  // Champ non secret (ex: date d'expiration 09-25, titulaire, SSID...) -> affiché en clair
  if (!isMasked) {
    return formatDashlaneFieldValue(sec, true);
  }

  const clean = raw.replace(/\s+/g, '');
  const isCard = sec.format === 'card' || lbl.includes('numéro de carte');
  const isCvv = lbl.includes('cvv') || lbl.includes('sécurité') || lbl.includes('cryptogramme');
  const isPin = lbl.includes('pin') || lbl.includes('code');

  if (isCard && clean.length >= 4) {
    return `************${clean.slice(-4)}`;
  }
  if (isCvv) {
    return '***';
  }
  if (isPin && clean.length <= 6) {
    return '*'.repeat(clean.length || 4);
  }
  if (clean.length >= 8) {
    return `••••••••${clean.slice(-3)}`;
  }
  return '••••••';
}

function dismissQuickFillNotification() {
  if (quickFillInterval) {
    clearInterval(quickFillInterval);
    quickFillInterval = null;
  }
  const toast = document.getElementById('quick-fill-toast');
  if (toast) {
    toast.classList.add('hidden');
    toast.innerHTML = '';
  }
}

async function ensureServiceWorkerRegistration() {
  if (!('serviceWorker' in navigator)) return null;
  let reg = await navigator.serviceWorker.getRegistration('/vault/');
  if (!reg) {
    reg = await navigator.serviceWorker.register('/vault/sw.js');
  }
  if (!reg.active) {
    reg = await Promise.race([
      navigator.serviceWorker.ready,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Service Worker non actif.')), 4000))
    ]);
  }
  return reg;
}

let pendingNotificationNote = null;
let pendingPushActivation = false;

function closeNotifPermModal() {
  document.getElementById('notif-perm-modal')?.classList.add('hidden');
  pendingNotificationNote = null;
  pendingPushActivation = false;
}

function openNotifPermModal(noteToSendAfter = null, { pushActivation = false } = {}) {
  const modal = document.getElementById('notif-perm-modal');
  const deniedHelp = document.getElementById('notif-perm-denied-help');
  const grantBtn = document.getElementById('btn-grant-notif-perm');
  const skipBtn = document.getElementById('btn-skip-notif-perm');
  const desc = document.getElementById('notif-perm-desc');
  if (!modal) return;
  if (!noteToSendAfter && !pushActivation && !modal.classList.contains('hidden')) return;

  pendingNotificationNote = noteToSendAfter;
  pendingPushActivation = pushActivation;
  if (desc) desc.textContent = pushActivation
    ? 'Votre navigateur demande une confirmation pour activer les notifications de codes 2FA sur cet appareil.'
    : 'Autorisez les notifications pour recevoir les codes 2FA et accéder aux champs copiés de vos fiches.';
  const isDenied = ('Notification' in window) && Notification.permission === 'denied';
  if (isDenied) {
    deniedHelp?.classList.remove('hidden');
    grantBtn?.classList.add('hidden');
    if (skipBtn) skipBtn.textContent = 'Fermer';
  } else {
    deniedHelp?.classList.add('hidden');
    grantBtn?.classList.remove('hidden');
    if (grantBtn) grantBtn.textContent = pushActivation ? '🔔 Activer les notifications 2FA' : '🔔 Autoriser les notifications';
    if (skipBtn) skipBtn.textContent = 'Plus tard';
  }

  modal.classList.remove('hidden');
}

function requestNotificationPermissionCompat() {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val || Notification.permission || 'denied');
    };
    const timer = setTimeout(() => finish(Notification.permission || 'default'), 3500);
    try {
      const res = Notification.requestPermission();
      if (res && typeof res.then === 'function') {
        res.then((p) => {
          clearTimeout(timer);
          finish(p);
        }).catch(() => {
          clearTimeout(timer);
          finish(Notification.permission || 'denied');
        });
      } else {
        Notification.requestPermission((cbPerm) => {
          clearTimeout(timer);
          finish(cbPerm);
        });
      }
    } catch (_) {
      clearTimeout(timer);
      finish(Notification.permission || 'denied');
    }
  });
}

document.getElementById('btn-close-notif-perm')?.addEventListener('click', () => {
  closeNotifPermModal();
});
document.getElementById('btn-skip-notif-perm')?.addEventListener('click', () => {
  closeNotifPermModal();
});
document.getElementById('btn-grant-notif-perm')?.addEventListener('click', async () => {
  if (!('Notification' in window)) {
    alert('Les notifications Web ne sont pas supportées par ce navigateur.');
    closeNotifPermModal();
    return;
  }

  const noteToSend = pendingNotificationNote;
  const grantBtn = document.getElementById('btn-grant-notif-perm');
  const deniedHelp = document.getElementById('notif-perm-denied-help');
  const skipBtn = document.getElementById('btn-skip-notif-perm');

  if (pendingPushActivation && otpPushConfig && Notification.permission === 'granted') {
    try {
      const subscription = otpPushConfig.registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: otpPushConfig.publicKey
      });
      if (grantBtn) grantBtn.disabled = true;
      await registerOtpPushSubscription(subscription);
      closeNotifPermModal();
    } catch (err) {
      reportOtpPushError(err);
      if (deniedHelp) {
        deniedHelp.textContent = `Activation impossible : ${err.message}`;
        deniedHelp.classList.remove('hidden');
      }
    } finally {
      if (grantBtn) grantBtn.disabled = false;
    }
    return;
  }

  // Appeler Notification.requestPermission() immédiatement dans le geste utilisateur
  const permPromise = requestNotificationPermissionCompat();

  if (grantBtn) {
    grantBtn.disabled = true;
    grantBtn.textContent = 'Demande en cours...';
  }

  try {
    const perm = await permPromise;
    if (perm === 'granted') {
      closeNotifPermModal();
      activateOtpPush();
      if (noteToSend) {
        await sendNoteToQuickNotification(noteToSend);
      }
      return;
    }

    if (deniedHelp) {
      const diag = `(état: ${perm}, https: ${window.isSecureContext})`;
      deniedHelp.textContent = perm === 'denied'
        ? `Les notifications sont bloquées par le navigateur ou Android ${diag}. Vérifiez Paramètres Android → Applications → Chrome / Vault → Notifications.`
        : `Le navigateur n’a pas affiché la fenêtre système ${diag}. Vérifiez dans Chrome → Paramètres des sites → Notifications que "Les sites peuvent demander à envoyer des notifications" est activé.`;
      deniedHelp.classList.remove('hidden');
    }
    if (skipBtn) skipBtn.textContent = 'Fermer';
  } finally {
    if (grantBtn) {
      grantBtn.disabled = false;
      grantBtn.textContent = '🔔 Autoriser les notifications';
    }
  }
});

const quickNotifCloseTimers = new Map();

async function sendNoteToQuickNotification(noteItem, { auto = false } = {}) {
  const status = document.getElementById('vault-status');
  const filledSecrets = (Array.isArray(noteItem.secrets) ? noteItem.secrets : [])
    .map((sec, index) => ({ ...sec, index, preview: formatNotificationMaskedPreview(sec) }))
    .filter(sec => String(sec.value || '').trim() !== '');

  if (filledSecrets.length === 0) {
    if (!auto) alert('Aucun champ renseigné à envoyer en notification.');
    return;
  }

  // 1. Si une coquille native Android (WebView / Capacitor) est présente, lui déléguer la RemoteViews
  if (window.VaultNativeShell && typeof window.VaultNativeShell.showMaskedCopyNotification === 'function') {
    window.VaultNativeShell.showMaskedCopyNotification(JSON.stringify({
      entryId: noteItem.id,
      title: noteItem.name,
      timeoutMs: 60000,
      lines: filledSecrets.map(s => ({
        fieldIndex: s.index,
        label: s.label,
        maskedPreview: s.preview,
        isSensitive: s.masked !== false
      }))
    }));
    if (status) status.textContent = '🔔 Notification envoyée sur le téléphone (expire dans 60s).';
    return;
  }

  // 2. Notification système Android / OS via Web Notifications + Service Worker
  if (!('Notification' in window)) {
    alert('Les notifications ne sont pas supportées par ce navigateur.');
    return;
  }

  if (Notification.permission !== 'granted') {
    openNotifPermModal(noteItem);
    return;
  }

  try {
    const reg = await ensureServiceWorkerRegistration();
    if (reg && typeof reg.showNotification === 'function') {
      // Une notification par champ (libellé + valeur masquée + bouton Copier), comme Dashlane.
      // Envoi dans l'ordre inverse car Android affiche la plus récente en haut.
      const ordered = [...filledSecrets].reverse();
      for (let i = 0; i < ordered.length; i++) {
        const s = ordered[i];
        await reg.showNotification(`${noteItem.name} · ${s.label}`, {
          body: s.preview,
          tag: `vault-quick-${noteItem.id}-${s.index}`,
          renotify: true,
          silent: true,
          requireInteraction: false,
          data: { entryId: noteItem.id, fieldIndex: s.index },
          actions: [{ action: `copy_${s.index}`, title: 'Copier' }]
        });
      }

      // Fermeture 60 s après le dernier envoi : le Service Worker (survit à la mise en arrière-plan) et un filet de sécurité dans la page
      const sw = reg.active || navigator.serviceWorker.controller;
      if (sw) sw.postMessage({ type: 'VAULT_NOTIF_AUTOCLOSE', entryId: noteItem.id, delayMs: 60000 });
      clearTimeout(quickNotifCloseTimers.get(noteItem.id));
      quickNotifCloseTimers.set(noteItem.id, setTimeout(async () => {
        try {
          const notifs = await reg.getNotifications();
          notifs
            .filter(n => n.data && n.data.entryId === noteItem.id && String(n.tag || '').startsWith('vault-quick-'))
            .forEach(n => n.close());
        } catch (_) {}
      }, 60000));
    } else {
      const bodyLines = filledSecrets.map(s => `${s.label} : ${s.preview}`).join('\n');
      // Fallback navigateur desktop sans Service Worker
      const n = new Notification(`🔒 ${noteItem.name}`, {
        body: bodyLines,
        tag: `vault-quick-${noteItem.id}`,
        silent: true
      });
      setTimeout(() => n.close(), 60000);
    }

    if (status && !auto) status.textContent = '🔔 Notification envoyée sur votre appareil (expire dans 60s).';
  } catch (err) {
    if (status) status.textContent = 'Erreur notification : ' + err.message;
    alert('Impossible d’envoyer la notification : ' + err.message);
  }
}

// Réception des clics sur les boutons d'action "Copier" de la notification système (Service Worker -> Client)
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', async (event) => {
    const msg = event.data;
    if (!msg || msg.type !== 'VAULT_NOTIF_ACTION') return;
    const noteItem = vaultData.files.find(f => f.id === msg.entryId);
    if (!noteItem) return;

    if (!msg.action) {
      if (noteItem.kind === 'note') openViewNoteModal(noteItem);
      else openDocumentModal(noteItem);
      return;
    }
    if (noteItem.kind !== 'note') return;

    if (!Array.isArray(noteItem.secrets)) return;
    let targetIndex = 0;
    if (typeof msg.action === 'string' && msg.action.startsWith('copy_')) {
      targetIndex = parseInt(msg.action.replace('copy_', ''), 10) || 0;
    }
    const targetSecret = noteItem.secrets[targetIndex] || noteItem.secrets.find(s => String(s.value || '').trim() !== '');
    if (targetSecret && targetSecret.value) {
      await copyToClipboard(targetSecret.value, null, '✅', targetSecret.masked !== false);
      const status = document.getElementById('vault-status');
      if (status) status.textContent = `✅ "${targetSecret.label}" copié dans le presse-papiers (effacement auto dans 30s).`;
    }
  });
}

function escapeHtml(str) {
  return (str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderLightMarkdown(md) {
  if (!md || !md.trim()) return '';
  const lines = escapeHtml(md).split(/\r?\n/);
  const html = [];
  let inList = false;

  const formatInline = (text) =>
    text
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/\*([^*]+)\*/g, '<em>$1</em>');

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      if (inList) { html.push('</ul>'); inList = false; }
      continue;
    }
    if (line.startsWith('### ')) {
      if (inList) { html.push('</ul>'); inList = false; }
      html.push(`<h3>${formatInline(line.slice(4))}</h3>`);
    } else if (line.startsWith('## ')) {
      if (inList) { html.push('</ul>'); inList = false; }
      html.push(`<h2>${formatInline(line.slice(3))}</h2>`);
    } else if (line.startsWith('# ')) {
      if (inList) { html.push('</ul>'); inList = false; }
      html.push(`<h1>${formatInline(line.slice(2))}</h1>`);
    } else if (line.startsWith('- ') || line.startsWith('* ')) {
      if (!inList) { html.push('<ul>'); inList = true; }
      html.push(`<li>${formatInline(line.slice(2))}</li>`);
    } else {
      if (inList) { html.push('</ul>'); inList = false; }
      html.push(`<p>${formatInline(rawLine)}</p>`);
    }
  }
  if (inList) html.push('</ul>');
  return html.join('');
}

function formatNirPattern(str) {
  const clean = String(str || '').replace(/\s+/g, '');
  if (!clean) return '';
  // Formatage en blocs : 1 - 2 - 2 - 3 - 3 - 3 (* ** ** *** *** ***)
  const lens = [1, 2, 2, 3, 3, 3];
  const parts = [];
  let pos = 0;
  for (const len of lens) {
    if (pos >= clean.length) break;
    parts.push(clean.slice(pos, pos + len));
    pos += len;
  }
  if (pos < clean.length) {
    parts.push(clean.slice(pos));
  }
  return parts.join(' ');
}

function formatDashlaneFieldValue(sec, revealed) {
  const raw = String(sec.value || '').trim();
  if (!raw) return '';
  const lbl = (sec.label || '').toLowerCase();
  const isCard = sec.format === 'card' || lbl.includes('numéro de carte');
  const isIban = sec.format === 'iban' || lbl.includes('iban');
  const isNir = sec.format === 'nir' || lbl.includes('sécurité sociale');

  if (!revealed) {
    if (isCard && raw.replace(/\s+/g, '').length >= 8) {
      const clean = raw.replace(/\s+/g, '');
      return `•••• •••• •••• ${clean.slice(-4)}`;
    }
    if (isNir) {
      return '* ** ** *** *** ***';
    }
    return '••••••••••••';
  }

  if (isCard || isIban) {
    return raw.replace(/\s+/g, '').replace(/(.{4})/g, '$1 ').trim();
  }
  if (isNir) {
    return formatNirPattern(raw);
  }
  return raw;
}

function cleanTemplateTypeLabel(tpl) {
  if (!tpl) return 'NOTE SÉCURISÉE';
  const raw = tpl.title || (tpl.label || '').replace(/^[^\p{L}\p{N}]+/u, '').trim() || 'Note sécurisée';
  return raw.toUpperCase();
}

function openViewNoteModal(noteItem) {
  const tpl = NOTE_TEMPLATES.find(t => t.id === noteItem.templateId) || NOTE_TEMPLATES.find(t => t.id === 'libre');
  const bannerColor = noteItem.color || tpl?.color || '#0e6472';
  const bannerIcon = tpl?.icon || ((noteItem.secrets && noteItem.secrets.length > 0) ? '🔐' : '🗒️');

  // 1 = Catégorie principale en haut de la modale (ex: MOYEN DE PAIEMENT)
  const topCategoryLabel = (tpl?.category || 'Note sécurisée').toUpperCase();
  // 2 = Type d'élément dans le bandeau de couleur (ex: COMPTE BANCAIRE (RIB / IBAN), CARTE BANCAIRE...)
  const elementTypeLabel = cleanTemplateTypeLabel(tpl);

  const titleEl = document.getElementById('view-note-title');
  if (titleEl) titleEl.textContent = topCategoryLabel;

  const bannerEl = document.getElementById('view-note-banner');
  if (bannerEl) {
    bannerEl.style.background = bannerColor;
    bannerEl.innerHTML = `
      <div class="dl-banner-icon">${bannerIcon}</div>
      <div class="dl-banner-meta">
        <div class="dl-banner-cat">${escapeHtml(elementTypeLabel)}</div>
        <div class="dl-banner-title">${escapeHtml(noteItem.name)}</div>
      </div>
    `;
  }

  const secretsContainer = document.getElementById('view-note-secrets');
  if (secretsContainer) {
    secretsContainer.innerHTML = '';
    const secrets = (Array.isArray(noteItem.secrets) ? noteItem.secrets : [])
      .filter(sec => String(sec.value || '').trim() !== '');
    if (secrets.length > 0) {
      secretsContainer.classList.remove('hidden');
      secrets.forEach((sec) => {
        const item = document.createElement('div');
        item.className = 'dl-field-item';

        const left = document.createElement('div');
        left.className = 'dl-field-left';

        const lbl = document.createElement('div');
        lbl.className = 'dl-field-label';
        lbl.textContent = sec.label || 'Champ';

        const val = document.createElement('div');
        const isMono = Boolean(sec.mono || sec.masked || /\d{3,}/.test(sec.value || ''));
        val.className = 'dl-field-val' + (isMono ? ' mono' : '');
        const isMasked = sec.masked !== false;
        let revealed = !isMasked;
        val.textContent = formatDashlaneFieldValue(sec, revealed);

        left.append(lbl, val);

        const actions = document.createElement('div');
        actions.className = 'dl-field-actions';

        if (isMasked) {
          const btnToggle = document.createElement('button');
          btnToggle.className = 'icon-btn';
          btnToggle.textContent = '👁️';
          btnToggle.title = 'Afficher / Masquer';
          btnToggle.onclick = () => {
            revealed = !revealed;
            val.textContent = formatDashlaneFieldValue(sec, revealed);
            btnToggle.textContent = revealed ? '🙈' : '👁️';
          };
          actions.appendChild(btnToggle);
        }

        const btnCopy = document.createElement('button');
        btnCopy.className = 'icon-btn';
        btnCopy.innerHTML = ICON_COPY_SVG;
        btnCopy.title = `Copier ${sec.label || 'le champ'}`;
        btnCopy.onclick = () => {
          copyToClipboard(sec.value, btnCopy, '✅');
          sendNoteToQuickNotification(noteItem, { auto: true });
        };
        actions.appendChild(btnCopy);

        item.append(left, actions);
        secretsContainer.appendChild(item);
      });
    } else {
      secretsContainer.classList.add('hidden');
    }
  }

  const bodyEl = document.getElementById('view-note-body');
  if (bodyEl) {
    if (noteItem.content && noteItem.content.trim()) {
      bodyEl.innerHTML = renderLightMarkdown(noteItem.content);
      const copyBodyBtn = document.createElement('button');
      copyBodyBtn.className = 'icon-btn markdown-copy-btn';
      copyBodyBtn.innerHTML = ICON_COPY_SVG;
      copyBodyBtn.title = 'Copier le texte de la note';
      copyBodyBtn.onclick = () => copyToClipboard(noteItem.content, copyBodyBtn, '✅');
      bodyEl.appendChild(copyBodyBtn);
      bodyEl.classList.remove('hidden');
    } else {
      bodyEl.innerHTML = '';
      bodyEl.classList.add('hidden');
    }
  }

  const attachmentsContainer = document.getElementById('view-note-attachments');
  if (attachmentsContainer) {
    attachmentsContainer.innerHTML = '';
    const attachments = Array.isArray(noteItem.attachments) ? noteItem.attachments : [];
    if (attachments.length > 0) {
      attachmentsContainer.classList.remove('hidden');
      const titleDiv = document.createElement('div');
      titleDiv.className = 'note-attachments-title';
      titleDiv.textContent = `📎 Pièces jointes (${attachments.length})`;
      attachmentsContainer.appendChild(titleDiv);

      attachments.forEach((att) => {
        const mime = inferMimeType(att);
        const row = document.createElement('div');
        row.className = 'note-attachment-row';

        const info = document.createElement('div');
        info.className = 'note-attachment-info';
        info.title = 'Cliquer pour visualiser dans l’application';
        info.innerHTML = `
          <span style="font-size:17px;">${getFileIcon(mime)}</span>
          <span class="note-attachment-name">${escapeHtml(att.name)}</span>
          <span class="note-attachment-size">(${formatFileSize(att.size)})</span>
        `;

        const viewAttachment = async () => {
          const status = document.getElementById('vault-status');
          try {
            status.textContent = `Déchiffrement de ${att.name}...`;
            showLoadingOverlay(`Déchiffrement de ${att.name}...`);
            const decBuffer = await downloadDecryptedFile(att.id, att);
            const blob = new Blob([decBuffer], { type: mime });
            if (currentPreviewUrl) revokeBlobUrl(currentPreviewUrl);
            currentPreviewUrl = createBlobUrl(blob);
            status.textContent = '';
            await openFileViewer(att, mime, decBuffer);
          } catch (err) {
            status.textContent = 'Erreur : ' + err.message;
          } finally {
            hideLoadingOverlay();
          }
        };

        info.onclick = viewAttachment;

        const actions = document.createElement('div');
        actions.className = 'note-attachment-actions';

        const btnView = document.createElement('button');
        btnView.className = 'icon-btn';
        btnView.textContent = '👁️';
        btnView.title = 'Visualiser';
        btnView.onclick = viewAttachment;

        const btnDl = document.createElement('button');
        btnDl.className = 'icon-btn';
        btnDl.textContent = '⬇️';
        btnDl.title = 'Télécharger';
        btnDl.onclick = async () => {
          const status = document.getElementById('vault-status');
          try {
            status.textContent = `Déchiffrement de ${att.name}...`;
            showLoadingOverlay(`Déchiffrement de ${att.name}...`);
            const decBuffer = await downloadDecryptedFile(att.id, att);
            const blob = new Blob([decBuffer], { type: mime });
            const url = createBlobUrl(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = att.name;
            document.body.appendChild(a);
            suspendAutoLock(20000);
            a.click();
            a.remove();
            setTimeout(() => revokeBlobUrl(url), 4000);
            status.textContent = '';
          } catch (err) {
            status.textContent = 'Erreur : ' + err.message;
          } finally {
            hideLoadingOverlay();
          }
        };

        actions.append(btnView, btnDl);
        row.append(info, actions);
        attachmentsContainer.appendChild(row);
      });
    } else {
      attachmentsContainer.classList.add('hidden');
    }
  }

  const folderName = vaultData.folders.find(fld => fld.id === noteItem.folderId)?.name || 'Non classé';

  const detailsEl = document.getElementById('view-note-details');
  if (detailsEl) {
    detailsEl.innerHTML = `
      <div class="details-label">Personne</div>
      <div class="details-value">${personLabel(noteItem.personId) ? '👤 ' + escapeHtml(personLabel(noteItem.personId)) : 'Non attribuée'}</div>
      <div class="details-label">Dossier</div>
      <div class="details-value">📁 ${escapeHtml(folderName)}</div>
      <div class="details-label">Modifié le</div>
      <div class="details-value">${escapeHtml(noteItem.date)}</div>
    `;
  }

  const btnEdit = document.getElementById('btn-edit-from-view-note');
  if (btnEdit) {
    btnEdit.onclick = () => {
      closeViewNoteModal();
      openEditNoteModal(noteItem);
    };
  }

  const btnDelete = document.getElementById('btn-delete-from-view-note');
  if (btnDelete) {
    btnDelete.onclick = async () => {
      closeViewNoteModal();
      await deleteFileProtected(noteItem);
    };
  }

  renderLinkedSection(document.getElementById('view-note-linked'), noteItem);
  document.getElementById('view-note-modal')?.classList.remove('hidden');
}

function closeViewNoteModal() {
  if (!linkNavigating) linkNavStack = [];
  document.getElementById('view-note-linked')?.replaceChildren();
  document.getElementById('view-note-modal')?.classList.add('hidden');
  const secretsContainer = document.getElementById('view-note-secrets');
  if (secretsContainer) secretsContainer.innerHTML = '';
  const attachmentsContainer = document.getElementById('view-note-attachments');
  if (attachmentsContainer) attachmentsContainer.innerHTML = '';
  const bodyEl = document.getElementById('view-note-body');
  if (bodyEl) bodyEl.innerHTML = '';
}

document.getElementById('btn-close-view-note')?.addEventListener('click', closeViewNoteModal);

function addSecretEditorRow(container, initial = { label: '', value: '', masked: true, fixed: false }) {
  const row = document.createElement('div');
  row.className = 'secret-edit-row';
  const isFixed = Boolean(initial.fixed && initial.label);
  row.dataset.fixed = isFixed ? 'true' : 'false';
  if (initial.mono) row.dataset.mono = 'true';
  if (initial.format) row.dataset.format = initial.format;

  let labelInput = null;
  if (isFixed) {
    const fixedLbl = document.createElement('div');
    fixedLbl.className = 'secret-edit-label-fixed';
    fixedLbl.textContent = initial.label;
    row.dataset.label = initial.label;
    row.appendChild(fixedLbl);
  } else {
    labelInput = document.createElement('input');
    labelInput.type = 'text';
    labelInput.className = 'secret-edit-label-input';
    labelInput.placeholder = 'Nom du champ personnalisé (ex: Code secondaire, N° série...)';
    labelInput.value = initial.label || '';
    row.appendChild(labelInput);
  }

  const valWrap = document.createElement('div');
  valWrap.className = 'secret-edit-val-wrap';

  const valueInput = document.createElement('input');
  valueInput.type = initial.masked !== false ? 'password' : 'text';
  valueInput.className = 'secret-edit-value-input';
  valueInput.placeholder = initial.label ? `Saisir ${initial.label.toLowerCase()}...` : 'Valeur...';
  valueInput.value = initial.value || '';

  const toggleMaskBtn = document.createElement('button');
  toggleMaskBtn.type = 'button';
  toggleMaskBtn.className = 'icon-btn';
  toggleMaskBtn.textContent = initial.masked !== false ? '🔒' : '👁️';
  toggleMaskBtn.title = 'Basculer masquage •••••• par défaut';
  toggleMaskBtn.dataset.masked = initial.masked !== false ? 'true' : 'false';
  toggleMaskBtn.onclick = () => {
    const isNowMasked = toggleMaskBtn.dataset.masked !== 'true';
    toggleMaskBtn.dataset.masked = isNowMasked ? 'true' : 'false';
    valueInput.type = isNowMasked ? 'password' : 'text';
    toggleMaskBtn.textContent = isNowMasked ? '🔒' : '👁️';
  };

  valWrap.append(valueInput, toggleMaskBtn);

  if (!isFixed) {
    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'icon-btn danger';
    removeBtn.textContent = '✕';
    removeBtn.title = 'Retirer ce champ personnalisé';
    removeBtn.onclick = () => row.remove();
    valWrap.appendChild(removeBtn);
  }

  row.appendChild(valWrap);
  container.appendChild(row);
}

function openEditNoteModal(existingNote = null, presetTemplateId = null) {
  const isNew = !existingNote;
  const currentTemplateId = presetTemplateId || existingNote?.templateId || 'libre';
  const initialTpl = NOTE_TEMPLATES.find(t => t.id === currentTemplateId) || NOTE_TEMPLATES.find(t => t.id === 'libre') || NOTE_TEMPLATES[0];
  let currentColor = existingNote?.color || initialTpl.color || '#0e6472';

  const heading = document.getElementById('edit-note-heading');
  if (heading) {
    heading.textContent = isNew ? initialTpl.label : `Modifier : ${initialTpl.label}`;
  }

  const titleInput = document.getElementById('note-title-input');
  if (titleInput) titleInput.value = existingNote ? existingNote.name : (initialTpl.title || '');

  const tagsInput = document.getElementById('note-tags-input');
  if (tagsInput) tagsInput.value = existingNote ? (existingNote.tags || []).join(', ') : (initialTpl.tags || '');

  const contentInput = document.getElementById('note-content-input');
  if (contentInput) contentInput.value = existingNote ? (existingNote.content || '') : (initialTpl.content || '');

  const folderSelect = document.getElementById('note-folder-select');
  const defaultFolderId = existingNote
    ? existingNote.folderId
    : (activeFolderId !== 'all' ? activeFolderId : null);

  if (folderSelect) {
    folderSelect.innerHTML = '<option value="">Non classé</option>';
    vaultData.folders.forEach((fld) => {
      const opt = document.createElement('option');
      opt.value = fld.id;
      opt.textContent = fld.name;
      if (defaultFolderId === fld.id) opt.selected = true;
      folderSelect.appendChild(opt);
    });
  }

  const personSelectNote = document.getElementById('note-person-select');
  if (personSelectNote) {
    personSelectNote.innerHTML = '';
    personSelectNote.add(new Option('Non attribuée', ''));
    vaultData.people.forEach((p) => personSelectNote.add(new Option('👤 ' + p.name, p.id)));
    personSelectNote.value = existingNote
      ? (getPerson(existingNote.personId) ? existingNote.personId : '')
      : (defaultPersonForNew() || '');
  }

  const colorsBar = document.getElementById('note-colors-bar');
  const renderColorDots = () => {
    if (!colorsBar) return;
    colorsBar.innerHTML = '';
    DASHLANE_COLORS.forEach((c) => {
      const dot = document.createElement('button');
      dot.type = 'button';
      dot.className = 'dl-color-dot' + (currentColor === c.hex ? ' active' : '');
      dot.style.background = c.hex;
      dot.title = c.label;
      dot.onclick = () => {
        currentColor = c.hex;
        renderColorDots();
      };
      colorsBar.appendChild(dot);
    });
  };
  renderColorDots();

  const secretsLabel = document.getElementById('note-secrets-label');
  if (secretsLabel) {
    secretsLabel.textContent = (initialTpl.fields && initialTpl.fields.length > 0)
      ? `Champs ${initialTpl.category || initialTpl.label}`
      : 'Champs personnalisés';
  }

  const secretsEditor = document.getElementById('note-secrets-editor');
  if (secretsEditor) {
    secretsEditor.innerHTML = '';
    const tplFieldLabels = new Set((initialTpl.fields || []).map(f => (f.label || '').toLowerCase()));
    const existingSecrets = existingNote && Array.isArray(existingNote.secrets) ? existingNote.secrets : [];

    if (existingSecrets.length > 0) {
      // S'assurer que tous les champs figés du modèle sont présents et figés, puis ajouter les champs personnalisés éventuels
      const existingByLabel = new Map();
      const customSecrets = [];
      existingSecrets.forEach((s) => {
        const key = (s.label || '').toLowerCase();
        if (tplFieldLabels.has(key) && !existingByLabel.has(key)) {
          existingByLabel.set(key, s);
        } else {
          customSecrets.push(s);
        }
      });

      (initialTpl.fields || []).forEach((tplField) => {
        const saved = existingByLabel.get((tplField.label || '').toLowerCase());
        addSecretEditorRow(secretsEditor, {
          label: tplField.label,
          value: saved ? saved.value : (tplField.value || ''),
          masked: saved ? saved.masked : tplField.masked,
          mono: tplField.mono,
          format: tplField.format,
          fixed: true
        });
      });

      customSecrets.forEach((s) => {
        addSecretEditorRow(secretsEditor, { ...s, fixed: false });
      });
    } else if (initialTpl.fields && initialTpl.fields.length > 0) {
      initialTpl.fields.forEach((f) => {
        addSecretEditorRow(secretsEditor, { ...f, fixed: true });
      });
    }
  }

  const btnAddRow = document.getElementById('btn-add-secret-row');
  if (btnAddRow && secretsEditor) {
    btnAddRow.onclick = () => addSecretEditorRow(secretsEditor, { label: '', value: '', masked: true, fixed: false });
  }

  // Gestion des pièces jointes sur la note (ex: PDF de RIB, scan CNI...)
  const keptExistingAttachments = existingNote && Array.isArray(existingNote.attachments)
    ? existingNote.attachments.map(a => ({ ...a }))
    : [];
  const removedAttachments = [];
  const pendingFilesToUpload = [];

  const attachmentsEditor = document.getElementById('note-attachments-editor');
  const attachInput = document.getElementById('note-attachment-input');
  const btnAttachFile = document.getElementById('btn-attach-note-file');

  const renderAttachmentsEditor = () => {
    if (!attachmentsEditor) return;
    attachmentsEditor.innerHTML = '';

    keptExistingAttachments.forEach((att, idx) => {
      const row = document.createElement('div');
      row.className = 'note-attachment-row';
      row.innerHTML = `
        <div class="note-attachment-info" style="cursor:default;">
          <span>${getFileIcon(inferMimeType(att))}</span>
          <span class="note-attachment-name">${escapeHtml(att.name)}</span>
          <span class="note-attachment-size">(${formatFileSize(att.size)})</span>
        </div>
      `;
      const btnRem = document.createElement('button');
      btnRem.type = 'button';
      btnRem.className = 'icon-btn danger';
      btnRem.textContent = '✕';
      btnRem.title = 'Retirer cette pièce jointe';
      btnRem.onclick = () => {
        if (att.id) removedAttachments.push(att);
        keptExistingAttachments.splice(idx, 1);
        renderAttachmentsEditor();
      };
      row.appendChild(btnRem);
      attachmentsEditor.appendChild(row);
    });

    pendingFilesToUpload.forEach((fileObj, idx) => {
      const row = document.createElement('div');
      row.className = 'note-attachment-row';
      row.innerHTML = `
        <div class="note-attachment-info" style="cursor:default;">
          <span>${getFileIcon(inferMimeType(fileObj))}</span>
          <span class="note-attachment-name">${escapeHtml(fileObj.name)}</span>
          <span class="note-attachment-size">(${formatFileSize(fileObj.size)} • à chiffrer)</span>
        </div>
      `;
      const btnRem = document.createElement('button');
      btnRem.type = 'button';
      btnRem.className = 'icon-btn danger';
      btnRem.textContent = '✕';
      btnRem.title = 'Annuler cet ajout';
      btnRem.onclick = () => {
        pendingFilesToUpload.splice(idx, 1);
        renderAttachmentsEditor();
      };
      row.appendChild(btnRem);
      attachmentsEditor.appendChild(row);
    });
  };
  renderAttachmentsEditor();

  // Analyse OCR dès l'ajout d'un fichier : indexation pour la recherche + préremplissage des champs vides
  // des fiches qui s'y prêtent (CNI, passeport, permis, RIB, carte bancaire, sécu, impôts)
  const ocrStatusEl = document.getElementById('note-ocr-status');
  const ocrTextEl = ocrStatusEl?.querySelector('.note-ocr-text');
  const ocrBarEl = ocrStatusEl?.querySelector('.note-ocr-bar');
  const ocrResults = new Map();
  let analysisChain = Promise.resolve();
  let analysisCount = 0;
  ocrStatusEl?.classList.add('hidden');

  const showOcrStatus = (text, { busy = false, kind = '' } = {}) => {
    if (!ocrStatusEl) return;
    ocrStatusEl.classList.remove('hidden');
    ocrStatusEl.dataset.kind = kind;
    if (ocrTextEl) ocrTextEl.textContent = text;
    ocrBarEl?.classList.toggle('hidden', !busy);
  };

  const fillFieldsFromOcr = (fields) => {
    let filled = 0;
    secretsEditor?.querySelectorAll('.secret-edit-row').forEach((row) => {
      const value = row.dataset.label ? fields[row.dataset.label] : null;
      const input = row.querySelector('.secret-edit-value-input');
      if (!value || !input || input.value.trim() !== '') return;
      input.value = value;
      row.classList.add('ocr-filled');
      input.addEventListener('input', () => row.classList.remove('ocr-filled'), { once: true });
      filled++;
    });
    return filled;
  };

  const analyzeAttachment = (file) => {
    analysisCount++;
    analysisChain = analysisChain.then(async () => {
      let message = null;
      try {
        const meta = { name: file.name, type: file.type, size: file.size };
        if (!isOcrEligible(meta)) return;
        showOcrStatus(`Analyse de « ${file.name} »…`, { busy: true });
        const text = await extractSearchableText(await file.arrayBuffer(), inferMimeType(meta), file.name, (msg) => {
          showOcrStatus(msg, { busy: true });
        });
        ocrResults.set(file, text || '');
        if (supportsOcrFill(currentTemplateId) && text) {
          const filled = fillFieldsFromOcr(extractTemplateFields(currentTemplateId, text));
          message = filled > 0
            ? `✨ ${filled} champ${filled > 1 ? 's' : ''} rempli${filled > 1 ? 's' : ''} depuis « ${file.name} » : vérifiez-les avant d’enregistrer.`
            : `Aucun champ reconnu dans « ${file.name} » : remplissez-les à la main.`;
        }
      } catch (_) {
        // L'OCR est facultatif : on n'empêche jamais l'enregistrement de la fiche
      } finally {
        analysisCount--;
        if (analysisCount === 0) {
          if (message) showOcrStatus(message, { kind: 'done' });
          else ocrStatusEl?.classList.add('hidden');
        }
      }
    });
  };

  if (btnAttachFile && attachInput) {
    btnAttachFile.onclick = () => attachInput.click();
    attachInput.onchange = (e) => {
      const selected = Array.from(e.target.files || []);
      selected.forEach((f) => {
        pendingFilesToUpload.push(f);
        analyzeAttachment(f);
      });
      attachInput.value = '';
      renderAttachmentsEditor();
    };
  }

  const btnSave = document.getElementById('btn-save-note');
  const SAVE_NOTE_LABEL = '🔒 Chiffrer et enregistrer';
  if (btnSave) {
    btnSave.disabled = false;
    btnSave.textContent = SAVE_NOTE_LABEL;
    btnSave.onclick = async () => {
      const title = titleInput?.value.trim();
      if (!title) {
        alert('Veuillez donner un nom à cet élément.');
        titleInput?.focus();
        return;
      }

      // Les champs préremplis par l'OCR doivent être pris en compte : on attend la fin de l'analyse en cours
      if (analysisCount > 0) {
        btnSave.disabled = true;
        btnSave.textContent = 'Analyse du document…';
        try { await analysisChain; } finally {
          btnSave.disabled = false;
          btnSave.textContent = SAVE_NOTE_LABEL;
        }
      }

      const secrets = [];
      secretsEditor?.querySelectorAll('.secret-edit-row').forEach((row) => {
        const isFixed = row.dataset.fixed === 'true';
        const label = isFixed
          ? (row.dataset.label || '')
          : (row.querySelector('.secret-edit-label-input')?.value.trim() || '');
        const value = row.querySelector('.secret-edit-value-input')?.value || '';
        const maskBtn = row.querySelector('button[data-masked]');
        const masked = maskBtn ? maskBtn.dataset.masked === 'true' : true;
        const mono = row.dataset.mono === 'true';
        const format = row.dataset.format || undefined;

        if (isFixed || label || value) {
          secrets.push({ label: label || 'Champ', value, masked, mono, format, fixed: isFixed });
        }
      });

      const content = contentInput?.value || '';
      const folderId = folderSelect?.value || null;
      const personId = personSelectNote?.value || null;
      const tags = parseTagsInput(tagsInput?.value || '');
      const dateStr = new Date().toLocaleDateString('fr-FR');

      const status = document.getElementById('vault-status');
      btnSave.disabled = true;
      try {
        // Chiffrement et envoi des nouvelles pièces jointes via la file d'attente (barre de progression, nouvelles tentatives)
        const uploadedAttachments = [];
        if (pendingFilesToUpload.length > 0) {
          btnSave.textContent = `Envoi des pièces jointes (${pendingFilesToUpload.length})…`;
          const results = await enqueueFiles([...pendingFilesToUpload], { silent: true });
          const failed = results.find((r) => !r?.ok);
          if (failed) {
            await Promise.all(results.filter((r) => r?.ok).map((r) => deleteStoredFile(r.fileId, { chunks: r.chunks }).catch(() => {})));
            throw new Error(failed.cancelled ? 'Envoi annulé.' : `Échec de l’envoi d’une pièce jointe (${failed.error || 'erreur réseau'}).`);
          }
          results.forEach((r) => {
            const attMeta = { id: r.fileId, name: r.file.name, type: r.file.type, size: r.file.size, date: dateStr };
            if (r.chunks) {
              attMeta.chunks = r.chunks;
              attMeta.chunkSize = CHUNK_SIZE;
            }
            if (ocrResults.has(r.file)) attMeta.ocrText = ocrResults.get(r.file);
            uploadedAttachments.push(attMeta);
          });
        }

        const finalAttachments = [...keptExistingAttachments, ...uploadedAttachments];

        btnSave.textContent = 'Sauvegarde de la fiche…';
        if (existingNote) {
          existingNote.name = title;
          existingNote.templateId = currentTemplateId;
          existingNote.color = currentColor;
          existingNote.folderId = folderId;
          if (personId) existingNote.personId = personId; else delete existingNote.personId;
          existingNote.tags = tags;
          existingNote.secrets = secrets;
          existingNote.attachments = finalAttachments;
          existingNote.content = content;
          existingNote.date = dateStr;
        } else {
          vaultData.files.unshift({
            id: crypto.randomUUID(),
            kind: 'note',
            templateId: currentTemplateId,
            color: currentColor,
            name: title,
            folderId,
            personId: personId || undefined,
            tags,
            secrets,
            attachments: finalAttachments,
            content,
            date: dateStr
          });
        }
        await saveVault();

        // Suppression sur S3 des pièces jointes retirées, seulement une fois la fiche enregistrée
        for (const removed of removedAttachments) {
          await deleteStoredFile(removed.id, removed).catch(() => {});
        }

        closeEditNoteModal();
        renderFiles();
        status.textContent = '';
      } catch (err) {
        showOcrStatus('Erreur : ' + err.message, { kind: 'error' });
        status.textContent = 'Erreur : ' + err.message;
      } finally {
        btnSave.disabled = false;
        btnSave.textContent = SAVE_NOTE_LABEL;
      }
    };
  }

  document.getElementById('edit-note-modal')?.classList.remove('hidden');
  titleInput?.focus();
}

function closeEditNoteModal() {
  document.getElementById('edit-note-modal')?.classList.add('hidden');
}

document.getElementById('btn-close-edit-note')?.addEventListener('click', closeEditNoteModal);

// Fermer la fiche / modale en cliquant en dehors (sur l'arrière-plan flouté)
[
  { id: 'open-modal', close: closeOpenModal },
  { id: 'view-note-modal', close: closeViewNoteModal },
  { id: 'edit-file-modal', close: () => document.getElementById('edit-file-modal')?.classList.add('hidden') },
  { id: 'edit-note-modal', close: closeEditNoteModal },
  { id: 'notif-perm-modal', close: closeNotifPermModal }
].forEach(({ id, close }) => {
  const backdrop = document.getElementById(id);
  backdrop?.addEventListener('click', (e) => {
    if (e.target === backdrop) close();
  });
});

// --- MENU "+ AJOUTER" HIÉRARCHIQUE (CATÉGORIES & SOUS-CATÉGORIES DASHLANE + FICHIERS) ---
function initAddMenu() {
  const btnOpen = document.getElementById('btn-open-add-menu');
  const dropdown = document.getElementById('add-menu-dropdown');
  const wrapper = document.getElementById('add-menu-wrapper');
  if (!btnOpen || !dropdown || !wrapper) return;

  const closeMenu = () => dropdown.classList.add('hidden');

  const buildMenu = () => {
    dropdown.innerHTML = '';

    // 1. Importer Fichier(s) (PDF, Photos, Scans...)
    const fileBtn = document.createElement('button');
    fileBtn.type = 'button';
    fileBtn.className = 'add-menu-item';
    fileBtn.innerHTML = `
      <span class="add-menu-item-left"><span>📎</span><span>Importer Fichier(s) (PDF, Image...)</span></span>
    `;
    fileBtn.onclick = () => {
      closeMenu();
      document.getElementById('file-input')?.click();
    };
    dropdown.appendChild(fileBtn);

    const div = document.createElement('div');
    div.className = 'add-menu-divider';
    dropdown.appendChild(div);

    // 2. Catégories Dashlane avec sous-catégories dépliables
    ADD_MENU_CATEGORIES.forEach((cat) => {
      const groupWrap = document.createElement('div');
      groupWrap.className = 'add-menu-group';

      const catBtn = document.createElement('button');
      catBtn.type = 'button';
      catBtn.className = 'add-menu-item';
      catBtn.innerHTML = `
        <span class="add-menu-item-left"><span>${cat.icon}</span><span>${escapeHtml(cat.label)}</span></span>
        <span class="add-chevron">▸</span>
      `;

      const subMenu = document.createElement('div');
      subMenu.className = 'add-submenu hidden';

      cat.templates.forEach((tplId) => {
        const tpl = NOTE_TEMPLATES.find(t => t.id === tplId);
        if (!tpl) return;
        const subBtn = document.createElement('button');
        subBtn.type = 'button';
        subBtn.className = 'add-submenu-item';
        subBtn.innerHTML = `<span>${tpl.label}</span>`;
        subBtn.onclick = (e) => {
          e.stopPropagation();
          closeMenu();
          openEditNoteModal(null, tpl.id);
        };
        subMenu.appendChild(subBtn);
      });

      catBtn.onclick = (e) => {
        e.stopPropagation();
        const isOpen = !subMenu.classList.contains('hidden');
        dropdown.querySelectorAll('.add-submenu').forEach(el => el.classList.add('hidden'));
        dropdown.querySelectorAll('.add-menu-group').forEach(el => el.classList.remove('open'));
        if (!isOpen) {
          subMenu.classList.remove('hidden');
          groupWrap.classList.add('open');
        }
      };

      groupWrap.append(catBtn, subMenu);
      dropdown.appendChild(groupWrap);
    });
  };

  btnOpen.onclick = (e) => {
    e.stopPropagation();
    const isHidden = dropdown.classList.contains('hidden');
    if (isHidden) {
      buildMenu();
      dropdown.classList.remove('hidden');
    } else {
      closeMenu();
    }
  };

  document.addEventListener('click', (e) => {
    if (!wrapper.contains(e.target)) closeMenu();
  });
}
initAddMenu();

// --- AJOUT DE FICHIER(S) : chiffrement, envoi et reprise gérés par upload-queue.js ---
configureUploadQueue({
  // Appelé dès qu'un fichier est entièrement envoyé : on l'indexe (OCR si raisonnable) et on enregistre l'index chiffré
  onFileDone: async ({ file, fileId, chunks }, context) => {
    const status = document.getElementById('vault-status');
    if (!vaultData.files.some((f) => f.id === fileId)) {
      const newEntry = {
        id: fileId,
        name: file.name,
        type: file.type,
        size: file.size,
        folderId: context?.folderId || null,
        personId: context?.personId || undefined,
        tags: [],
        date: new Date().toLocaleDateString('fr-FR')
      };
      if (chunks) {
        newEntry.chunks = chunks;
        newEntry.chunkSize = CHUNK_SIZE;
      }

      if (isOcrEligible(newEntry) && vaultData.settings?.ocrOnUpload !== false) {
        status.textContent = `Extraction texte / OCR de ${file.name}...`;
        const mime = inferMimeType(newEntry);
        const info = {};
        newEntry.ocrText = await extractSearchableText(await file.arrayBuffer(), mime, file.name, (msg) => {
          status.textContent = msg;
        }, { info });
        if (info.pagesTotal && info.pagesDone < info.pagesTotal) newEntry.ocrPages = { done: info.pagesDone, total: info.pagesTotal };
        applyAutoExpiry(newEntry);
      }
      vaultData.files.unshift(newEntry);
    }

    status.textContent = 'Mise à jour de l\'index chiffré...';
    await saveVault();
    renderFiles();
    updateOcrIndexButton();
    status.textContent = '';
  },
  onBatchDone: (results) => {
    if (uiLocked) return;
    const entries = results.map((r) => vaultData.files.find((f) => f.id === r.fileId)).filter(Boolean);
    if (entries.length > 0) openEditFileModal(entries, true);
  },
  onPreview: (file) => { if (!uiLocked) previewLocalFile(file); }
});

async function addFilesToVault(files) {
  await loadVault({ ifIdle: true });
  const folderId = activeFolderId !== 'all' ? activeFolderId : null;
  return enqueueFiles(files, { folderId, personId: getPerson(activePersonId) ? activePersonId : null });
}

document.getElementById('file-input').onchange = (e) => {
  const files = Array.from(e.target.files || []);
  e.target.value = '';
  if (files.length === 0) return;
  addFilesToVault(files).catch((err) => {
    document.getElementById('vault-status').textContent = 'Erreur : ' + err.message;
  });
};

// --- IMPORT DES FICHIERS REÇUS VIA LE PARTAGE ANDROID (Web Share Target) ---
const SHARE_INBOX_CACHE = 'vault-share-inbox';
let isShareImportRunning = false;

if (new URLSearchParams(location.search).has('share')) {
  history.replaceState(null, '', location.pathname);
}

async function importPendingSharedFiles() {
  if (isShareImportRunning || !('caches' in window)) return;
  const status = document.getElementById('vault-status');
  isShareImportRunning = true;
  try {
    const cache = await caches.open(SHARE_INBOX_CACHE);
    const requests = await cache.keys();
    if (requests.length === 0) return;

    const files = [];
    const usedRequests = [];
    for (const req of requests) {
      const res = await cache.match(req);
      if (!res) continue;
      const blob = await res.blob();
      const name = decodeURIComponent(res.headers.get('X-Vault-Name') || 'partage');
      const lastModified = Number(res.headers.get('X-Vault-LastModified')) || Date.now();
      files.push(new File([blob], name, { type: res.headers.get('Content-Type') || blob.type, lastModified }));
      usedRequests.push(req);
    }
    if (files.length === 0) return;

    const results = await addFilesToVault(files);
    // Suppression des copies en clair uniquement pour les fichiers effectivement chiffrés et indexés
    await Promise.all(usedRequests.map((req, i) => (results[i]?.ok ? cache.delete(req) : null)));
  } catch (err) {
    if (status) status.textContent = 'Erreur import du partage : ' + err.message;
  } finally {
    isShareImportRunning = false;
  }
}

// --- NAVIGATION CONFIGURATION & ONGLETS PC / MOBILE ---
let reversePairTimer = null;
let reversePairSession = null;
let pendingReversePair = null;

function stopReversePairQr() {
  clearInterval(reversePairTimer);
  reversePairTimer = null;
  reversePairSession = null;
  document.getElementById('reverse-pair-qr')?.classList.add('hidden');
  document.getElementById('reverse-pair-qr')?.replaceChildren();
  const status = document.getElementById('reverse-pair-status');
  if (status) status.textContent = '';
}

function showReversePairBox() {
  stopReversePairQr();
  const box = document.getElementById('reverse-pair-box');
  if (!box || isMobileDevice) return;
  box.classList.remove('hidden');
  document.getElementById('reverse-pair-form')?.classList.remove('hidden');
}

async function startReversePairQr() {
  stopReversePairQr();
  const box = document.getElementById('reverse-pair-box');
  const qrEl = document.getElementById('reverse-pair-qr');
  const status = document.getElementById('reverse-pair-status');
  const pin = document.getElementById('reverse-pair-pin')?.value || '';
  const deviceName = (document.getElementById('reverse-pair-name')?.value || '').trim();
  if (pin.length < 4) {
    status.textContent = 'Choisissez un PIN / mot de passe d’au moins 4 caractères.';
    document.getElementById('reverse-pair-pin')?.focus();
    return;
  }
  if (!box || !qrEl || isMobileDevice) return;
  try {
    reversePairSession = await createReversePairSession();
    const link = buildReversePairLink(location.origin + location.pathname, reversePairSession.pairId, reversePairSession.pubB64Url);
    const qr = qrcode(0, 'M');
    qr.addData(link);
    qr.make();
    qrEl.innerHTML = qr.createSvgTag({ scalable: true, margin: 0, cellSize: 4 });
    qrEl.classList.remove('hidden');
    status.textContent = 'En attente du scan sur votre téléphone…';
    const currentPairId = reversePairSession.pairId;
    const deadline = Date.now() + 5 * 60 * 1000;
    reversePairTimer = setInterval(async () => {
      if (!reversePairSession || reversePairSession.pairId !== currentPairId) return;
      if (Date.now() > deadline) {
        stopReversePairQr();
        status.textContent = 'QR code expiré. Cliquez à nouveau pour en générer un.';
        return;
      }
      try {
        const res = await pollPairRequest(currentPairId);
        if (res.status === 'ready' && res.payload) {
          const privKey = reversePairSession.privateKey;
          stopReversePairQr();
          status.textContent = 'Session reçue, configuration du PC…';
          const { m, t, s } = await decryptReversePairResponse(privKey, res.payload);
          const userEntry = await setupLocalPinAccess(pin, m, deviceName);
          if (t) {
            await enrollDeviceEntry(userEntry, t);
          } else {
            throw new Error('Jeton d’autorisation absent : autorisez cet appareil depuis votre téléphone.');
          }
          await importSessionFromPair(m, s);
          document.getElementById('reverse-pair-pin').value = '';
          showLoadingOverlay('Déchiffrement du coffre...');
          onVaultUnlocked();
          await loadVault();
          document.getElementById('setup-view')?.classList.add('hidden');
          document.getElementById('vault-view')?.classList.remove('hidden');
          runAfterUnlockTasks();
          hideLoadingOverlay();
        } else if (res.status === 'expired') {
          stopReversePairQr();
          status.textContent = 'QR code expiré. Cliquez à nouveau pour en générer un.';
        }
      } catch (err) {
        status.textContent = `Erreur : ${err.message}`;
      }
    }, 2000);
  } catch (err) {
    status.textContent = `Erreur : ${err.message}`;
  }
}

document.getElementById('btn-start-reverse-pair')?.addEventListener('click', startReversePairQr);

async function fulfillPendingReversePair() {
  if (!pendingReversePair || !isUnlocked()) return;
  const req = pendingReversePair;
  pendingReversePair = null;
  document.getElementById('pair-login-banner')?.classList.add('hidden');
  try {
    const token = exportCurrentSessionToken();
    const masterB64 = await exportRawMasterKeyB64();
    if (!token || !masterB64) return;
    const enrollToken = await requestEnrollToken().catch(() => null);
    const encrypted = await encryptReversePairResponse(req.pubB64Url, { m: masterB64, t: enrollToken, s: token });
    await fulfillPairRequest(req.pairId, encrypted);
    const status = document.getElementById('login-status');
    if (status) status.textContent = '';
    alert('✔ PC connecté automatiquement à votre session.');
  } catch (err) {
    alert(`Connexion du PC impossible : ${err.message}`);
  }
}

function captureReversePairRequest() {
  const req = extractReversePairData(location.hash);
  if (!req) return;
  history.replaceState(null, '', location.pathname + location.search);
  pendingReversePair = req;
  if (isUnlocked()) {
    fulfillPendingReversePair();
    return;
  }
  document.getElementById('pair-login-banner')?.classList.remove('hidden');
}
captureReversePairRequest();
window.addEventListener('hashchange', captureReversePairRequest);

document.getElementById('btn-show-setup').onclick = () => {
  document.getElementById('login-view')?.classList.add('hidden');
  document.getElementById('setup-view')?.classList.remove('hidden');
  if (!incomingJoinPayload && !pendingJoinMasterB64) showReversePairBox();
};
document.getElementById('btn-back-login').onclick = () => {
  stopReversePairQr();
  document.getElementById('reverse-pair-box')?.classList.add('hidden');
  document.getElementById('setup-view')?.classList.add('hidden');
  document.getElementById('login-view')?.classList.remove('hidden');
  refreshLoginMode();
};

document.getElementById('tab-setup-pc').onclick = () => {
  document.getElementById('tab-setup-pc').classList.add('active');
  document.getElementById('tab-setup-mobile').classList.remove('active');
  document.getElementById('panel-setup-pc').classList.remove('hidden');
  document.getElementById('panel-setup-mobile').classList.add('hidden');
};

document.getElementById('tab-setup-mobile').onclick = () => {
  document.getElementById('tab-setup-mobile').classList.add('active');
  document.getElementById('tab-setup-pc').classList.remove('active');
  document.getElementById('panel-setup-mobile').classList.remove('hidden');
  document.getElementById('panel-setup-pc').classList.add('hidden');
};

// --- LIEN POUR LIER CET APPAREIL (réception) : le fragment est retiré de l'URL, la charge utile reste en mémoire ---
let incomingJoinPayload = null;
let pendingEnrollToken = null;
let pendingJoinMasterB64 = null;

function preparePairedSetup(masterB64, enrollToken) {
  pendingEnrollToken = enrollToken;
  pendingJoinMasterB64 = masterB64;
  ['pc-master-key-input', 'master-key-input'].forEach((id) => {
    const field = document.getElementById(id);
    field.type = 'password';
    field.value = masterB64;
  });
  incomingJoinPayload = null;
  document.getElementById('join-code-input').value = '';
  if (isMobileDevice) {
    document.getElementById('tab-setup-mobile')?.click();
    document.getElementById('join-code-row')?.classList.add('hidden');
    document.getElementById('join-incoming-desc').textContent =
      'Lien vérifié. Touchez le bouton ci-dessous pour autoriser cet appareil par empreinte et ouvrir le coffre.';
    document.getElementById('btn-join-auto-pair')?.classList.remove('hidden');
    document.getElementById('join-incoming-status').textContent = '';
  } else {
    document.getElementById('tab-setup-pc')?.click();
    document.getElementById('join-incoming')?.classList.add('hidden');
    document.getElementById('setup-status').textContent = 'Clé Maître reçue et préremplie (masquée). Choisissez votre code PIN ci-dessous.';
    document.getElementById('pc-pin-input')?.focus();
  }
}

async function captureJoinLink() {
  const { payload, code } = extractJoinQrData(location.hash);
  if (!payload) return;
  history.replaceState(null, '', location.pathname + location.search);
  if (!uiLocked) return;
  incomingJoinPayload = payload;
  document.getElementById('login-view')?.classList.add('hidden');
  document.getElementById('setup-view')?.classList.remove('hidden');
  document.getElementById('join-incoming')?.classList.remove('hidden');
  document.getElementById('join-code-row')?.classList.remove('hidden');
  document.getElementById('btn-join-auto-pair')?.classList.add('hidden');
  const status = document.getElementById('join-incoming-status');
  status.textContent = '';
  try {
    if (isJoinExpired(payload)) {
      incomingJoinPayload = null;
      status.textContent = 'Ce lien a expiré. Générez-en un nouveau depuis un appareil déjà lié.';
      return;
    }
    if (code) {
      status.textContent = 'Vérification du QR code…';
      const { masterB64, enrollToken } = await openJoinPayloadDetails(payload, code);
      preparePairedSetup(masterB64, enrollToken);
      return;
    }
  } catch (err) {
    incomingJoinPayload = null;
    status.textContent = err.message;
    return;
  }
  document.getElementById('join-code-input')?.focus();
}
captureJoinLink();
window.addEventListener('hashchange', captureJoinLink);

document.getElementById('btn-join-auto-pair')?.addEventListener('click', async (e) => {
  const button = e.currentTarget;
  const status = document.getElementById('join-incoming-status');
  if (!pendingJoinMasterB64) {
    status.textContent = 'Clé Maître absente : scannez à nouveau le QR code.';
    return;
  }
  button.disabled = true;
  try {
    const defaultName = (document.getElementById('setup-username')?.value || 'Mobile').trim().slice(0, 60) || 'Mobile';
    status.textContent = '1/3 Création de la clé biométrique…';
    const userEntry = await registerPasskey(defaultName);
    try { localStorage.setItem('vault_device_name_v1', defaultName); } catch (_) {}
    if (pendingEnrollToken) {
      status.textContent = '2/3 Autorisation sur le serveur…';
      await enrollDeviceEntry(userEntry, pendingEnrollToken);
      pendingEnrollToken = null;
    }
    status.textContent = '3/3 Liaison de la Clé Maître…';
    await bindMasterKey(pendingJoinMasterB64, (msg) => { status.textContent = msg; });
    pendingJoinMasterB64 = null;
    ['pc-master-key-input', 'master-key-input'].forEach((id) => {
      const field = document.getElementById(id);
      if (field) field.value = '';
    });
    status.textContent = 'Ouverture du coffre…';
    showLoadingOverlay('Déchiffrement du coffre...');
    onVaultUnlocked();
    await loadVault();
    document.getElementById('setup-view')?.classList.add('hidden');
    document.getElementById('join-incoming')?.classList.add('hidden');
    document.getElementById('vault-view')?.classList.remove('hidden');
    runAfterUnlockTasks();
  } catch (err) {
    status.textContent = `Échec : ${err.message}`;
  } finally {
    button.disabled = false;
    hideLoadingOverlay();
  }
});

document.getElementById('btn-join-open').onclick = async (e) => {
  const button = e.currentTarget;
  const input = document.getElementById('join-code-input');
  const status = document.getElementById('join-incoming-status');
  if (!incomingJoinPayload) {
    status.textContent = status.textContent || 'Aucun lien valide en attente.';
    return;
  }
  button.disabled = true;
  status.textContent = 'Déchiffrement…';
  try {
    const { masterB64, enrollToken } = await openJoinPayloadDetails(incomingJoinPayload, input.value);
    preparePairedSetup(masterB64, enrollToken);
  } catch (err) {
    if (err.code === 'expired' || err.code === 'invalid') incomingJoinPayload = null;
    status.textContent = err.message;
  } finally {
    button.disabled = false;
  }
};

function renderUserEntryQr(json) {
  const box = document.getElementById('pc-qr');
  if (!box) return;
  try {
    const qr = qrcode(0, 'M');
    qr.addData(json);
    qr.make();
    // SVG généré localement à partir de modules numériques (aucune donnée saisie n'y est injectée)
    box.innerHTML = qr.createSvgTag({ scalable: true, margin: 0, cellSize: 4 });
  } catch (_) {
    box.textContent = 'QR code indisponible : utilisez le bouton « Copier l’entrée ».';
  }
}

document.getElementById('btn-setup-pc-pin').onclick = async () => {
  const status = document.getElementById('setup-status');
  try {
    const masterB64 = document.getElementById('pc-master-key-input').value.trim();
    const pin = document.getElementById('pc-pin-input').value;
    const deviceName = document.getElementById('pc-device-name').value.trim();
    const userEntry = await setupLocalPinAccess(pin, masterB64, deviceName);
    document.getElementById('pc-master-key-input').value = '';
    const json = formatUserEntry(userEntry);
    const validation = validateUserEntry(userEntry);

    document.getElementById('pc-setup-output').classList.remove('hidden');
    document.getElementById('pc-public-key-json').value = json;
    document.getElementById('pc-fingerprint').textContent = await deviceFingerprint(userEntry.id);
    document.getElementById('pc-entry-validation').textContent = validation.ok
      ? '✔ Forme valide (id, publicKey COSE P-256, counter).'
      : `✖ Entrée invalide : ${validation.errors.join(' ')}`;
    renderUserEntryQr(json);
    document.getElementById('pc-test-result').textContent = '';
    if (pendingEnrollToken) {
      try {
        await enrollDeviceEntry(userEntry, pendingEnrollToken);
        pendingEnrollToken = null;
        status.textContent = '✔ Clé PC générée et appareil autorisé automatiquement ! Vous pouvez revenir et déverrouiller.';
      } catch (enrollErr) {
        status.textContent = `Clé PC générée, mais autorisation auto impossible (${enrollErr.message}). Copiez l’entrée ci-dessous dans « Appareils autorisés ».`;
      }
    } else {
      status.textContent = 'Clé PC générée ! Copiez l’entrée ci-dessous dans « Appareils autorisés » sur un appareil déjà connecté.';
    }
  } catch (e) {
    status.textContent = 'Erreur : ' + e.message;
  }
};

document.getElementById('btn-copy-user-entry')?.addEventListener('click', async (e) => {
  const json = document.getElementById('pc-public-key-json').value;
  const ok = await writeClipboard(json);
  document.getElementById('pc-entry-validation').textContent = ok ? 'Entrée copiée ✓' : 'Copie impossible : sélectionnez le texte manuellement.';
  e.currentTarget.blur();
});

document.getElementById('btn-test-connection')?.addEventListener('click', async () => {
  const result = document.getElementById('pc-test-result');
  const pin = document.getElementById('pc-pin-input').value;
  if (!pin) {
    result.textContent = 'Saisissez le code PIN choisi à l’étape 3 pour tester.';
    return;
  }
  result.textContent = 'Test en cours…';
  try {
    const outcome = await testDeviceConnection(pin);
    result.textContent = outcome === 'ok'
      ? '✔ Connexion OK : cet appareil est autorisé. Vous pouvez revenir et déverrouiller.'
      : '✖ Appareil inconnu : l’entrée n’est pas (encore) autorisée. Utilisez un lien d’ajout ou collez-la dans Réglages → Appareils autorisés.';
  } catch (err) {
    result.textContent = `Test impossible : ${err.message}`;
  }
});

document.getElementById('btn-register-passkey').onclick = async () => {
  const status = document.getElementById('setup-status');
  try {
    status.textContent = 'Création de la clé biométrique...';
    const name = document.getElementById('setup-username').value || 'Appareil';
    const userEntry = await registerPasskey(name);
    try { localStorage.setItem('vault_device_name_v1', name.trim().slice(0, 60)); } catch (_) {}
    document.getElementById('setup-output')?.classList.remove('hidden');
    document.getElementById('public-key-json').value = JSON.stringify(userEntry);
    if (pendingEnrollToken) {
      try {
        await enrollDeviceEntry(userEntry, pendingEnrollToken);
        pendingEnrollToken = null;
        status.textContent = '✔ Passkey enregistrée et appareil autorisé automatiquement ! Liez la Clé Maître ci-dessous.';
      } catch (enrollErr) {
        status.textContent = `Passkey enregistrée, mais autorisation auto impossible (${enrollErr.message}). Copiez le JSON dans « Appareils autorisés ».`;
      }
    } else {
      status.textContent = 'Passkey enregistrée ! Copiez le JSON dans « Appareils autorisés » sur un appareil déjà connecté.';
    }
  } catch (e) {
    status.textContent = 'Erreur : ' + e.message;
  }
};

document.getElementById('btn-gen-master').onclick = async () => {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  const raw = await crypto.subtle.exportKey('raw', key);
  document.getElementById('master-key-input').value = bufToB64(raw);
};

document.getElementById('btn-bind-master').onclick = async () => {
  const status = document.getElementById('setup-status');
  try {
    const masterB64 = document.getElementById('master-key-input').value.trim();
    if (!masterB64) throw new Error('Renseignez la Clé Maître.');
    await bindMasterKey(masterB64, (msg) => { status.textContent = msg; });
    document.getElementById('master-key-input').value = '';
    status.textContent = 'Appareil lié avec succès ! Vous pouvez revenir et déverrouiller.';
  } catch (e) {
    status.textContent += ' -> ÉCHEC : ' + e.message;
  }
};

document.getElementById('btn-share-key').onclick = showMasterKeyBackup;