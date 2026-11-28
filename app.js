import {
  bufToB64,
  hasLocalPinAccount,
  lockVaultMemory,
  setupLocalPinAccess,
  unlockWithLocalPin,
  unlockWithBiometrics,
  verifySensitiveAction,
  registerPasskey,
  bindMasterKey,
  readEncryptedJson,
  writeEncryptedJson,
  uploadEncryptedFile,
  downloadDecryptedFile,
  s3Delete,
  exportRawMasterKeyB64
} from './vault-core.js';

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/vault/sw.js').then(reg => reg.update()).catch(() => {});
}

let vaultData = { folders: [], files: [] };
let activeFolderId = 'all';
let activeTag = null;
let searchQuery = '';
let currentPreviewUrl = null;
let pdfJsLib = null;
let pcDownloadsDirHandle = null;

const IDB_NAME = 'vault_pc_prefs';
const IDB_STORE = 'handles';

function openPrefsDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(IDB_STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function getSavedDownloadsHandle() {
  if (pcDownloadsDirHandle) return pcDownloadsDirHandle;
  try {
    const db = await openPrefsDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get('downloadsDir');
      req.onsuccess = () => {
        pcDownloadsDirHandle = req.result || null;
        resolve(pcDownloadsDirHandle);
      };
      req.onerror = () => resolve(null);
    });
  } catch (_) {
    return null;
  }
}

async function saveDownloadsHandle(handle) {
  pcDownloadsDirHandle = handle;
  try {
    const db = await openPrefsDb();
    await new Promise((resolve) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(handle, 'downloadsDir');
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch (_) {}
}

async function directSaveToPcDownloads(fileName, blob) {
  if (!('showDirectoryPicker' in window) || /Android|iPhone|iPad|iPod/i.test(navigator.userAgent)) {
    return false;
  }
  try {
    let dirHandle = await getSavedDownloadsHandle();
    if (dirHandle) {
      let perm = await dirHandle.queryPermission({ mode: 'readwrite' });
      if (perm !== 'granted') {
        perm = await dirHandle.requestPermission({ mode: 'readwrite' });
      }
      if (perm !== 'granted') dirHandle = null;
    }
    if (!dirHandle) {
      dirHandle = await window.showDirectoryPicker({
        id: 'vault-downloads',
        mode: 'readwrite',
        startIn: 'downloads'
      });
      await saveDownloadsHandle(dirHandle);
    }
    const fileHandle = await dirHandle.getFileHandle(fileName, { create: true });
    const writable = await fileHandle.createWritable();
    await writable.write(blob);
    await writable.close();
    return true;
  } catch (err) {
    if (err && err.name === 'AbortError') throw err;
    return false;
  }
}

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
    pdfJsLib = await import('https://esm.sh/pdfjs-dist@4.4.168/build/pdf.min.mjs');
    pdfJsLib.GlobalWorkerOptions.workerSrc = 'https://esm.sh/pdfjs-dist@4.4.168/build/pdf.worker.min.mjs';
  }
  return pdfJsLib;
}

