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
let tesseractLib = null;
let tesseractWorkerPromise = null;
let isOcrIndexing = false;

// Modèles pré-formatés de notes sécurisées (Sécurité sociale, CNI, CB, Passeport, RIB, Impôts, Mutuelle, Permis, Wi-Fi, Compte)
const NOTE_TEMPLATES = [
  {
    id: 'libre',
    label: '🗒️ Note libre',
    icon: '🗒️',
    title: '',
    tags: '',
    fields: [{ label: '', value: '', masked: true }],
    content: ''
  },
  {
    id: 'secu',
    label: '🏥 Sécurité Sociale',
    icon: '🏥',
    title: 'Sécurité Sociale / Carte Vitale',
    tags: 'sante, secu, administratif',
    fields: [
      { label: 'N° Sécurité Sociale (NIR)', value: '', masked: false },
      { label: 'Clé (2 chiffres)', value: '', masked: false },
      { label: 'Caisse (CPAM / Régime)', value: '', masked: false },
      { label: 'Mot de passe Ameli', value: '', masked: true },
      { label: 'N° Carte Vitale', value: '', masked: false }
    ],
    content: '### Informations complémentaires\n- **Médecin traitant** : \n- **Centre de rattachement** : '
  },
  {
    id: 'cni',
    label: '🪪 Carte d’identité',
    icon: '🪪',
    title: 'Carte Nationale d’Identité (CNI)',
    tags: 'identite, cni, officiel',
    fields: [
      { label: 'N° de carte (CNI)', value: '', masked: false },
      { label: 'Nom & Prénom(s)', value: '', masked: false },
      { label: 'Date & Lieu de naissance', value: '', masked: false },
      { label: 'Date de délivrance', value: '', masked: false },
      { label: 'Date d’expiration', value: '', masked: false },
      { label: 'Autorité de délivrance', value: '', masked: false }
    ],
    content: ''
  },
  {
    id: 'passeport',
    label: '🛂 Passeport',
    icon: '🛂',
    title: 'Passeport',
    tags: 'identite, passeport, voyage',
    fields: [
      { label: 'N° de Passeport', value: '', masked: false },
      { label: 'Titulaire', value: '', masked: false },
      { label: 'Nationalité', value: 'Française', masked: false },
      { label: 'Date de délivrance', value: '', masked: false },
      { label: 'Date d’expiration', value: '', masked: false },
      { label: 'Autorité de délivrance', value: '', masked: false }
    ],
    content: ''
  },
  {
    id: 'cb',
    label: '💳 Carte Bancaire',
    icon: '💳',
    title: 'Carte Bancaire',
    tags: 'banque, cb, paiement',
    fields: [
      { label: 'Numéro de carte (16 chiffres)', value: '', masked: true },
      { label: 'Date d’expiration (MM/AA)', value: '', masked: false },
      { label: 'Cryptogramme (CVV)', value: '', masked: true },
      { label: 'Code PIN', value: '', masked: true },
      { label: 'Titulaire / Banque', value: '', masked: false },
      { label: 'N° Opposition urgence', value: '0 892 705 705', masked: false }
    ],
    content: ''
  },
  {
    id: 'rib',
    label: '🏦 RIB / IBAN',
    icon: '🏦',
    title: 'RIB / Coordonnées Bancaires',
    tags: 'banque, rib, iban',
    fields: [
      { label: 'IBAN', value: '', masked: false },
      { label: 'BIC / SWIFT', value: '', masked: false },
      { label: 'Titulaire du compte', value: '', masked: false },
      { label: 'Banque / Domiciliation', value: '', masked: false },
      { label: 'Identifiant client banque', value: '', masked: false },
      { label: 'Code secret espace client', value: '', masked: true }
    ],
    content: ''
  },
  {
    id: 'impots',
    label: '🏛️ Impôts / Fiscal',
    icon: '🏛️',
    title: 'Impôts (impots.gouv.fr)',
    tags: 'impots, fiscal, administratif',
    fields: [
      { label: 'Numéro fiscal (13 chiffres)', value: '', masked: false },
      { label: 'Mot de passe impots.gouv', value: '', masked: true },
      { label: 'N° d’accès en ligne (7 chiffres)', value: '', masked: false },
      { label: 'Revenu Fiscal de Référence (RFR)', value: '', masked: false }
    ],
    content: ''
  },
  {
    id: 'permis',
    label: '🚗 Permis de conduire',
    icon: '🚗',
    title: 'Permis de conduire',
    tags: 'identite, permis, auto',
    fields: [
      { label: 'N° de dossier (NEPH / 12 chiffres)', value: '', masked: false },
      { label: 'N° de titre', value: '', masked: false },
      { label: 'Catégories (ex: B, A2)', value: 'B', masked: false },
      { label: 'Date de délivrance', value: '', masked: false },
      { label: 'Date de fin de validité', value: '', masked: false },
      { label: 'Code confidentiel Télépoints', value: '', masked: true }
    ],
    content: ''
  },
  {
    id: 'mutuelle',
    label: '🩺 Mutuelle Santé',
    icon: '🩺',
    title: 'Mutuelle / Complémentaire Santé',
    tags: 'sante, mutuelle',
    fields: [
      { label: 'Organisme Mutuelle', value: '', masked: false },
      { label: 'N° Adhérent / Contrat', value: '', masked: false },
      { label: 'N° AMC (Tiers payant)', value: '', masked: false },
      { label: 'Code télétransmission', value: '', masked: false },
      { label: 'Mot de passe espace client', value: '', masked: true }
    ],
    content: ''
  },
  {
    id: 'wifi',
    label: '📶 Wi-Fi / Box',
    icon: '📶',
    title: 'Accès Wi-Fi & Box Internet',
    tags: 'wifi, maison, reseau',
    fields: [
      { label: 'Nom du réseau (SSID)', value: '', masked: false },
      { label: 'Clé / Mot de passe Wi-Fi', value: '', masked: true },
      { label: 'Mot de passe Admin Box (192.168.1.1)', value: '', masked: true },
      { label: 'Opérateur / N° Ligne', value: '', masked: false }
    ],
    content: ''
  },
  {
    id: 'login',
    label: '🔑 Mot de passe / Clé',
    icon: '🔑',
    title: 'Accès & Codes de récupération',
    tags: 'compte, secret',
    fields: [
      { label: 'Site ou Service', value: '', masked: false },
      { label: 'Identifiant / E-mail', value: '', masked: false },
      { label: 'Mot de passe', value: '', masked: true },
      { label: 'Clé 2FA / Code de secours', value: '', masked: true }
    ],
    content: ''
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
    pdfJsLib = await import('https://esm.sh/pdfjs-dist@4.4.168/build/pdf.min.mjs');
    pdfJsLib.GlobalWorkerOptions.workerSrc = 'https://esm.sh/pdfjs-dist@4.4.168/build/pdf.worker.min.mjs';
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
const MAX_PDF_OCR_PAGES = 5;

async function extractSearchableText(arrayBuffer, mime, fileName, onStatus) {
  try {
    if (mime.startsWith('text/')) {
      return new TextDecoder().decode(arrayBuffer).replace(/\s+/g, ' ').trim().slice(0, MAX_OCR_CHARS);
    }

    if (mime === 'application/pdf') {
      const pdfjs = await getPdfJs();
      const pdf = await pdfjs.getDocument({ data: new Uint8Array(arrayBuffer.slice(0)) }).promise;
      const maxPages = Math.min(pdf.numPages, 20);
      const nativeTexts = [];

      for (let p = 1; p <= maxPages; p++) {
        const page = await pdf.getPage(p);
        const tc = await page.getTextContent();
        const pageStr = tc.items.map(it => it.str || '').join(' ').replace(/\s+/g, ' ').trim();
        if (pageStr) nativeTexts.push(pageStr);
      }

      const combinedNative = nativeTexts.join('\n').trim();
      if (combinedNative.length >= 25) {
        return combinedNative.slice(0, MAX_OCR_CHARS);
      }

      // PDF scanné (image sans couche texte) -> OCR via Tesseract sur les premières pages
      const worker = await getOcrWorker(onStatus);
      const ocrPagesCount = Math.min(pdf.numPages, MAX_PDF_OCR_PAGES);
      const ocrTexts = [];

      for (let p = 1; p <= ocrPagesCount; p++) {
        if (onStatus) onStatus(`OCR PDF ${fileName} (page ${p}/${ocrPagesCount})...`);
        const page = await pdf.getPage(p);
        const viewport = page.getViewport({ scale: 1.7 });
        const canvas = document.createElement('canvas');
        canvas.width = viewport.width;
        canvas.height = viewport.height;
        await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
        const { data } = await worker.recognize(canvas);
        if (data?.text) ocrTexts.push(data.text.replace(/\s+/g, ' ').trim());
      }
      return ocrTexts.join('\n').trim().slice(0, MAX_OCR_CHARS);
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

async function indexMissingOcrFiles() {
  if (isOcrIndexing) return;
  const unindexed = vaultData.files.filter(f => isOcrEligible(f) && typeof f.ocrText !== 'string');
  if (unindexed.length === 0) return;

  isOcrIndexing = true;
  updateOcrIndexButton();
  const status = document.getElementById('vault-status');

  try {
    for (let i = 0; i < unindexed.length; i++) {
      const f = unindexed[i];
      const mime = inferMimeType(f);
      status.textContent = `Indexation OCR (${i + 1}/${unindexed.length}) : déchiffrement de ${f.name}...`;
      const decBuffer = await downloadDecryptedFile(f.id);
      const text = await extractSearchableText(decBuffer, mime, f.name, (msg) => {
        status.textContent = `Indexation OCR (${i + 1}/${unindexed.length}) : ${msg}`;
      });
      f.ocrText = text || '';
      await saveVault();
      renderFiles();
    }
    status.textContent = '✅ Indexation OCR terminée. Vous pouvez rechercher dans le texte de tous vos fichiers.';
  } catch (err) {
    status.textContent = 'Erreur OCR : ' + err.message;
  } finally {
    isOcrIndexing = false;
    updateOcrIndexButton();
  }
}

document.getElementById('btn-ocr-index')?.addEventListener('click', indexMissingOcrFiles);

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
  updateOcrIndexButton();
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
  closeViewNoteModal();
  closeEditNoteModal();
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
      const secretText = (f.secrets || []).map(s => `${s.label} ${s.masked === false ? s.value : ''}`).join(' ');
      const noteText = f.kind === 'note' ? (f.content || '') : '';
      const ocrStr = f.ocrText || '';
      const haystack = normalizeStr(`${f.name} ${folderName} ${tagsStr} ${secretText} ${noteText} ${ocrStr}`);
      return terms.every(term => haystack.includes(term));
    }
    return true;
  });

  const countEl = document.getElementById('file-count');
  if (countEl) countEl.textContent = filtered.length;

  if (filtered.length === 0) {
    list.innerHTML = `<div class="empty-state">Aucun document ou note trouvé.</div>`;
    return;
  }

  filtered.forEach((f) => {
    const folder = vaultData.folders.find(fld => fld.id === f.folderId);
    const isNote = f.kind === 'note';
    const mime = isNote ? 'application/x-vault-note' : inferMimeType(f);
    const row = document.createElement('div');
    row.className = 'file-row';

    const main = document.createElement('div');
    main.className = 'file-main';
    main.onclick = () => isNote ? openViewNoteModal(f) : openDocumentModal(f);

    const tagsHtml = (f.tags || []).map(t => `<span class="tag-chip">#${t}</span>`).join('');
    const subMeta = isNote
      ? `• ${(f.secrets && f.secrets.length > 0) ? `${f.secrets.length} champ(s)` : 'Note chiffrée'}`
      : `• ${formatFileSize(f.size)}`;

    const ocrBadgeHtml = (!isNote && f.ocrText)
      ? `<span class="ocr-badge" title="Texte indexé pour la recherche OCR">🔎 OCR</span>`
      : '';

    const snippetText = (terms.length > 0 && !isNote && f.ocrText)
      ? getOcrMatchSnippet(f.ocrText, terms)
      : '';
    const snippetHtml = snippetText
      ? `<div class="ocr-snippet">🔎 « ${escapeHtml(snippetText)} »</div>`
      : '';

    main.innerHTML = `
      <div class="file-badge">${getFileIcon(mime, f)}</div>
      <div class="file-meta">
        <div class="file-title">${f.name}</div>
        <div class="file-sub">
          <span>${f.date}</span>
          <span>${subMeta}</span>
          ${ocrBadgeHtml}
          ${folder ? `<span class="tag-folder">📁 ${folder.name}</span>` : ''}
          ${tagsHtml}
        </div>
        ${snippetHtml}
      </div>
    `;

    const actions = document.createElement('div');
    actions.className = 'file-actions';

    if (isNote && f.secrets && f.secrets.length > 0) {
      const btnQuickCopy = document.createElement('button');
      btnQuickCopy.className = 'icon-btn';
      btnQuickCopy.textContent = '📋';
      btnQuickCopy.title = `Copier ${f.secrets[0].label || 'le secret'}`;
      btnQuickCopy.onclick = async (e) => {
        e.stopPropagation();
        await copyToClipboard(f.secrets[0].value, btnQuickCopy, '✅');
      };
      actions.appendChild(btnQuickCopy);
    }

    const btnEdit = document.createElement('button');
    btnEdit.className = 'icon-btn';
    btnEdit.textContent = '✎';
    btnEdit.title = isNote ? 'Modifier la note / les secrets' : 'Modifier nom, dossier ou tags';
    btnEdit.onclick = () => isNote ? openEditNoteModal(f) : openEditFileModal(f, false);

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
      btnDownload.onclick = () => {
        const a = document.createElement('a');
        a.href = currentPreviewUrl;
        a.download = fileMeta.name;
        document.body.appendChild(a);
        a.click();
        a.remove();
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

  const tagsInput = document.getElementById('edit-file-tags');
  if (tagsInput) tagsInput.value = (firstMeta.tags || []).join(', ');

  const select = document.getElementById('edit-file-folder');
  if (select) {
    select.innerHTML = '<option value="">Non classé</option>';
    vaultData.folders.forEach((fld) => {
      const opt = document.createElement('option');
      opt.value = fld.id;
      opt.textContent = fld.name;
      if (firstMeta.folderId === fld.id) opt.selected = true;
      select.appendChild(opt);
    });
  }

  const saveBtn = document.getElementById('btn-save-file-meta');
  if (saveBtn) {
    saveBtn.onclick = async () => {
      if (!isBatch) {
        const newName = nameInput ? nameInput.value.trim() : firstMeta.name;
        if (!newName) return;
        firstMeta.name = newName;
      }
      const chosenFolder = select ? (select.value || null) : null;
      const chosenTags = tagsInput ? parseTagsInput(tagsInput.value) : [];

      targets.forEach((item) => {
        item.folderId = chosenFolder;
        item.tags = [...chosenTags];
      });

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
    if (fileMeta.kind !== 'note') {
      await s3Delete(`files/${fileMeta.id}.enc`);
    }
    vaultData.files = vaultData.files.filter(item => item.id !== fileMeta.id);
    await saveVault();
    renderTagsBar();
    renderFiles();
    status.textContent = 'Élément supprimé.';
  } catch (e) {
    status.textContent = 'Suppression annulée : ' + e.message;
  }
}

// --- NOTES SÉCURISÉES & COFFRE À SECRETS ---
async function copyToClipboard(text, btnEl, feedback = 'Copié !') {
  try {
    await navigator.clipboard.writeText(text || '');
    if (btnEl) {
      const prev = btnEl.textContent;
      btnEl.textContent = feedback;
      setTimeout(() => { btnEl.textContent = prev; }, 1400);
    }
  } catch (_) {}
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

function openViewNoteModal(noteItem) {
  const titleEl = document.getElementById('view-note-title');
  if (titleEl) titleEl.textContent = noteItem.name;

  const secretsContainer = document.getElementById('view-note-secrets');
  if (secretsContainer) {
    secretsContainer.innerHTML = '';
    const secrets = Array.isArray(noteItem.secrets) ? noteItem.secrets : [];
    secrets.forEach((sec) => {
      const row = document.createElement('div');
      row.className = 'secret-row';

      const lbl = document.createElement('div');
      lbl.className = 'secret-label';
      lbl.textContent = sec.label || 'Secret';

      const val = document.createElement('div');
      val.className = 'secret-value';
      const isMasked = sec.masked !== false;
      let revealed = !isMasked;
      val.textContent = revealed ? sec.value : '••••••••••••';

      row.append(lbl, val);

      if (isMasked) {
        const btnToggle = document.createElement('button');
        btnToggle.className = 'icon-btn';
        btnToggle.textContent = '👁️';
        btnToggle.title = 'Afficher / Masquer';
        btnToggle.onclick = () => {
          revealed = !revealed;
          val.textContent = revealed ? sec.value : '••••••••••••';
          btnToggle.textContent = revealed ? '🙈' : '👁️';
        };
        row.appendChild(btnToggle);
      }

      const btnCopy = document.createElement('button');
      btnCopy.className = 'icon-btn';
      btnCopy.textContent = '📋 Copier';
      btnCopy.style.fontSize = '12px';
      btnCopy.onclick = () => copyToClipboard(sec.value, btnCopy, '✅ Copié');
      row.appendChild(btnCopy);

      secretsContainer.appendChild(row);
    });
  }

  const bodyEl = document.getElementById('view-note-body');
  if (bodyEl) {
    if (noteItem.content && noteItem.content.trim()) {
      bodyEl.innerHTML = renderLightMarkdown(noteItem.content);
      bodyEl.classList.remove('hidden');
    } else {
      bodyEl.innerHTML = '';
      bodyEl.classList.add('hidden');
    }
  }

  const folderName = vaultData.folders.find(fld => fld.id === noteItem.folderId)?.name || 'Non classé';
  const tagsDisplay = (noteItem.tags && noteItem.tags.length > 0)
    ? noteItem.tags.map(t => '#' + t).join(', ')
    : 'Aucun tag';

  const detailsEl = document.getElementById('view-note-details');
  if (detailsEl) {
    detailsEl.innerHTML = `
      <div class="details-label">Dossier</div>
      <div class="details-value">📁 ${escapeHtml(folderName)}</div>
      <div class="details-label">Tags</div>
      <div class="details-value">${escapeHtml(tagsDisplay)}</div>
      <div class="details-label">Modifié le</div>
      <div class="details-value">${escapeHtml(noteItem.date)}</div>
    `;
  }

  const btnCopyAll = document.getElementById('btn-copy-all-note');
  if (btnCopyAll) {
    btnCopyAll.onclick = () => {
      const parts = [];
      (noteItem.secrets || []).forEach(s => parts.push(`${s.label || 'Secret'}: ${s.value}`));
      if (noteItem.content) parts.push(noteItem.content);
      copyToClipboard(parts.join('\n'), btnCopyAll, '✅ Note copiée');
    };
  }

  const btnEdit = document.getElementById('btn-edit-from-view-note');
  if (btnEdit) {
    btnEdit.onclick = () => {
      closeViewNoteModal();
      openEditNoteModal(noteItem);
    };
  }

  document.getElementById('view-note-modal')?.classList.remove('hidden');
}

function closeViewNoteModal() {
  document.getElementById('view-note-modal')?.classList.add('hidden');
  const secretsContainer = document.getElementById('view-note-secrets');
  if (secretsContainer) secretsContainer.innerHTML = '';
  const bodyEl = document.getElementById('view-note-body');
  if (bodyEl) bodyEl.innerHTML = '';
}

document.getElementById('btn-close-view-note')?.addEventListener('click', closeViewNoteModal);

function addSecretEditorRow(container, initial = { label: '', value: '', masked: true }) {
  const row = document.createElement('div');
  row.className = 'secret-edit-row';

  const labelInput = document.createElement('input');
  labelInput.type = 'text';
  labelInput.placeholder = 'Libellé (ex: Code PIN, IBAN, Mot de passe)';
  labelInput.value = initial.label || '';

  const valueInput = document.createElement('input');
  valueInput.type = initial.masked !== false ? 'password' : 'text';
  valueInput.placeholder = 'Valeur secrète...';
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

  const removeBtn = document.createElement('button');
  removeBtn.type = 'button';
  removeBtn.className = 'icon-btn danger';
  removeBtn.textContent = '✕';
  removeBtn.title = 'Retirer ce champ';
  removeBtn.onclick = () => row.remove();

  row.append(labelInput, valueInput, toggleMaskBtn, removeBtn);
  container.appendChild(row);
}

function openEditNoteModal(existingNote = null) {
  const isNew = !existingNote;
  let currentTemplateId = existingNote?.templateId || 'libre';

  const heading = document.getElementById('edit-note-heading');
  if (heading) heading.textContent = isNew ? 'Nouvelle fiche / note chiffrée' : 'Modifier la fiche chiffrée';

  const titleInput = document.getElementById('note-title-input');
  if (titleInput) titleInput.value = existingNote ? existingNote.name : '';

  const tagsInput = document.getElementById('note-tags-input');
  if (tagsInput) tagsInput.value = existingNote ? (existingNote.tags || []).join(', ') : '';

  const contentInput = document.getElementById('note-content-input');
  if (contentInput) contentInput.value = existingNote ? (existingNote.content || '') : '';

  const folderSelect = document.getElementById('note-folder-select');
  const defaultFolderId = existingNote
    ? existingNote.folderId
    : ((activeFolderId !== 'all' && activeFolderId !== 'unclassified') ? activeFolderId : null);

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

  const secretsEditor = document.getElementById('note-secrets-editor');
  if (secretsEditor) {
    secretsEditor.innerHTML = '';
    const existingSecrets = existingNote && Array.isArray(existingNote.secrets) ? existingNote.secrets : [];
    if (existingSecrets.length > 0) {
      existingSecrets.forEach(s => addSecretEditorRow(secretsEditor, s));
    } else {
      addSecretEditorRow(secretsEditor, { label: '', value: '', masked: true });
    }
  }

  const templatesBar = document.getElementById('note-templates-bar');
  if (templatesBar) {
    templatesBar.innerHTML = '';
    NOTE_TEMPLATES.forEach((tpl) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'template-chip' + (currentTemplateId === tpl.id ? ' active' : '');
      chip.textContent = tpl.label;
      chip.onclick = () => {
        currentTemplateId = tpl.id;
        templatesBar.querySelectorAll('.template-chip').forEach(c => c.classList.remove('active'));
        chip.classList.add('active');

        if (titleInput && (!titleInput.value.trim() || NOTE_TEMPLATES.some(t => t.title === titleInput.value.trim()))) {
          titleInput.value = tpl.title;
        }
        if (tagsInput && (!tagsInput.value.trim() || NOTE_TEMPLATES.some(t => t.tags === tagsInput.value.trim()))) {
          tagsInput.value = tpl.tags;
        }
        if (contentInput && !contentInput.value.trim() && tpl.content) {
          contentInput.value = tpl.content;
        }
        if (secretsEditor) {
          const existingValues = new Map();
          secretsEditor.querySelectorAll('.secret-edit-row').forEach((r) => {
            const ins = r.querySelectorAll('input');
            const lbl = ins[0]?.value.trim();
            const val = ins[1]?.value;
            if (lbl && val) existingValues.set(lbl.toLowerCase(), val);
          });
          secretsEditor.innerHTML = '';
          tpl.fields.forEach((f) => {
            const preservedVal = existingValues.get((f.label || '').toLowerCase()) || f.value || '';
            addSecretEditorRow(secretsEditor, { label: f.label, value: preservedVal, masked: f.masked });
          });
        }
      };
      templatesBar.appendChild(chip);
    });
  }

  const btnAddRow = document.getElementById('btn-add-secret-row');
  if (btnAddRow && secretsEditor) {
    btnAddRow.onclick = () => addSecretEditorRow(secretsEditor, { label: '', value: '', masked: true });
  }

  const btnSave = document.getElementById('btn-save-note');
  if (btnSave) {
    btnSave.onclick = async () => {
      const title = titleInput?.value.trim();
      if (!title) {
        alert('Veuillez donner un titre à cette fiche.');
        titleInput?.focus();
        return;
      }

      const secrets = [];
      secretsEditor?.querySelectorAll('.secret-edit-row').forEach((row) => {
        const inputs = row.querySelectorAll('input');
        const label = inputs[0]?.value.trim() || '';
        const value = inputs[1]?.value || '';
        const maskBtn = row.querySelector('button[data-masked]');
        const masked = maskBtn ? maskBtn.dataset.masked === 'true' : true;
        if (label || value) {
          secrets.push({ label: label || 'Champ', value, masked });
        }
      });

      const content = contentInput?.value || '';
      const folderId = folderSelect?.value || null;
      const tags = parseTagsInput(tagsInput?.value || '');
      const dateStr = new Date().toLocaleDateString('fr-FR');

      const status = document.getElementById('vault-status');
      try {
        closeEditNoteModal();
        status.textContent = 'Chiffrement et sauvegarde de la fiche...';
        if (existingNote) {
          existingNote.name = title;
          existingNote.templateId = currentTemplateId;
          existingNote.folderId = folderId;
          existingNote.tags = tags;
          existingNote.secrets = secrets;
          existingNote.content = content;
          existingNote.date = dateStr;
        } else {
          vaultData.files.unshift({
            id: crypto.randomUUID(),
            kind: 'note',
            templateId: currentTemplateId,
            name: title,
            folderId,
            tags,
            secrets,
            content,
            date: dateStr
          });
        }
        await saveVault();
        renderTagsBar();
        renderFiles();
        status.textContent = '';
      } catch (err) {
        status.textContent = 'Erreur : ' + err.message;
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
document.getElementById('btn-add-note')?.addEventListener('click', () => openEditNoteModal(null));

// --- AJOUT DE FICHIER(S) ---
document.getElementById('btn-add-file').onclick = () => document.getElementById('file-input').click();

document.getElementById('file-input').onchange = async (e) => {
  const files = Array.from(e.target.files || []);
  if (files.length === 0) return;
  const status = document.getElementById('vault-status');
  try {
    await loadVault();
    const targetFolderId = (activeFolderId !== 'all' && activeFolderId !== 'unclassified') ? activeFolderId : null;
    const dateStr = new Date().toLocaleDateString('fr-FR');
    const addedEntries = [];

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const prefix = files.length > 1 ? `(${i + 1}/${files.length}) ` : '';
      status.textContent = `${prefix}Chiffrement de ${file.name}...`;

      const buffer = await file.arrayBuffer();
      const fileId = crypto.randomUUID();
      await uploadEncryptedFile(fileId, buffer);

      const newEntry = {
        id: fileId,
        name: file.name,
        type: file.type,
        size: file.size,
        folderId: targetFolderId,
        tags: [],
        date: dateStr
      };

      if (isOcrEligible(newEntry)) {
        status.textContent = `${prefix}Extraction texte / OCR de ${file.name}...`;
        const mime = inferMimeType(newEntry);
        newEntry.ocrText = await extractSearchableText(buffer, mime, file.name, (msg) => {
          status.textContent = `${prefix}${msg}`;
        });
      }

      vaultData.files.unshift(newEntry);
      addedEntries.push(newEntry);
    }

    status.textContent = 'Mise à jour de l\'index chiffré...';
    await saveVault();
    renderTagsBar();
    renderFiles();
    updateOcrIndexButton();
    status.textContent = '';
    e.target.value = '';

    openEditFileModal(addedEntries, true);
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