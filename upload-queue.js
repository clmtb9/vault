import { CHUNK_SIZE, uploadSingleFile, uploadFileChunk, deleteChunks } from './vault-core.js';

// File d'attente d'envois : un fichier à la fois, les gros fichiers (> CHUNK_SIZE) sont découpés en blocs chiffrés
// envoyés 2 par 2. La progression des blocs est enregistrée dans localStorage (jamais le contenu des fichiers) :
// après une coupure ou un rechargement, on sélectionne à nouveau le même fichier et seuls les blocs manquants repartent.

const STATE_KEY = 'vault_upload_state_v1';
const CHUNK_PARALLELISM = 2;
const MAX_ATTEMPTS = 6;
const STATE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

let handlers = {
  onFileDone: async () => {},
  onBatchDone: () => {},
  onPreview: () => {}
};

export function configureUploadQueue(h) {
  handlers = { ...handlers, ...h };
}

const items = [];
let running = false;
let wakeLock = null;
let pendingResume = null;

// --- État persistant des envois par blocs ---
function loadState() {
  try { return JSON.parse(localStorage.getItem(STATE_KEY)) || {}; } catch (_) { return {}; }
}

function saveState(state) {
  try { localStorage.setItem(STATE_KEY, JSON.stringify(state)); } catch (_) {}
}

function persistItem(item) {
  if (item.context?.silent) return;
  const state = loadState();
  state[item.fileId] = {
    fileId: item.fileId,
    name: item.file.name,
    size: item.file.size,
    type: item.file.type,
    lastModified: item.file.lastModified,
    total: item.total,
    done: [...item.done],
    folderId: item.context?.folderId || null,
    updatedAt: Date.now()
  };
  saveState(state);
}

function clearState(fileId) {
  const state = loadState();
  delete state[fileId];
  saveState(state);
}

const sameFile = (st, file) => st.name === file.name && st.size === file.size && st.lastModified === file.lastModified;

// --- Interface ---
const formatSize = (bytes) => {
  if (bytes >= 1024 * 1024 * 1024) return (bytes / 1024 / 1024 / 1024).toFixed(2) + ' Go';
  if (bytes >= 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + ' Mo';
  return Math.max(1, Math.round(bytes / 1024)) + ' Ko';
};

function panelEls() {
  return {
    panel: document.getElementById('upload-queue-panel'),
    list: document.getElementById('upload-panel-list'),
    title: document.getElementById('upload-panel-title')
  };
}

function refreshPanelVisibility() {
  const { panel, list, title } = panelEls();
  if (!panel || !list) return;
  const count = list.children.length;
  panel.classList.toggle('hidden', count === 0);
  if (title) title.textContent = `Envois (${count})`;
}

function button(label, title, onClick) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'icon-btn upload-btn';
  b.textContent = label;
  b.title = title;
  b.onclick = onClick;
  return b;
}

function buildRow(name) {
  const row = document.createElement('div');
  row.className = 'upload-row';

  const top = document.createElement('div');
  top.className = 'upload-row-top';
  const nameEl = document.createElement('span');
  nameEl.className = 'upload-name';
  nameEl.textContent = name;
  const pct = document.createElement('span');
  pct.className = 'upload-pct';
  top.append(nameEl, pct);

  const bar = document.createElement('div');
  bar.className = 'upload-bar';
  const fill = document.createElement('div');
  fill.className = 'upload-bar-fill';
  bar.appendChild(fill);

  const bottom = document.createElement('div');
  bottom.className = 'upload-row-bottom';
  const note = document.createElement('span');
  note.className = 'upload-note';
  const actions = document.createElement('span');
  actions.className = 'upload-actions';
  bottom.append(note, actions);

  row.append(top, bar, bottom);
  return { row, pct, fill, note, actions };
}

function mountRow(ui) {
  const { list } = panelEls();
  if (!list) return;
  list.appendChild(ui.row);
  refreshPanelVisibility();
}

function unmountRow(ui) {
  ui?.row.remove();
  refreshPanelVisibility();
}

