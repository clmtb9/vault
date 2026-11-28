import {
  bufToB64,
  lockVaultMemory,
  unlockWithBiometrics,
  verifyBiometricAction,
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
  navigator.serviceWorker.register('/vault/sw.js').catch(() => {});
}

let vaultData = { folders: [], files: [] };
let activeFolderId = 'all';
let activeTag = null;
let searchQuery = '';
let currentPreviewUrl = null;
let pdfJsLib = null;

// Chargement à la demande de PDF.js pour dessiner la 1re page sur Android/iOS
async function getPdfJs() {
  if (!pdfJsLib) {
    pdfJsLib = await import('https://esm.sh/pdfjs-dist@4.4.168/build/pdf.min.mjs');
    pdfJsLib.GlobalWorkerOptions.workerSrc = 'https://esm.sh/pdfjs-dist@4.4.168/build/pdf.worker.min.mjs';
  }
  return pdfJsLib;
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

// --- CHARGEMENT & SAUVEGARDE ---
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

// --- VERROUILLAGE / DÉVERROUILLAGE ---
document.getElementById('btn-unlock').onclick = async () => {
  const status = document.getElementById('login-status');
  try {
    await unlockWithBiometrics((msg) => { status.textContent = msg; });
    status.textContent = 'Chargement du coffre...';
    await loadVault();
    status.textContent = '';
    document.getElementById('login-view').classList.add('hidden');
    document.getElementById('vault-view').classList.remove('hidden');
  } catch (e) {
    status.textContent = 'Erreur : ' + e.message;
  }
};

function lockNow() {
  lockVaultMemory();
  vaultData = { folders: [], files: [] };
  activeFolderId = 'all';
  activeTag = null;
  searchQuery = '';
  document.getElementById('search-input').value = '';
  document.getElementById('file-list').innerHTML = '';
  closeOpenModal();
  document.getElementById('vault-view').classList.add('hidden');
  document.getElementById('login-view').classList.remove('hidden');
  document.getElementById('login-status').textContent = 'Coffre verrouillé.';
}

document.getElementById('btn-lock-manual').onclick = lockNow;

// --- RECHERCHE SANS CASSE ET PAR PARTIES DE NOMS / TAGS ---
document.getElementById('search-input').oninput = (e) => {
  searchQuery = e.target.value;
  renderFiles();
};

// --- BARRE DES DOSSIERS ---
function renderFolders() {
  const bar = document.getElementById('folders-bar');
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
      status.textContent = 'Confirmez votre empreinte pour supprimer le dossier...';
      await verifyBiometricAction();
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

// --- BARRE DES TAGS ---
function renderTagsBar() {
  const bar = document.getElementById('tags-bar');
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

// --- LISTE DES FICHIERS ---
function getFileIcon(mime) {
  if (mime.startsWith('image/')) return '🖼️';
  if (mime === 'application/pdf') return '📄';
  if (mime.startsWith('text/')) return '📝';
  return '📎';
}

function renderFiles() {
  const list = document.getElementById('file-list');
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

  document.getElementById('file-count').textContent = filtered.length;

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

    const tagsHtml = (f.tags || [])
      .map(t => `<span class="tag-chip">#${t}</span>`)
      .join('');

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
    btnDel.title = 'Supprimer (empreinte requise)';
    btnDel.onclick = () => deleteFileWithBiometrics(f);

    actions.append(btnEdit, btnDel);
    row.append(main, actions);
    list.appendChild(row);
  });
}

// --- MODALE : APERÇU PAGE 1 + DÉTAILS + OUVERTURE EXTERNE DIRECTE ---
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

    // 1. Titre
    document.getElementById('open-modal-title').textContent = fileMeta.name;

    // 2. Rendu de l'aperçu de la première page
    const previewBox = document.getElementById('preview-container');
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
      previewBox.innerHTML = `<div class="preview-text">${text.replace(/</g, '<')}</div>`;
    } else {
      previewBox.innerHTML = `<span style="font-size:36px;">${getFileIcon(mime)}</span>`;
    }

    // 3. Fiche détaillée du fichier
    const folderName = vaultData.folders.find(fld => fld.id === fileMeta.folderId)?.name || 'Non classé';
    const tagsDisplay = (fileMeta.tags && fileMeta.tags.length > 0)
      ? fileMeta.tags.map(t => '#' + t).join(', ')
      : 'Aucun tag';

    document.getElementById('file-details-grid').innerHTML = `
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

    // 4. Bouton "Ouvrir avec" (Déclenche directement le sélecteur d'applications Android / Lecteur PDF Drive)
    const btnOpenApp = document.getElementById('btn-action-open-app');
    btnOpenApp.onclick = async () => {
      if (navigator.canShare && navigator.canShare({ files: [fileObj] })) {
        try {
          await navigator.share({ files: [fileObj], title: fileMeta.name });
          return;
        } catch (err) {
          if (err.name === 'AbortError') return; // L'utilisateur a fermé le sélecteur Android
        }
      }
      // Repli bureau si navigator.share(files) n'est pas supporté par le navigateur PC
      window.open(currentPreviewUrl, '_blank');
    };

    // 5. Bouton "Télécharger sur l'appareil"
    document.getElementById('btn-action-download').onclick = () => {
      const a = document.createElement('a');
      a.href = currentPreviewUrl;
      a.download = fileMeta.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
    };

    status.textContent = '';
    document.getElementById('open-modal').classList.remove('hidden');
  } catch (e) {
    status.textContent = 'Erreur : ' + e.message;
  }
}

function closeOpenModal() {
  document.getElementById('open-modal').classList.add('hidden');
  document.getElementById('preview-container').innerHTML = '';
  if (currentPreviewUrl) {
    URL.revokeObjectURL(currentPreviewUrl);
    currentPreviewUrl = null;
  }
}

document.getElementById('btn-close-open-modal').onclick = closeOpenModal;

// --- MODALE ÉDITION : NOM, DOSSIER ET TAGS ---
function openEditFileModal(fileMeta, isNewUpload = false) {
  document.getElementById('edit-modal-heading').textContent = isNewUpload ? 'Classer le nouveau document' : 'Modifier le document';
  document.getElementById('edit-file-name').value = fileMeta.name;
  document.getElementById('edit-file-tags').value = (fileMeta.tags || []).join(', ');

  const select = document.getElementById('edit-file-folder');
  select.innerHTML = '<option value="">Non classé</option>';
  vaultData.folders.forEach((fld) => {
    const opt = document.createElement('option');
    opt.value = fld.id;
    opt.textContent = fld.name;
    if (fileMeta.folderId === fld.id) opt.selected = true;
    select.appendChild(opt);
  });

  document.getElementById('btn-save-file-meta').onclick = async () => {
    const newName = document.getElementById('edit-file-name').value.trim();
    if (!newName) return;
    fileMeta.name = newName;
    fileMeta.folderId = select.value || null;
    fileMeta.tags = parseTagsInput(document.getElementById('edit-file-tags').value);

    document.getElementById('edit-file-modal').classList.add('hidden');
    const status = document.getElementById('vault-status');
    status.textContent = 'Enregistrement des informations...';
    await saveVault();
    renderTagsBar();
    renderFiles();
    status.textContent = '';
  };

  document.getElementById('edit-file-modal').classList.remove('hidden');
}

document.getElementById('btn-close-edit-modal').onclick = () => {
  document.getElementById('edit-file-modal').classList.add('hidden');
};

// --- SUPPRESSION PROTÉGÉE PAR EMPREINTE ---
async function deleteFileWithBiometrics(fileMeta) {
  if (!confirm(`Supprimer définitivement "${fileMeta.name}" ?`)) return;
  const status = document.getElementById('vault-status');
  try {
    status.textContent = 'Confirmez votre empreinte pour supprimer...';
    await verifyBiometricAction();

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

// --- AJOUT DE FICHIER + OUVERTURE DIRECTE DU CLASSEMENT (DOSSIER / TAGS) ---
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

    // Proposer immédiatement de choisir le dossier et les tags du document ajouté
    openEditFileModal(newEntry, true);
  } catch (err) {
    status.textContent = 'Erreur : ' + err.message;
  }
};

// --- NAVIGATION CONFIGURATION & PARTAGE CLÉ ---
document.getElementById('btn-show-setup').onclick = () => {
  document.getElementById('login-view').classList.add('hidden');
  document.getElementById('setup-view').classList.remove('hidden');
};
document.getElementById('btn-back-login').onclick = () => {
  document.getElementById('setup-view').classList.add('hidden');
  document.getElementById('login-view').classList.remove('hidden');
};

document.getElementById('btn-register-passkey').onclick = async () => {
  const status = document.getElementById('setup-status');
  try {
    status.textContent = 'Création de la clé biométrique...';
    const name = document.getElementById('setup-username').value || 'Appareil';
    const userEntry = await registerPasskey(name);
    document.getElementById('setup-output').classList.remove('hidden');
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