async function openFileViewer(fileMeta, mime, decBuffer) {
  const modal = document.getElementById('file-viewer-modal');
  const title = document.getElementById('file-viewer-title');
  const content = document.getElementById('file-viewer-content');
  if (!modal || !title || !content || !currentPreviewUrl) return;

  title.textContent = fileMeta.name;
  content.replaceChildren();
  modal.classList.remove('hidden');

  if (mime === 'application/pdf') {
    const pagesWrap = document.createElement('div');
    pagesWrap.className = 'file-viewer-pages';
    content.appendChild(pagesWrap);
    try {
      const pdfjs = await getPdfJs();
      const pdf = await pdfjs.getDocument({ data: new Uint8Array(decBuffer.slice(0)) }).promise;
      for (let i = 1; i <= pdf.numPages; i++) {
        const page = await pdf.getPage(i);
        const viewport = page.getViewport({ scale: 1.8 });
        const canvas = document.createElement('canvas');
        canvas.width = viewport.width;
        canvas.height = viewport.height;
        pagesWrap.appendChild(canvas);
        await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
      }
    } catch (_) {
      content.replaceChildren();
      const frame = document.createElement('iframe');
      frame.src = currentPreviewUrl;
      frame.title = fileMeta.name;
      content.appendChild(frame);
    }
  } else if (mime.startsWith('image/')) {
    const image = document.createElement('img');
    image.src = currentPreviewUrl;
    image.alt = fileMeta.name;
    content.appendChild(image);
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

function inferMimeType(fileMeta) {
  if (fileMeta.type) return fileMeta.type;
  const lower = (fileMeta.name || '').toLowerCase();
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.txt')) return 'text/plain';
  return 'application/octet-stream';
}

async function loadVault() {
  const raw = await readEncryptedJson('index.json.enc', { folders: [], files: [] });
  if (Array.isArray(raw)) {
    vaultData = { folders: [], files: raw.map(f => ({ ...f, folderId: null, tags: [] })) };
  } else {
    vaultData = {
      folders: raw.folders || [],
      files: (raw.files || []).map(f => ({ ...f, tags: Array.isArray(f.tags) ? f.tags : [] }))
    };
  }
  renderFolders();
  renderTagsBar();
  renderFiles();
}

async function saveVault() {
  await writeEncryptedJson('index.json.enc', vaultData);
}

// --- DÉVERROUILLAGE PAR PIN PC ---
document.getElementById('pin-login-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const status = document.getElementById('login-status');
  const pinInput = document.getElementById('login-pin-input');
  try {
    await unlockWithLocalPin(pinInput.value, (msg) => { status.textContent = msg; });
    status.textContent = 'Chargement du coffre...';
    await loadVault();
    pinInput.value = '';
    status.textContent = '';
    document.getElementById('login-view')?.classList.add('hidden');
    document.getElementById('vault-view')?.classList.remove('hidden');
  } catch (err) {
    status.textContent = 'Erreur : ' + err.message;
  }
});

// --- DÉVERROUILLAGE PAR EMPREINTE ---
let isBioUnlockInProgress = false;

async function triggerBiometricUnlock({ silentOnFail = false } = {}) {
  if (isBioUnlockInProgress) return;
  isBioUnlockInProgress = true;
  const status = document.getElementById('login-status');
  try {
    await unlockWithBiometrics((msg) => { status.textContent = msg; });
    status.textContent = 'Chargement du coffre...';
    await loadVault();
    status.textContent = '';
    document.getElementById('login-view')?.classList.add('hidden');
    document.getElementById('vault-view')?.classList.remove('hidden');
  } catch (e) {
    if (silentOnFail) {
      status.textContent = '';
    } else {
      status.textContent = 'Erreur : ' + e.message;
    }
  } finally {
    isBioUnlockInProgress = false;
  }
}

document.getElementById('btn-unlock').onclick = () => triggerBiometricUnlock({ silentOnFail: false });

// Sur téléphone (et sans code PIN PC configuré), demander immédiatement l'empreinte à l'ouverture
const isMobileDevice = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
if (isMobileDevice && !hasLocalPinAccount()) {
  window.addEventListener('DOMContentLoaded', () => {
    triggerBiometricUnlock({ silentOnFail: true });
  });
}

function lockNow() {
  lockVaultMemory();
  vaultData = { folders: [], files: [] };
  activeFolderId = 'all';
  activeTag = null;
  searchQuery = '';
  const searchInput = document.getElementById('search-input');
  if (searchInput) searchInput.value = '';
  const fileList = document.getElementById('file-list');
  if (fileList) fileList.innerHTML = '';
  closeOpenModal();
  document.getElementById('vault-view')?.classList.add('hidden');
  document.getElementById('login-view')?.classList.remove('hidden');
  document.getElementById('login-status').textContent = 'Coffre verrouillé.';
  refreshLoginMode();
}

document.getElementById('btn-lock-manual').onclick = lockNow;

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
      editBtn.textContent = '✎';
      editBtn.onclick = async (e) => {
        e.stopPropagation();
        await editOrDeleteFolder(id);
      };
      pill.appendChild(editBtn);
    }

    bar.appendChild(pill);
  };

  addPill('all', 'Tous');
  addPill('unclassified', 'Non classés');
  vaultData.folders.forEach((folder) => addPill(folder.id, '📁 ' + folder.name, true));

  const newBtn = document.createElement('button');
  newBtn.className = 'pill';
  newBtn.style.borderStyle = 'dashed';
  newBtn.textContent = '+ Dossier';
  newBtn.onclick = createFolder;
  bar.appendChild(newBtn);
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
  const folder = vaultData.folders.find(f => f.id === folderId);
  if (!folder) return;

  const newName = prompt('Nouveau nom du dossier (laissez vide pour supprimer) :', folder.name);
  if (newName === null) return;

  const status = document.getElementById('vault-status');
  try {
    if (newName.trim() === '') {
      if (!confirm(`Supprimer le dossier "${folder.name}" ?`)) return;
      status.textContent = 'Confirmation requise pour supprimer le dossier...';
      await verifySensitiveAction();
      vaultData.folders = vaultData.folders.filter(f => f.id !== folderId);
      vaultData.files.forEach(f => { if (f.folderId === folderId) f.folderId = null; });
      if (activeFolderId === folderId) activeFolderId = 'all';
    } else {
      folder.name = newName.trim();
    }
    status.textContent = 'Enregistrement...';
    await saveVault();
    renderFolders();
    renderFiles();
    status.textContent = '';
  } catch (e) {
    status.textContent = 'Erreur : ' + e.message;
  }
}