function renderItem(item) {
  if (!item.ui) {
    item.ui = buildRow(item.file.name);
    mountRow(item.ui);
  }
  const { pct, fill, note, actions } = item.ui;
  const size = item.file.size || 1;
  const ratio = item.status === 'done' || item.status === 'finalizing' ? 1 : Math.min(1, item.loaded / size);
  pct.textContent = `${Math.floor(ratio * 100)} %`;
  fill.style.width = `${ratio * 100}%`;
  fill.classList.toggle('error', item.status === 'error');

  const labels = {
    queued: 'En attente…',
    uploading: `${formatSize(item.loaded)} / ${formatSize(item.file.size)}`,
    finalizing: 'Finalisation…',
    done: '✅ Terminé',
    error: `⚠️ ${item.error || 'Échec'}`
  };
  note.textContent = item.note ? `${labels[item.status]} · ${item.note}` : (labels[item.status] || '');

  if (item.renderedStatus !== item.status) {
    item.renderedStatus = item.status;
    actions.replaceChildren();
    if (item.status !== 'cancelled') actions.appendChild(button('👁', 'Voir le document', () => previewItem(item)));
    if (item.status === 'error' && !item.context?.silent) actions.appendChild(button('↻ Réessayer', 'Réessayer cet envoi', () => retryItem(item)));
    if (item.status !== 'done' && item.status !== 'finalizing') {
      actions.appendChild(button('✕', 'Annuler cet envoi', () => cancelItem(item)));
    }
  }
  refreshOverlay();
}

let renderTimer = null;
function scheduleRender(item) {
  if (renderTimer) return;
  renderTimer = setTimeout(() => {
    renderTimer = null;
    items.forEach(renderItem);
  }, 150);
}

// --- Voile flou avec rond de chargement au-dessus de la barre de progression globale ---
const ACTIVE_STATUSES = ['queued', 'uploading', 'finalizing'];
const wave = new Set();
let overlayDismissed = false;
let overlayCurrent = null;

// Le voile est masqué pour laisser la visionneuse visible ; l'envoi continue en arrière-plan
function previewItem(item) {
  overlayDismissed = true;
  refreshOverlay();
  handlers.onPreview(item.file);
}

function refreshOverlay() {
  const overlay = document.getElementById('upload-overlay');
  if (!overlay) return;
  const active = items.filter((i) => ACTIVE_STATUSES.includes(i.status));
  if (active.length === 0) {
    wave.clear();
    overlayCurrent = null;
    overlayDismissed = false;
    overlay.classList.add('hidden');
    document.getElementById('upload-queue-panel')?.classList.remove('behind-overlay');
    return;
  }
  active.forEach((i) => wave.add(i));
  overlay.classList.toggle('hidden', overlayDismissed);
  document.getElementById('upload-queue-panel')?.classList.toggle('behind-overlay', !overlayDismissed);
  if (overlayDismissed) return;

  const counted = [...wave].filter((i) => i.status !== 'cancelled' && i.status !== 'error');
  const total = counted.reduce((sum, i) => sum + i.file.size, 0) || 1;
  const loaded = counted.reduce((sum, i) => sum + (i.status === 'done' || i.status === 'finalizing' ? i.file.size : i.loaded), 0);
  const current = active.find((i) => i.status === 'uploading') || active[0];
  overlayCurrent = current;
  const position = counted.filter((i) => i.status === 'done').length + 1;
  const prefix = counted.length > 1 ? `(${Math.min(position, counted.length)}/${counted.length}) ` : '';
  const verb = current.status === 'finalizing' ? 'Chiffrement et indexation de' : 'Envoi de';
  const ratio = Math.min(1, loaded / total);

  const text = document.getElementById('upload-overlay-text');
  const fill = document.getElementById('upload-overlay-fill');
  const pct = document.getElementById('upload-overlay-pct');
  if (text) text.textContent = `${prefix}${verb} ${current.file.name}`;
  if (fill) fill.style.width = `${ratio * 100}%`;
  if (pct) pct.textContent = `${Math.floor(ratio * 100)} % · ${formatSize(loaded)} / ${formatSize(total)}`;
}

document.getElementById('btn-upload-overlay-preview')?.addEventListener('click', () => {
  if (overlayCurrent) previewItem(overlayCurrent);
});

document.getElementById('btn-upload-overlay-hide')?.addEventListener('click', () => {
  overlayDismissed = true;
  refreshOverlay();
});

