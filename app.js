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

// État applicatif (stocké chiffré dans index.json.enc)
let vaultData = { folders: [], files: [] };
let activeFolderId = 'all'; // 'all' | 'unclassified' | folder.id
let searchQuery = '';
let currentPreviewUrl = null;

// --- CHARGEMENT & SAUVEGARDE DE L'INDEX ---
async function loadVault() {
  const raw = await readEncryptedJson('index.json.enc', { folders: [], files: [] });
  // Compatibilité ascendante si l'ancien index était un simple tableau []
  if (Array.isArray(raw)) {
    vaultData = { folders: [], files: raw.map(f => ({ ...f, folderId: null })) };
  } else {
    vaultData = { folders: raw.folders || [], files: raw.files || [] };
  }
  renderFolders();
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
  searchQuery = '';
  document.getElementById('search-input').value = '';
  document.getElementById('file-list').innerHTML = '';
  closeOpenModal();
  document.getElementById('vault-view').classList.add('hidden');
  document.getElementById('login-view').classList.remove('hidden');
  document.getElementById('login-status').textContent = 'Coffre verrouillé.';
}

document.getElementById('btn-lock-manual').onclick = lockNow;

// --- RECHERCHE SANS CASSE ET PAR PARTIES DE NOMS ---
const normalizeStr = (str) =>
  (str || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

document.getElementById('search-input').oninput = (e) => {
  searchQuery = e.target.value;
  renderFiles();
};

// --- GESTION DES DOSSIERS (CRÉER, RENOMMER, SUPPRIMER) ---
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
      editBtn.title = 'Modifier ou supprimer le dossier';
      editBtn.onclick = async (e) => {
        e.stopPropagation();
        await editOrDeleteFolder(id, label);
      };
      pill.appendChild(editBtn);
    }

    bar.appendChild(pill);
  };

  addPill('all', 'Tous');
  addPill('unclassified', 'Non classés');
  vaultData.folders.forEach((folder) => addPill(folder.id, '📁 ' + folder.name, true));

  // Bouton créer un dossier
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

  const newName = prompt('Nouveau nom du dossier (laissez vide pour supprimer le dossier) :', folder.name);
  if (newName === null) return; // Annulé

  const status = document.getElementById('vault-status');
  try {
    if (newName.trim() === '') {
      if (!confirm(`Supprimer le dossier "${folder.name}" ? (Les fichiers seront déplacés dans "Non classés")`)) return;
      status.textContent = 'Vérification biométrique requise pour supprimer le dossier...';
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

// --- AFFICHAGE ET FILTRAGE DES FICHIERS ---
function getFileIcon(type, name) {
  if ((type || '').startsWith('image/')) return '🖼️';
  if (type === 'application/pdf' || (name || '').toLowerCase().endsWith('.pdf')) return '📄';
  if ((type || '').startsWith('text/')) return '📝';
  return '📎';
}

function renderFiles() {
  const list = document.getElementById('file-list');
  list.innerHTML = '';

  const terms = normalizeStr(searchQuery).split(/\s+/).filter(Boolean);

  const filtered = vaultData.files.filter((f) => {
    // Filtre dossier
    if (activeFolderId === 'unclassified' && f.folderId) return false;
    if (activeFolderId !== 'all' && activeFolderId !== 'unclassified' && f.folderId !== activeFolderId) return false;

    // Filtre recherche multi-mots insensible à la casse et aux accents
    if (terms.length > 0) {
      const folderName = vaultData.folders.find(fld => fld.id === f.folderId)?.name || '';
      const haystack = normalizeStr(f.name + ' ' + folderName);
      return terms.every(term => haystack.includes(term));
    }
    return true;
  });

  document.getElementById('file-count').textContent = filtered.length;

  if (filtered.length === 0) {
    list.innerHTML = `<div class="empty-state">Aucun document trouvé${searchQuery ? ' pour cette recherche' : ''}.</div>`;
    return;
  }

  filtered.forEach((f) => {
    const folder = vaultData.folders.find(fld => fld.id === f.folderId);
    const row = document.createElement('div');
    row.className = 'file-row';

    const main = document.createElement('div');
    main.className = 'file-main';
    main.onclick = () => openWithModal(f);
    main.innerHTML = `
      <div class="file-badge">${getFileIcon(f.type, f.name)}</div>
      <div class="file-meta">
        <div class="file-title">${f.name}</div>
        <div class="file-sub">
          <span>${f.date}</span>
          <span>• ${(f.size / 1024).toFixed(1)} Ko</span>
          ${folder ? `<span class="tag-folder">📁 ${folder.name}</span>` : ''}
        </div>
      </div>
    `;

    const actions = document.createElement('div');
    actions.className = 'file-actions';

    const btnEdit = document.createElement('button');
    btnEdit.className = 'icon-btn';
    btnEdit.textContent = '✎';
    btnEdit.title = 'Renommer ou déplacer';
    btnEdit.onclick = () => openEditFileModal(f);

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

// --- MODALE "OUVRIR AVEC" (APERÇU + PARTAGE NATIF + NAVIGATEUR) ---
async function openWithModal(fileMeta) {
  const status = document.getElementById('vault-status');
  try {
    status.textContent = `Déchiffrement de ${fileMeta.name}...`;
    const decBuffer = await downloadDecryptedFile(fileMeta.id);
    const mime = fileMeta.type || 'application/octet-stream';
    const blob = new Blob([decBuffer], { type: mime });
    const fileObj = new File([blob], fileMeta.name, { type: mime });

    if (currentPreviewUrl) URL.revokeObjectURL(currentPreviewUrl);
    currentPreviewUrl = URL.createObjectURL(blob);

    document.getElementById('open-modal-title').textContent = fileMeta.name;
    const previewBox = document.getElementById('preview-container');
    previewBox.innerHTML = '';

    // Aperçu intégré pour images et PDF
    if (mime.startsWith('image/')) {
      const img = document.createElement('img');
      img.src = currentPreviewUrl;
      img.className = 'preview-frame';
      previewBox.appendChild(img);
    } else if (mime === 'application/pdf') {
      const iframe = document.createElement('iframe');
      iframe.src = currentPreviewUrl;
      iframe.className = 'preview-frame';
      iframe.style.height = '45vh';
      previewBox.appendChild(iframe);
    }

    // Bouton "Ouvrir avec une application" (menu natif iOS / Android)
    const btnShare = document.getElementById('btn-action-share');
    if (navigator.canShare && navigator.canShare({ files: [fileObj] })) {
      btnShare.classList.remove('hidden');
      btnShare.onclick = async () => {
        try {
          await navigator.share({ files: [fileObj], title: fileMeta.name });
        } catch (_) {}
      };
    } else {
      btnShare.classList.add('hidden');
    }

    // Bouton "Ouvrir dans le navigateur"
    document.getElementById('btn-action-tab').onclick = () => {
      window.open(currentPreviewUrl, '_blank');
    };

    // Bouton "Enregistrer sur l'appareil"
    document.getElementById('btn-action-download').onclick = () => {
      const a = document.createElement('a');
      a.href = currentPreviewUrl;
      a.download = fileMeta.name;
      a.click();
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

// --- MODALE RENOMMER / CHANGER DE DOSSIER ---
function openEditFileModal(fileMeta) {
  document.getElementById('edit-file-name').value = fileMeta.name;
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
    document.getElementById('edit-file-modal').classList.add('hidden');
    const status = document.getElementById('vault-status');
    status.textContent = 'Mise à jour...';
    await saveVault();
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
    renderFiles();
    status.textContent = 'Document supprimé.';
  } catch (e) {
    status.textContent = 'Suppression annulée : ' + e.message;
  }
}

// --- AJOUT DE FICHIER (DANS LE DOSSIER ACTIF SI SÉLECTIONNÉ) ---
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
    vaultData.files.unshift({
      id: fileId,
      name: file.name,
      type: file.type,
      size: file.size,
      folderId: targetFolderId,
      date: new Date().toLocaleDateString('fr-FR')
    });

    await saveVault();
    renderFiles();
    status.textContent = 'Document ajouté et chiffré.';
    e.target.value = '';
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