// --- TAGS ---
function renderTagsBar() {
  const bar = document.getElementById('tags-bar');
  if (!bar) return;

  const tagMap = new Map();
  vaultData.files.forEach(f => {
    (f.tags || []).forEach(t => {
      const key = normalizeStr(t);
      if (!tagMap.has(key)) tagMap.set(key, t);
    });
  });

  if (tagMap.size === 0) {
    bar.classList.add('hidden');
    activeTag = null;
    return;
  }

  bar.classList.remove('hidden');
  bar.innerHTML = '';

  tagMap.forEach((displayTag, normKey) => {
    const pill = document.createElement('div');
    const isActive = activeTag === normKey;
    pill.className = 'pill tag-pill' + (isActive ? ' active' : '');
    pill.textContent = '#' + displayTag;
    pill.onclick = () => {
      activeTag = isActive ? null : normKey;
      renderTagsBar();
      renderFiles();
    };
    bar.appendChild(pill);
  });
}

// --- FICHIERS ---
function getFileIcon(mime) {
  if (mime.startsWith('image/')) return '🖼️';
  if (mime === 'application/pdf') return '📄';
  if (mime.startsWith('text/')) return '📝';
  return '📎';
}

function renderFiles() {
  const list = document.getElementById('file-list');
  if (!list) return;
  list.innerHTML = '';

  const terms = normalizeStr(searchQuery).replace(/#/g, '').split(/\s+/).filter(Boolean);

  const filtered = vaultData.files.filter((f) => {
    if (activeFolderId === 'unclassified' && f.folderId) return false;
    if (activeFolderId !== 'all' && activeFolderId !== 'unclassified' && f.folderId !== activeFolderId) return false;

    if (activeTag) {
      const fileTagKeys = (f.tags || []).map(normalizeStr);
      if (!fileTagKeys.includes(activeTag)) return false;
    }

    if (terms.length > 0) {
      const folderName = vaultData.folders.find(fld => fld.id === f.folderId)?.name || '';
      const tagsStr = (f.tags || []).join(' ');
      const haystack = normalizeStr(`${f.name} ${folderName} ${tagsStr}`);
      return terms.every(term => haystack.includes(term));
    }
    return true;
  });

  const countEl = document.getElementById('file-count');
  if (countEl) countEl.textContent = filtered.length;

  if (filtered.length === 0) {
    list.innerHTML = `<div class="empty-state">Aucun document trouvé.</div>`;
    return;
  }

  filtered.forEach((f) => {
    const folder = vaultData.folders.find(fld => fld.id === f.folderId);
    const mime = inferMimeType(f);
    const row = document.createElement('div');
    row.className = 'file-row';

    const main = document.createElement('div');
    main.className = 'file-main';
    main.onclick = () => openDocumentModal(f);

    const tagsHtml = (f.tags || []).map(t => `<span class="tag-chip">#${t}</span>`).join('');

    main.innerHTML = `
      <div class="file-badge">${getFileIcon(mime)}</div>
      <div class="file-meta">
        <div class="file-title">${f.name}</div>
        <div class="file-sub">
          <span>${f.date}</span>
          <span>• ${formatFileSize(f.size)}</span>
          ${folder ? `<span class="tag-folder">📁 ${folder.name}</span>` : ''}
          ${tagsHtml}
        </div>
      </div>
    `;

    const actions = document.createElement('div');
    actions.className = 'file-actions';

    const btnEdit = document.createElement('button');
    btnEdit.className = 'icon-btn';
    btnEdit.textContent = '✎';
    btnEdit.title = 'Modifier nom, dossier ou tags';
    btnEdit.onclick = () => openEditFileModal(f, false);

    const btnDel = document.createElement('button');
    btnDel.className = 'icon-btn danger';
    btnDel.textContent = '🗑️';
    btnDel.title = 'Supprimer';
    btnDel.onclick = () => deleteFileProtected(f);

    actions.append(btnEdit, btnDel);
    row.append(main, actions);
    list.appendChild(row);
  });
}

// --- MODALE APERÇU PAGE 1 + DÉTAILS + OUVERTURE ---
async function openDocumentModal(fileMeta) {
  const status = document.getElementById('vault-status');
  try {
    status.textContent = `Déchiffrement de ${fileMeta.name}...`;
    const decBuffer = await downloadDecryptedFile(fileMeta.id);
    const mime = inferMimeType(fileMeta);
    const blob = new Blob([decBuffer], { type: mime });
    const fileObj = new File([blob], fileMeta.name, { type: mime, lastModified: Date.now() });

    if (currentPreviewUrl) URL.revokeObjectURL(currentPreviewUrl);
    currentPreviewUrl = URL.createObjectURL(blob);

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
        } catch (_) {
          previewBox.innerHTML = '<span style="font-size:13px; color:var(--text-muted);">📄 Aperçu PDF indisponible</span>';
        }
      } else if (mime.startsWith('image/')) {
        previewBox.innerHTML = '';
        const img = document.createElement('img');
        img.src = currentPreviewUrl;
        previewBox.appendChild(img);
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
    const tagsDisplay = (fileMeta.tags && fileMeta.tags.length > 0)
      ? fileMeta.tags.map(t => '#' + t).join(', ')
      : 'Aucun tag';

    const detailsGrid = document.getElementById('file-details-grid');
    if (detailsGrid) {
      detailsGrid.innerHTML = `
        <div class="details-label">Dossier</div>
        <div class="details-value">📁 ${folderName}</div>
        <div class="details-label">Tags</div>
        <div class="details-value">${tagsDisplay}</div>
        <div class="details-label">Taille</div>
        <div class="details-value">${formatFileSize(fileMeta.size)}</div>
        <div class="details-label">Type</div>
        <div class="details-value">${mime}</div>
        <div class="details-label">Ajouté le</div>
        <div class="details-value">${fileMeta.date}</div>
      `;
    }

    const btnOpenApp = document.getElementById('btn-action-open-app');
    if (btnOpenApp) {
      btnOpenApp.onclick = async () => {
        if (navigator.canShare && navigator.canShare({ files: [fileObj] })) {
          try {
            await navigator.share({ files: [fileObj], title: fileMeta.name });
            return;
          } catch (err) {
            if (err.name === 'AbortError') return;
          }
        }
        window.open(currentPreviewUrl, '_blank');
      };
    }

    const btnDownload = document.getElementById('btn-action-download');
    if (btnDownload) {
      btnDownload.onclick = async () => {
        try {
          const savedDirectly = await directSaveToPcDownloads(fileMeta.name, blob);
          if (savedDirectly) {
            status.textContent = `✅ "${fileMeta.name}" enregistré dans Téléchargements.`;
            closeOpenModal();
            return;
          }
          const a = document.createElement('a');
          a.href = currentPreviewUrl;
          a.download = fileMeta.name;
          document.body.appendChild(a);
          a.click();
          a.remove();
        } catch (err) {
          if (err && err.name === 'AbortError') return;
          status.textContent = 'Erreur téléchargement : ' + err.message;
        }
      };
    }

    status.textContent = '';
    document.getElementById('open-modal')?.classList.remove('hidden');
  } catch (e) {
    status.textContent = 'Erreur : ' + e.message;
  }
}