// --- Envoi ---
const abortError = () => Object.assign(new Error('Envoi annulé'), { name: 'AbortError' });
const isFatal = (err) => /claim|jwt|jws|token|signature|expired/i.test(err?.message || '');

function waitOrAbort(item, promise) {
  return new Promise((resolve, reject) => {
    const signal = item.controller.signal;
    if (signal.aborted) return reject(abortError());
    const onAbort = () => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(() => { signal.removeEventListener('abort', onAbort); resolve(); });
  });
}

async function waitOnline(item) {
  if (navigator.onLine !== false) return;
  item.note = 'En attente du réseau…';
  renderItem(item);
  await waitOrAbort(item, new Promise((resolve) => window.addEventListener('online', resolve, { once: true })));
  item.note = '';
}

async function withRetry(item, fn) {
  for (let attempt = 0; ; attempt++) {
    if (item.status === 'cancelled') throw abortError();
    await waitOnline(item);
    try {
      return await fn();
    } catch (err) {
      if (err.name === 'AbortError' || item.status === 'cancelled') throw err;
      if (isFatal(err) || attempt + 1 >= MAX_ATTEMPTS) throw err;
      item.note = `nouvelle tentative ${attempt + 2}/${MAX_ATTEMPTS}`;
      renderItem(item);
      await waitOrAbort(item, new Promise((resolve) => setTimeout(resolve, Math.min(30000, 1000 * 2 ** attempt))));
      item.note = '';
    }
  }
}

function setLoaded(item, bytes) {
  item.loaded = Math.min(bytes, item.file.size);
  scheduleRender(item);
}

async function uploadChunked(item) {
  const size = item.file.size;
  const bytesOf = (i) => Math.min(CHUNK_SIZE, size - i * CHUNK_SIZE);
  const pending = [];
  for (let i = 0; i < item.total; i++) if (!item.done.has(i)) pending.push(i);

  const inflight = new Map();
  const refresh = () => {
    let bytes = 0;
    item.done.forEach((i) => { bytes += bytesOf(i); });
    inflight.forEach((v) => { bytes += v; });
    setLoaded(item, bytes);
  };
  refresh();

  let cursor = 0;
  let failure = null;
  const worker = async () => {
    while (!failure && item.status === 'uploading') {
      const i = pending[cursor++];
      if (i === undefined) return;
      item.touched.add(i);
      try {
        await withRetry(item, () => uploadFileChunk(item.fileId, item.file, i, item.total, {
          signal: item.controller.signal,
          onProgress: (loaded, total) => {
            inflight.set(i, Math.min(bytesOf(i), (loaded / (total || 1)) * bytesOf(i)));
            refresh();
          }
        }));
        inflight.delete(i);
        item.done.add(i);
        persistItem(item);
        refresh();
      } catch (err) {
        inflight.delete(i);
        failure = failure || err;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CHUNK_PARALLELISM, pending.length) }, worker));
  if (failure) throw failure;
  if (item.status === 'cancelled') throw abortError();
}

async function processItem(item) {
  item.status = 'uploading';
  item.controller = new AbortController();
  renderItem(item);
  try {
    if (item.chunked) {
      await uploadChunked(item);
    } else {
      await withRetry(item, () => uploadSingleFile(item.fileId, item.file, {
        signal: item.controller.signal,
        onProgress: (loaded, total) => setLoaded(item, (loaded / (total || 1)) * item.file.size)
      }));
    }
    item.status = 'finalizing';
    renderItem(item);
    // Contexte « silencieux » (pièces jointes d'une fiche) : pas de création d'entrée dans le coffre
    const onFileDone = item.context?.silent ? (item.context.onFileDone || (async () => {})) : handlers.onFileDone;
    await onFileDone({ file: item.file, fileId: item.fileId, chunks: item.chunked ? item.total : 0 }, item.context);

    if (item.chunked) clearState(item.fileId);
    item.status = 'done';
    item.loaded = item.file.size;
    renderItem(item);
    finishItem(item, { ok: true });
    setTimeout(() => removeItem(item), 4000);
  } catch (err) {
    if (item.status === 'cancelled') return;
    item.status = 'error';
    item.error = err.message || 'Échec';
    renderItem(item);
    finishItem(item, { ok: false, error: item.error });
    // Un envoi de pièce jointe en échec n'est pas relançable (la fiche n'est pas enregistrée) : on retire la ligne après un délai
    if (item.context?.silent) setTimeout(() => removeItem(item), 8000);
  }
}

async function processLoop() {
  if (running) return;
  running = true;
  try { wakeLock = (await navigator.wakeLock?.request('screen')) || null; } catch (_) {}
  try {
    let next;
    while ((next = items.find((i) => i.status === 'queued'))) await processItem(next);
  } finally {
    running = false;
    try { await wakeLock?.release(); } catch (_) {}
    wakeLock = null;
    const callbacks = idleCallbacks.splice(0);
    callbacks.forEach((cb) => { try { cb(); } catch (_) {} });
  }
}

// --- Verrouillage : l'envoi en cours se termine avant la purge de la clé ---
const idleCallbacks = [];

export function hasActiveUploads() {
  return running || items.some((i) => ACTIVE_STATUSES.includes(i.status));
}

// Résumé pour l'écran de réglages : envois en cours/en file, en erreur, interrompus (reprise possible)
export function uploadSummary() {
  const now = Date.now();
  const interrupted = Object.values(loadState())
    .filter((st) => !items.some((i) => i.fileId === st.fileId) && now - (st.updatedAt || 0) <= STATE_MAX_AGE_MS).length;
  return {
    active: items.filter((i) => ACTIVE_STATUSES.includes(i.status)).length,
    failed: items.filter((i) => i.status === 'error').length,
    interrupted
  };
}

// Appelle cb une fois la file vide (immédiatement si aucun envoi n'est actif)
export function onUploadsIdle(cb) {
  if (hasActiveUploads()) idleCallbacks.push(cb);
  else cb();
}

// Retire du DOM les noms de fichiers (lignes terminées et envois interrompus)
export function purgeUploadUi() {
  for (let i = items.length - 1; i >= 0; i--) {
    if (ACTIVE_STATUSES.includes(items[i].status)) continue;
    unmountRow(items[i].ui);
    items[i].ui = null;
    items.splice(i, 1);
  }
  interruptedRows.forEach((r) => unmountRow(r));
  interruptedRows = [];
  refreshOverlay();
  const overlayText = document.getElementById('upload-overlay-text');
  if (overlayText && !items.some((i) => ACTIVE_STATUSES.includes(i.status))) overlayText.textContent = 'Envoi…';
}

function removeItem(item) {
  const idx = items.indexOf(item);
  if (idx >= 0) items.splice(idx, 1);
  unmountRow(item.ui);
  item.ui = null;
  renderInterruptedRows();
  refreshOverlay();
}

function makeBatch(count, context, resolve = () => {}) {
  return { remaining: count, results: new Array(count), context, resolve };
}

function finishItem(item, outcome) {
  if (item.finished) return;
  item.finished = true;
  const batch = item.batch;
  batch.results[item.batchIndex] = { ...outcome, file: item.file, fileId: item.fileId, chunks: item.chunked ? item.total : 0 };
  if (--batch.remaining > 0) return;
  const okResults = batch.results.filter((r) => r?.ok);
  try { if (okResults.length > 0 && !batch.context?.silent) handlers.onBatchDone(okResults, batch.context); } catch (_) {}
  batch.resolve(batch.results);
}

function retryItem(item) {
  item.status = 'queued';
  item.error = null;
  item.finished = false;
  item.batch = makeBatch(1, item.context);
  item.batchIndex = 0;
  renderItem(item);
  processLoop();
}

async function cancelItem(item) {
  if (item.status === 'cancelled') return;
  item.status = 'cancelled';
  item.controller?.abort();
  removeItem(item);
  finishItem(item, { ok: false, cancelled: true });
  if (item.chunked) {
    clearState(item.fileId);
    await deleteChunks(item.fileId, new Set([...item.done, ...item.touched]));
  }
  renderInterruptedRows();
}