function closeFileViewer() {
  document.getElementById('file-viewer-modal')?.classList.add('hidden');
  document.getElementById('file-viewer-content')?.replaceChildren();
}

function closeOpenModal() {
  closeFileViewer();
  document.getElementById('open-modal')?.classList.add('hidden');
  const previewBox = document.getElementById('preview-container');
  if (previewBox) {
    previewBox.innerHTML = '';
    previewBox.onclick = null;
    previewBox.onkeydown = null;
  }
  if (currentPreviewUrl) {
    URL.revokeObjectURL(currentPreviewUrl);
    currentPreviewUrl = null;
  }
}

document.getElementById('btn-close-open-modal')?.addEventListener('click', closeOpenModal);
document.getElementById('btn-close-file-viewer')?.addEventListener('click', closeFileViewer);

// --- MODALE ÉDITION ---
function openEditFileModal(fileMeta, isNewUpload = false) {
  const heading = document.getElementById('edit-modal-heading');
  if (heading) heading.textContent = isNewUpload ? 'Classer le nouveau document' : 'Modifier le document';

  const nameInput = document.getElementById('edit-file-name');
  if (nameInput) nameInput.value = fileMeta.name;

  const tagsInput = document.getElementById('edit-file-tags');
  if (tagsInput) tagsInput.value = (fileMeta.tags || []).join(', ');

  const select = document.getElementById('edit-file-folder');
  if (select) {
    select.innerHTML = '<option value="">Non classé</option>';
    vaultData.folders.forEach((fld) => {
      const opt = document.createElement('option');
      opt.value = fld.id;
      opt.textContent = fld.name;
      if (fileMeta.folderId === fld.id) opt.selected = true;
      select.appendChild(opt);
    });
  }

  const saveBtn = document.getElementById('btn-save-file-meta');
  if (saveBtn) {
    saveBtn.onclick = async () => {
      const newName = nameInput ? nameInput.value.trim() : fileMeta.name;
      if (!newName) return;
      fileMeta.name = newName;
      if (select) fileMeta.folderId = select.value || null;
      if (tagsInput) fileMeta.tags = parseTagsInput(tagsInput.value);

      document.getElementById('edit-file-modal')?.classList.add('hidden');
      const status = document.getElementById('vault-status');
      status.textContent = 'Enregistrement des informations...';
      await saveVault();
      renderTagsBar();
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
  if (!confirm(`Supprimer définitivement "${fileMeta.name}" ?`)) return;
  const status = document.getElementById('vault-status');
  try {
    status.textContent = 'Confirmation requise pour supprimer...';
    await verifySensitiveAction();

    status.textContent = 'Suppression chiffrée en cours...';
    await s3Delete(`files/${fileMeta.id}.enc`);
    vaultData.files = vaultData.files.filter(item => item.id !== fileMeta.id);
    await saveVault();
    renderTagsBar();
    renderFiles();
    status.textContent = 'Document supprimé.';
  } catch (e) {
    status.textContent = 'Suppression annulée : ' + e.message;
  }
}

// --- AJOUT DE FICHIER ---
document.getElementById('btn-add-file').onclick = () => document.getElementById('file-input').click();

document.getElementById('file-input').onchange = async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const status = document.getElementById('vault-status');
  try {
    status.textContent = `Chiffrement de ${file.name}...`;
    const buffer = await file.arrayBuffer();
    const fileId = crypto.randomUUID();

    await uploadEncryptedFile(fileId, buffer);
    await loadVault();

    const targetFolderId = (activeFolderId !== 'all' && activeFolderId !== 'unclassified') ? activeFolderId : null;
    const newEntry = {
      id: fileId,
      name: file.name,
      type: file.type,
      size: file.size,
      folderId: targetFolderId,
      tags: [],
      date: new Date().toLocaleDateString('fr-FR')
    };

    vaultData.files.unshift(newEntry);
    await saveVault();
    renderTagsBar();
    renderFiles();
    status.textContent = '';
    e.target.value = '';

    openEditFileModal(newEntry, true);
  } catch (err) {
    status.textContent = 'Erreur : ' + err.message;
  }
};

// --- NAVIGATION CONFIGURATION & ONGLETS PC / MOBILE ---
document.getElementById('btn-show-setup').onclick = () => {
  document.getElementById('login-view')?.classList.add('hidden');
  document.getElementById('setup-view')?.classList.remove('hidden');
};
document.getElementById('btn-back-login').onclick = () => {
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

document.getElementById('btn-setup-pc-pin').onclick = async () => {
  const status = document.getElementById('setup-status');
  try {
    const masterB64 = document.getElementById('pc-master-key-input').value.trim();
    const pin = document.getElementById('pc-pin-input').value;
    const userEntry = await setupLocalPinAccess(pin, masterB64);

    document.getElementById('pc-setup-output').classList.remove('hidden');
    document.getElementById('pc-public-key-json').value = JSON.stringify(userEntry);
    status.textContent = 'Clé PC générée ! Ajoutez le JSON ci-dessus dans Scaleway puis revenez déverrouiller.';
  } catch (e) {
    status.textContent = 'Erreur : ' + e.message;
  }
};

document.getElementById('btn-register-passkey').onclick = async () => {
  const status = document.getElementById('setup-status');
  try {
    status.textContent = 'Création de la clé biométrique...';
    const name = document.getElementById('setup-username').value || 'Appareil';
    const userEntry = await registerPasskey(name);
    document.getElementById('setup-output')?.classList.remove('hidden');
    document.getElementById('public-key-json').value = JSON.stringify(userEntry);
    status.textContent = 'Passkey enregistrée ! Copiez le JSON dans Scaleway.';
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
    status.textContent = 'Appareil lié avec succès ! Vous pouvez revenir et déverrouiller.';
  } catch (e) {
    status.textContent += ' -> ÉCHEC : ' + e.message;
  }
};

document.getElementById('btn-share-key').onclick = async () => {
  const b64 = await exportRawMasterKeyB64();
  prompt('Copiez cette Clé Maître pour lier un autre appareil :', b64);
};