// Verrouillage forcé : interrompt les envois sans supprimer les blocs déjà envoyés (la progression enregistrée permet de reprendre)
export function abortAllUploads() {
  for (const item of [...items]) {
    if (!ACTIVE_STATUSES.includes(item.status)) continue;
    item.status = 'cancelled';
    item.controller?.abort();
    removeItem(item);
    finishItem(item, { ok: false, cancelled: true });
  }
}

function createItem(file, context) {
  const chunked = file.size > CHUNK_SIZE;
  const total = chunked ? Math.ceil(file.size / CHUNK_SIZE) : 0;
  const silent = Boolean(context?.silent);
  const saved = (chunked && !silent) ? Object.values(loadState()).find((st) => sameFile(st, file) && st.total === total) : null;
  const item = {
    file,
    chunked,
    total,
    context: saved ? { ...context, folderId: context?.folderId ?? saved.folderId } : context,
    fileId: saved ? saved.fileId : crypto.randomUUID(),
    done: new Set(saved ? saved.done : []),
    touched: new Set(),
    status: 'queued',
    loaded: 0,
    note: saved && saved.done.length > 0 ? `reprise (${saved.done.length}/${total} blocs déjà envoyés)` : '',
    error: null,
    finished: false,
    controller: null,
    ui: null
  };
  if (chunked && !silent) persistItem(item);
  return item;
}

// Ajoute des fichiers à la file ; la promesse se résout quand tous sont terminés (ou en échec / annulés)
export function enqueueFiles(files, context = {}) {
  return new Promise((resolve) => {
    if (files.length === 0) return resolve([]);
    const batch = makeBatch(files.length, context, resolve);
    files.forEach((file, index) => {
      const item = createItem(file, context);
      item.batch = batch;
      item.batchIndex = index;
      items.push(item);
      renderItem(item);
    });
    renderInterruptedRows();
    processLoop();
  });
}

// --- Envois interrompus (rechargement / fermeture de l'app) ---
let interruptedRows = [];

function renderInterruptedRows() {
  interruptedRows.forEach((r) => unmountRow(r));
  interruptedRows = [];
  const state = loadState();
  const now = Date.now();
  Object.values(state).forEach((st) => {
    if (now - (st.updatedAt || 0) > STATE_MAX_AGE_MS) { delete state[st.fileId]; return; }
    if (items.some((i) => i.fileId === st.fileId)) return;
    const ui = buildRow(st.name);
    const ratio = st.total ? st.done.length / st.total : 0;
    ui.pct.textContent = `${Math.floor(ratio * 100)} %`;
    ui.fill.style.width = `${ratio * 100}%`;
    ui.note.textContent = `⏸ Interrompu (${st.done.length}/${st.total} blocs). Sélectionnez à nouveau « ${st.name} » pour reprendre.`;
    ui.actions.append(
      button('▶ Reprendre', 'Sélectionner à nouveau le fichier pour reprendre', () => {
        pendingResume = st;
        document.getElementById('upload-resume-input')?.click();
      }),
      button('✕', 'Abandonner cet envoi', async () => {
        clearState(st.fileId);
        renderInterruptedRows();
        await deleteChunks(st.fileId, st.done);
      })
    );
    mountRow(ui);
    interruptedRows.push(ui);
  });
  saveState(state);
}

export function showInterruptedUploads() {
  renderInterruptedRows();
}

document.getElementById('upload-resume-input')?.addEventListener('change', (e) => {
  const file = e.target.files?.[0];
  e.target.value = '';
  const st = pendingResume;
  pendingResume = null;
  if (!file || !st) return;
  if (!sameFile(st, file)) {
    alert('Ce fichier ne correspond pas à l’envoi interrompu (nom, taille ou date de modification différents).');
    return;
  }
  enqueueFiles([file], { folderId: st.folderId });
});

document.getElementById('btn-upload-panel-toggle')?.addEventListener('click', (e) => {
  const list = document.getElementById('upload-panel-list');
  if (!list) return;
  list.classList.toggle('hidden');
  e.currentTarget.textContent = list.classList.contains('hidden') ? '▴' : '▾';
});

window.addEventListener('beforeunload', (e) => {
  if (items.some((i) => i.status === 'uploading' || i.status === 'queued' || i.status === 'finalizing')) {
    e.preventDefault();
    e.returnValue = '';
  }
});
