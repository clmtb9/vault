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
  downloadDecryptedFile,
  deleteStoredFile,
  CHUNK_SIZE,
  exportRawMasterKeyB64
} from './vault-core.js';
import { configureUploadQueue, enqueueFiles, showInterruptedUploads } from './upload-queue.js';
import { findDatesInText, extractTemplateFields, supportsOcrFill } from './ocr-fields.js';
import {
  DEFAULT_PEOPLE, HOUSEHOLD_ID, DOC_TYPES, TYPE_BY_ID, DEFAULT_FOLDER_NAMES, BUILTIN_VIEWS,
  detectDocType, suggestPersonId, suggestFolderId, suggestFolderToCreate, suggestFileName, matchesExpiryFilter
} from './organize.js';

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/vault/sw.js', { updateViaCache: 'none' }).then(reg => reg.update()).catch(() => {});
}

let vaultData = { folders: [], files: [], people: [], views: [] };
let activeFolderId = 'all';
let activePersonId = 'all';
let activeTypeId = 'all';
let activeExpiry = null;
let selectionMode = false;
const selectedIds = new Set();
let lastFilteredIds = [];
let searchQuery = '';
let currentPreviewUrl = null;
let pdfJsLib = null;
let tesseractLib = null;
let tesseractWorkerPromise = null;
let isOcrIndexing = false;

function showLoadingOverlay(message = 'Chargement...') {
  const overlay = document.getElementById('loading-overlay');
  const label = document.getElementById('loading-overlay-text');
  if (label) label.textContent = message;
  overlay?.classList.remove('hidden');
}

function hideLoadingOverlay() {
  document.getElementById('loading-overlay')?.classList.add('hidden');
}

// --- GESTION DU BOUTON RETOUR (NAVIGATION MODALES & CONFIRMATION FERMETURE) ---
function initBackNavigationGuard() {
  window.history.replaceState({ vaultGuard: 'root' }, '');
  window.history.pushState({ vaultGuard: 'active' }, '');

  window.addEventListener('popstate', () => {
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
const OCR_MAX_BYTES = 40 * 1024 * 1024;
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
      const decBuffer = await downloadDecryptedFile(f.id, f);
      const text = await extractSearchableText(decBuffer, mime, f.name, (msg) => {
        status.textContent = `Indexation OCR (${i + 1}/${unindexed.length}) : ${msg}`;
      });
      f.ocrText = text || '';
      applyAutoExpiry(f);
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

// Paliers de rappel : 30 j, 7 j, 1 j avant, puis le jour même / après expiration
function expiryStageFor(days) {
  if (days <= 0) return 0;
  if (days <= 1) return 1;
  if (days <= 7) return 7;
  if (days <= 30) return 30;
  return null;
}

function describeExpiry(days) {
  if (days < 0) return `a expiré il y a ${-days} jour${-days > 1 ? 's' : ''}`;
  if (days === 0) return 'expire aujourd’hui';
  if (days === 1) return 'expire demain';
  return `expire dans ${days} jours`;
}

function createExpiryBadgeHtml(fileMeta) {
  if (!fileMeta.expiresAt) return '';
  const days = daysUntil(fileMeta.expiresAt);
  if (days < 0) return `<span class="expiry-badge expired">⛔ Expiré le ${formatIsoDateFr(fileMeta.expiresAt)}</span>`;
  if (days <= 30) return `<span class="expiry-badge warn">⏰ ${days === 0 ? 'Expire aujourd’hui' : `Expire dans ${days} j`}</span>`;
  return `<span class="expiry-badge">📅 Exp. ${formatIsoDateFr(fileMeta.expiresAt)}</span>`;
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
  const schedule = { items };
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
      const stage = expiryStageFor(daysUntil(item.due));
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
  showInterruptedUploads();
  await autoDetectExpiries();
  await checkExpiryReminders();
  await importPendingSharedFiles();
}

// --- VISIONNEUSE PLEIN ÉCRAN : PDF multi-pages + zoom, images, lecteur audio / vidéo ---
let viewerCleanup = null;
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

async function openPdfViewer(content, toolbar, decBuffer) {
  const pdfjs = await getPdfJs();
  const pdf = await pdfjs.getDocument({ data: new Uint8Array(decBuffer.slice(0)) }).promise;
  const stage = document.createElement('div');
  stage.className = 'pdf-stage';
  content.classList.add('pdf-mode');
  content.appendChild(stage);

  let pageNum = 1;
  let zoom = 1;
  let renderId = 0;
  let renderTask = null;

  const prevBtn = viewerButton('◀', 'Page précédente', () => goTo(pageNum - 1));
  const nextBtn = viewerButton('▶', 'Page suivante', () => goTo(pageNum + 1));
  const pageInput = document.createElement('input');
  pageInput.type = 'number';
  pageInput.min = '1';
  pageInput.max = String(pdf.numPages);
  pageInput.className = 'viewer-page-input';
  pageInput.setAttribute('aria-label', 'Numéro de page');
  pageInput.onchange = () => goTo(parseInt(pageInput.value, 10) || pageNum);
  const pageTotal = document.createElement('span');
  pageTotal.className = 'viewer-label';
  pageTotal.textContent = `/ ${pdf.numPages}`;
  const zoomOutBtn = viewerButton('−', 'Zoom arrière', () => setZoom(zoom - ZOOM_STEP));
  const zoomLabel = viewerButton('100 %', 'Ajuster à la largeur', () => setZoom(1));
  const zoomInBtn = viewerButton('+', 'Zoom avant', () => setZoom(zoom + ZOOM_STEP));
  toolbar.replaceChildren(prevBtn, pageInput, pageTotal, nextBtn, zoomOutBtn, zoomLabel, zoomInBtn);

  const updateUi = () => {
    pageInput.value = String(pageNum);
    prevBtn.disabled = pageNum <= 1;
    nextBtn.disabled = pageNum >= pdf.numPages;
    zoomLabel.textContent = `${Math.round(zoom * 100)} %`;
    zoomOutBtn.disabled = zoom <= ZOOM_MIN;
    zoomInBtn.disabled = zoom >= ZOOM_MAX;
  };

  async function render() {
    const id = ++renderId;
    if (renderTask) renderTask.cancel();
    const page = await pdf.getPage(pageNum);
    if (id !== renderId) return;

    const natural = page.getViewport({ scale: 1 });
    const available = Math.max(200, content.clientWidth - 24);
    const cssScale = (available / natural.width) * zoom;
    let outScale = cssScale * Math.min(window.devicePixelRatio || 1, 2.5);
    const pixels = natural.width * natural.height * outScale * outScale;
    if (pixels > MAX_CANVAS_PIXELS) outScale *= Math.sqrt(MAX_CANVAS_PIXELS / pixels);

    const viewport = page.getViewport({ scale: outScale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    canvas.style.width = `${natural.width * cssScale}px`;
    canvas.style.height = `${natural.height * cssScale}px`;
    renderTask = page.render({ canvasContext: canvas.getContext('2d'), viewport });
    try {
      await renderTask.promise;
    } catch (err) {
      if (err?.name === 'RenderingCancelledException') return;
      throw err;
    }
    if (id !== renderId) return;
    stage.replaceChildren(canvas);
    stage.style.transform = '';
  }

  function goTo(n) {
    const target = Math.min(pdf.numPages, Math.max(1, n));
    if (target === pageNum) { updateUi(); return; }
    pageNum = target;
    content.scrollTo(0, 0);
    updateUi();
    render();
  }

  function setZoom(z) {
    zoom = clampZoom(z);
    updateUi();
    render();
  }

  // Gestes tactiles : pincer pour zoomer, balayer pour changer de page (quand la page tient dans l'écran)
  let pinchStart = null;
  let swipeStart = null;
  const dist = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  const onTouchStart = (e) => {
    if (e.touches.length === 2) {
      pinchStart = { d: dist(e.touches), zoom };
      swipeStart = null;
    } else if (e.touches.length === 1) {
      swipeStart = { x: e.touches[0].clientX, y: e.touches[0].clientY };
    }
  };
  const onTouchMove = (e) => {
    if (pinchStart && e.touches.length === 2) {
      const ratio = clampZoom(pinchStart.zoom * (dist(e.touches) / pinchStart.d)) / pinchStart.zoom;
      stage.style.transformOrigin = 'top center';
      stage.style.transform = `scale(${ratio})`;
      pinchStart.pending = pinchStart.zoom * ratio;
    }
  };
  const onTouchEnd = (e) => {
    if (pinchStart) {
      if (e.touches.length < 2) {
        const next = pinchStart.pending;
        pinchStart = null;
        if (next) setZoom(next);
      }
      return;
    }
    if (swipeStart && e.changedTouches.length === 1 && zoom <= 1.05) {
      const dx = e.changedTouches[0].clientX - swipeStart.x;
      const dy = e.changedTouches[0].clientY - swipeStart.y;
      if (Math.abs(dx) > 70 && Math.abs(dy) < 45) goTo(pageNum + (dx < 0 ? 1 : -1));
    }
    swipeStart = null;
  };
  content.addEventListener('touchstart', onTouchStart, { passive: true });
  content.addEventListener('touchmove', onTouchMove, { passive: true });
  content.addEventListener('touchend', onTouchEnd, { passive: true });

  let resizeTimer = null;
  const onResize = () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(render, 250); };
  window.addEventListener('resize', onResize);

  const removeKeys = addViewerKeys((e) => {
    if (e.key === 'ArrowRight' || e.key === 'PageDown') { e.preventDefault(); goTo(pageNum + 1); }
    else if (e.key === 'ArrowLeft' || e.key === 'PageUp') { e.preventDefault(); goTo(pageNum - 1); }
    else if (e.key === '+' || e.key === '=') setZoom(zoom + ZOOM_STEP);
    else if (e.key === '-') setZoom(zoom - ZOOM_STEP);
    else if (e.key === '0') setZoom(1);
  });

  viewerCleanup = () => {
    renderId++;
    if (renderTask) renderTask.cancel();
    clearTimeout(resizeTimer);
    window.removeEventListener('resize', onResize);
    content.removeEventListener('touchstart', onTouchStart);
    content.removeEventListener('touchmove', onTouchMove);
    content.removeEventListener('touchend', onTouchEnd);
    content.classList.remove('pdf-mode');
    removeKeys();
    pdf.destroy();
  };

  updateUi();
  await render();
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

  if (viewerCleanup) { viewerCleanup(); viewerCleanup = null; }
  title.textContent = fileMeta.name;
  content.replaceChildren();
  toolbar.replaceChildren();
  modal.classList.remove('hidden');

  if (mime === 'application/pdf') {
    try {
      await openPdfViewer(content, toolbar, decBuffer);
    } catch (_) {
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

async function loadVault() {
  const raw = await readEncryptedJson('index.json.enc', { folders: [], files: [] });
  if (Array.isArray(raw)) {
    vaultData = { folders: [], files: raw.map(f => ({ ...f, folderId: null, tags: [] })), people: [], views: [] };
  } else {
    vaultData = {
      folders: raw.folders || [],
      files: (raw.files || []).map(f => ({ ...f, tags: Array.isArray(f.tags) ? f.tags : [] })),
      people: Array.isArray(raw.people) ? raw.people : [],
      views: Array.isArray(raw.views) ? raw.views : []
    };
  }
  // Premier chargement : personnes par défaut (enregistrées avec la prochaine sauvegarde de l'index)
  if (vaultData.people.length === 0) vaultData.people = DEFAULT_PEOPLE.map((p) => ({ ...p }));
  renderPeopleBar();
  renderFolders();
  renderFiles();
  updateOcrIndexButton();
}

async function saveVault() {
  await writeEncryptedJson('index.json.enc', vaultData);
  try { await syncExpirySchedule(); } catch (_) {}
}

// --- DÉVERROUILLAGE PAR PIN PC ---
document.getElementById('pin-login-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const status = document.getElementById('login-status');
  const pinInput = document.getElementById('login-pin-input');
  try {
    showLoadingOverlay('Vérification du code PIN...');
    await unlockWithLocalPin(pinInput.value, (msg) => {
      status.textContent = msg;
      showLoadingOverlay(msg);
    });
    status.textContent = 'Chargement du coffre...';
    showLoadingOverlay('Déchiffrement du coffre...');
    await loadVault();
    pinInput.value = '';
    status.textContent = '';
    document.getElementById('login-view')?.classList.add('hidden');
    document.getElementById('vault-view')?.classList.remove('hidden');
    runAfterUnlockTasks();
    maybePromptNotificationPermissionOnFirstLaunch();
  } catch (err) {
    status.textContent = 'Erreur : ' + err.message;
  } finally {
    hideLoadingOverlay();
  }
});

// --- DÉVERROUILLAGE PAR EMPREINTE ---
let isBioUnlockInProgress = false;

async function triggerBiometricUnlock({ silentOnFail = false } = {}) {
  if (isBioUnlockInProgress) return;
  isBioUnlockInProgress = true;
  const status = document.getElementById('login-status');
  try {
    showLoadingOverlay('Authentification biométrique...');
    await unlockWithBiometrics((msg) => {
      status.textContent = msg;
      showLoadingOverlay(msg);
    });
    status.textContent = 'Chargement du coffre...';
    showLoadingOverlay('Déchiffrement du coffre...');
    await loadVault();
    status.textContent = '';
    document.getElementById('login-view')?.classList.add('hidden');
    document.getElementById('vault-view')?.classList.remove('hidden');
    runAfterUnlockTasks();
    maybePromptNotificationPermissionOnFirstLaunch();
  } catch (e) {
    if (silentOnFail) {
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
  window.addEventListener('DOMContentLoaded', () => {
    triggerBiometricUnlock({ silentOnFail: true });
  });
}

function lockNow() {
  lockVaultMemory();
  vaultData = { folders: [], files: [], people: [], views: [] };
  activeFolderId = 'all';
  activePersonId = 'all';
  activeTypeId = 'all';
  activeExpiry = null;
  selectionMode = false;
  selectedIds.clear();
  document.body.classList.remove('selection-mode');
  document.getElementById('bulk-bar')?.classList.add('hidden');
  searchQuery = '';
  const searchInput = document.getElementById('search-input');
  if (searchInput) searchInput.value = '';
  const fileList = document.getElementById('file-list');
  if (fileList) fileList.innerHTML = '';
  closeOpenModal();
  closeViewNoteModal();
  closeEditNoteModal();
  dismissQuickFillNotification();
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
      vaultData.views.forEach((v) => { if (v.person === id) v.person = 'all'; });
    } else {
      vaultData.folders = vaultData.folders.filter((f) => f.id !== id);
      vaultData.files.forEach((f) => { if (f.folderId === id) f.folderId = null; });
      if (activeFolderId === id) activeFolderId = 'all';
      vaultData.views.forEach((v) => { if (v.folderId === id) v.folderId = 'all'; });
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
  row.className = 'file-row' + (selectionMode ? ' selectable' : '') + (selectedIds.has(f.id) ? ' selected' : '');

  const main = document.createElement('div');
  main.className = 'file-main';
  main.onclick = () => {
    if (selectionMode) {
      toggleSelected(f.id);
      return;
    }
    if (isNote) openViewNoteModal(f); else openDocumentModal(f);
  };

  if (selectionMode) {
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.className = 'row-check';
    check.checked = selectedIds.has(f.id);
    check.setAttribute('aria-label', `Sélectionner ${f.name}`);
    check.onclick = (e) => e.stopPropagation();
    check.onchange = () => toggleSelected(f.id);
    row.dataset.itemId = f.id;
    row.appendChild(check);
  }

  const personName = personLabel(f.personId);
  const personChipHtml = personName ? `<span class="person-chip">👤 ${escapeHtml(personName)}</span>` : '';
  const tagsHtml = (f.tags || []).map(t => `<span class="tag-chip">#${t}</span>`).join('');
  const attachCount = isNote && Array.isArray(f.attachments) ? f.attachments.length : 0;
  const attachMeta = attachCount > 0 ? ` • 📎 ${attachCount}` : '';
  const subMeta = isNote
    ? `• Note chiffrée${attachMeta}`
    : `• ${formatFileSize(f.size)}`;

  const ocrBadgeHtml = (!isNote && f.ocrText)
    ? `<span class="ocr-badge" title="Texte indexé pour la recherche OCR">🔎 OCR</span>`
    : '';
  const expiryBadgeHtml = isNote ? '' : createExpiryBadgeHtml(f);

  const snippetText = (terms.length > 0 && f.ocrText)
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
        ${expiryBadgeHtml}
        ${personChipHtml}
        ${folder ? `<span class="tag-folder">📁 ${folder.name}</span>` : ''}
        ${tagsHtml}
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
  if (activeExpiry) {
    if (!f.expiresAt || !matchesExpiryFilter(daysUntil(f.expiresAt), activeExpiry)) return false;
  }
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
  if (activeExpiry) {
    addChip(activeExpiry === 'expired' ? '⛔ Expirés' : '⏰ Expire dans 90 jours', () => { activeExpiry = null; renderFiles(); });
  }
}

function renderFiles() {
  const list = document.getElementById('file-list');
  if (!list) return;
  list.innerHTML = '';
  renderPeopleBar();
  renderActiveFilters();

  const terms = normalizeStr(searchQuery).replace(/#/g, '').split(/\s+/).filter(Boolean);

  const filtered = vaultData.files.filter((f) => {
    if (!matchesActiveFilters(f)) return false;

    if (terms.length > 0) {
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
    return true;
  });

  lastFilteredIds = filtered.map((f) => f.id);
  const countEl = document.getElementById('file-count');
  if (countEl) countEl.textContent = filtered.length;
  updateBulkBar();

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

// --- SÉLECTION MULTIPLE & ATTRIBUTION EN LOT ---
function toggleSelected(id) {
  if (selectedIds.has(id)) selectedIds.delete(id); else selectedIds.add(id);
  const row = document.querySelector(`.file-row[data-item-id="${CSS.escape(id)}"]`);
  if (row) {
    row.classList.toggle('selected', selectedIds.has(id));
    const check = row.querySelector('.row-check');
    if (check) check.checked = selectedIds.has(id);
  }
  updateBulkBar();
}

function fillBulkSelects() {
  const personSel = document.getElementById('bulk-person');
  const folderSel = document.getElementById('bulk-folder');
  if (personSel) {
    personSel.innerHTML = '<option value="">Personne : inchangée</option>';
    vaultData.people.forEach((p) => personSel.add(new Option('👤 ' + p.name, p.id)));
    personSel.add(new Option('Non attribuée', '__none__'));
  }
  if (folderSel) {
    folderSel.innerHTML = '<option value="">Dossier : inchangé</option>';
    vaultData.folders.forEach((f) => folderSel.add(new Option('📁 ' + f.name, f.id)));
    folderSel.add(new Option('Aucun dossier', '__none__'));
  }
}

function updateBulkBar() {
  const bar = document.getElementById('bulk-bar');
  const btn = document.getElementById('btn-select-mode');
  if (btn) btn.textContent = selectionMode ? '✕ Quitter la sélection' : '☑ Sélectionner';
  if (!bar) return;
  bar.classList.toggle('hidden', !selectionMode);
  const count = document.getElementById('bulk-count');
  if (count) count.textContent = `${selectedIds.size} sélectionné${selectedIds.size > 1 ? 's' : ''}`;
  const hasSelection = selectedIds.size > 0;
  ['btn-bulk-apply', 'btn-bulk-auto'].forEach((id) => { const b = document.getElementById(id); if (b) b.disabled = !hasSelection; });
}

function setSelectionMode(on) {
  selectionMode = on;
  if (!on) selectedIds.clear();
  document.body.classList.toggle('selection-mode', on);
  if (on) fillBulkSelects();
  renderFiles();
}

document.getElementById('btn-select-mode')?.addEventListener('click', () => setSelectionMode(!selectionMode));
document.getElementById('btn-bulk-cancel')?.addEventListener('click', () => setSelectionMode(false));
document.getElementById('btn-bulk-all')?.addEventListener('click', () => {
  const allSelected = lastFilteredIds.length > 0 && lastFilteredIds.every((id) => selectedIds.has(id));
  lastFilteredIds.forEach((id) => { if (allSelected) selectedIds.delete(id); else selectedIds.add(id); });
  renderFiles();
});

document.getElementById('btn-bulk-apply')?.addEventListener('click', async () => {
  const personVal = document.getElementById('bulk-person')?.value || '';
  const folderVal = document.getElementById('bulk-folder')?.value || '';
  if (!personVal && !folderVal) {
    document.getElementById('vault-status').textContent = 'Choisissez une personne et/ou un dossier à appliquer.';
    return;
  }
  const targets = vaultData.files.filter((f) => selectedIds.has(f.id));
  targets.forEach((f) => {
    if (personVal) { if (personVal === '__none__') delete f.personId; else f.personId = personVal; }
    if (folderVal) f.folderId = folderVal === '__none__' ? null : folderVal;
  });
  await saveBulkChanges(`${targets.length} élément${targets.length > 1 ? 's' : ''} mis à jour.`);
});

document.getElementById('btn-bulk-auto')?.addEventListener('click', async () => {
  const targets = vaultData.files.filter((f) => selectedIds.has(f.id));
  let personDone = 0;
  let folderDone = 0;
  targets.forEach((f) => {
    const personId = suggestPersonId(f, vaultData.people);
    if (personId && f.personId !== personId) { f.personId = personId; personDone++; }
    const folderId = suggestFolderId(getItemTypeId(f), vaultData.folders);
    if (folderId && f.folderId !== folderId) { f.folderId = folderId; folderDone++; }
  });
  await saveBulkChanges(`✨ ${personDone} personne${personDone > 1 ? 's' : ''} et ${folderDone} dossier${folderDone > 1 ? 's' : ''} attribués automatiquement (sur ${targets.length}).`);
});

async function saveBulkChanges(message) {
  const status = document.getElementById('vault-status');
  try {
    status.textContent = 'Enregistrement…';
    await saveVault();
    status.textContent = message;
    renderFiles();
  } catch (err) {
    status.textContent = 'Erreur : ' + err.message;
  }
}

// --- VUES (filtres enregistrés + vues prédéfinies) ---
function currentViewState() {
  return { person: activePersonId, folderId: activeFolderId, type: activeTypeId, expiry: activeExpiry, search: searchQuery };
}

function applyView(view) {
  activePersonId = (view.person === 'unassigned' || getPerson(view.person)) ? view.person : 'all';
  activeFolderId = vaultData.folders.some((f) => f.id === view.folderId) ? view.folderId : 'all';
  activeTypeId = view.type && TYPE_BY_ID[view.type] ? view.type : 'all';
  activeExpiry = view.expiry || null;
  searchQuery = view.search || '';
  const searchInput = document.getElementById('search-input');
  if (searchInput) searchInput.value = searchQuery;
  renderFolders();
  renderFiles();
}

function initViewsMenu() {
  const wrapper = document.getElementById('views-wrapper');
  const btn = document.getElementById('btn-open-views');
  const menu = document.getElementById('views-menu');
  if (!wrapper || !btn || !menu) return;

  const close = () => menu.classList.add('hidden');
  const item = (label, onClick) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'add-menu-item';
    b.textContent = label;
    b.onclick = () => { close(); onClick(); };
    return b;
  };

  const build = () => {
    menu.replaceChildren();
    BUILTIN_VIEWS.forEach((v) => menu.appendChild(item(v.name, () => applyView({ ...currentViewDefaults(), ...v }))));
    if (vaultData.views.length > 0) {
      const div = document.createElement('div');
      div.className = 'add-menu-divider';
      menu.appendChild(div);
      vaultData.views.forEach((v) => {
        const row = document.createElement('div');
        row.className = 'view-row';
        row.appendChild(item('⭐ ' + v.name, () => applyView(v)));
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'view-del';
        del.textContent = '✕';
        del.title = 'Supprimer cette vue';
        del.onclick = async (e) => {
          e.stopPropagation();
          vaultData.views = vaultData.views.filter((x) => x.id !== v.id);
          try { await saveVault(); } catch (_) {}
          build();
        };
        row.appendChild(del);
        menu.appendChild(row);
      });
    }
    const div2 = document.createElement('div');
    div2.className = 'add-menu-divider';
    menu.appendChild(div2);
    menu.appendChild(item('＋ Enregistrer la vue actuelle…', saveCurrentView));
    menu.appendChild(item('↺ Réinitialiser les filtres', () => applyView({})));
  };

  btn.onclick = (e) => {
    e.stopPropagation();
    if (menu.classList.contains('hidden')) { build(); menu.classList.remove('hidden'); } else close();
  };
  document.addEventListener('click', (e) => { if (!wrapper.contains(e.target)) close(); });
}

const currentViewDefaults = () => ({ person: 'all', folderId: 'all', type: 'all', expiry: null, search: '' });

async function saveCurrentView() {
  const state = currentViewState();
  const hasFilter = state.person !== 'all' || state.folderId !== 'all' || state.type !== 'all' || state.expiry || state.search.trim();
  if (!hasFilter) {
    alert('Choisissez d’abord des filtres (personne, dossier, type, échéance ou recherche) à enregistrer.');
    return;
  }
  const name = prompt('Nom de cette vue :');
  if (!name || !name.trim()) return;
  try {
    vaultData.views.push({ id: crypto.randomUUID(), name: name.trim(), ...state });
    await saveVault();
    document.getElementById('vault-status').textContent = `Vue « ${name.trim()} » enregistrée.`;
  } catch (err) {
    document.getElementById('vault-status').textContent = 'Erreur : ' + err.message;
  }
}
initViewsMenu();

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
    const hasTags = Array.isArray(fileMeta.tags) && fileMeta.tags.length > 0;
    const tagsRowHtml = hasTags
      ? `<div class="details-label">Tags</div><div class="details-value">${fileMeta.tags.map(t => '#' + escapeHtml(t)).join(', ')}</div>`
      : '';

    const detailsGrid = document.getElementById('file-details-grid');
    if (detailsGrid) {
      detailsGrid.innerHTML = `
        <div class="details-label">Personne</div>
        <div class="details-value">${personLabel(fileMeta.personId) ? '👤 ' + escapeHtml(personLabel(fileMeta.personId)) : 'Non attribuée'}</div>
        <div class="details-label">Type</div>
        <div class="details-value">${escapeHtml((TYPE_BY_ID[getItemTypeId(fileMeta)] || {}).icon || '')} ${escapeHtml((TYPE_BY_ID[getItemTypeId(fileMeta)] || {}).label || '')}</div>
        <div class="details-label">Dossier</div>
        <div class="details-value">📁 ${escapeHtml(folderName)}</div>
        ${tagsRowHtml}
        <div class="details-label">Taille</div>
        <div class="details-value">${formatFileSize(fileMeta.size)}</div>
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
    document.getElementById('open-modal')?.classList.remove('hidden');
  } catch (e) {
    status.textContent = 'Erreur : ' + e.message;
  } finally {
    hideLoadingOverlay();
  }
}

function closeFileViewer() {
  if (viewerCleanup) { viewerCleanup(); viewerCleanup = null; }
  document.getElementById('file-viewer-modal')?.classList.add('hidden');
  document.getElementById('file-viewer-content')?.replaceChildren();
  document.getElementById('file-viewer-toolbar')?.replaceChildren();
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
    if (parts.length === 0 && !suggestedName && !suggestions.folderToCreate) { suggestBox.classList.add('hidden'); return; }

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
  if (!confirm(`Supprimer définitivement "${fileMeta.name}" ?`)) return;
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
    await saveVault();
    renderFiles();
    status.textContent = 'Élément supprimé.';
  } catch (e) {
    status.textContent = 'Suppression annulée : ' + e.message;
  }
}

// --- NOTES SÉCURISÉES & COFFRE À SECRETS ---
let clipboardClearTimeout = null;

async function copyToClipboard(text, btnEl, feedback = '✅', isSensitive = true) {
  try {
    await navigator.clipboard.writeText(text || '');
    if (btnEl) {
      const prevHtml = btnEl.innerHTML;
      btnEl.textContent = feedback;
      setTimeout(() => { btnEl.innerHTML = prevHtml; }, 1400);
    }
    if (isSensitive) {
      if (clipboardClearTimeout) clearTimeout(clipboardClearTimeout);
      clipboardClearTimeout = setTimeout(async () => {
        try {
          if (document.hasFocus()) await navigator.clipboard.writeText('');
        } catch (_) {}
      }, 30000);
    }
  } catch (_) {}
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

const NOTIF_PROMPTED_STORAGE_KEY = 'vault_notif_prompted_v1';
let pendingNotificationNote = null;

function closeNotifPermModal() {
  document.getElementById('notif-perm-modal')?.classList.add('hidden');
  pendingNotificationNote = null;
}

function openNotifPermModal(noteToSendAfter = null) {
  const modal = document.getElementById('notif-perm-modal');
  const deniedHelp = document.getElementById('notif-perm-denied-help');
  const grantBtn = document.getElementById('btn-grant-notif-perm');
  const skipBtn = document.getElementById('btn-skip-notif-perm');
  if (!modal) return;

  pendingNotificationNote = noteToSendAfter;
  const isDenied = ('Notification' in window) && Notification.permission === 'denied';
  if (isDenied) {
    deniedHelp?.classList.remove('hidden');
    grantBtn?.classList.add('hidden');
    if (skipBtn) skipBtn.textContent = 'Fermer';
  } else {
    deniedHelp?.classList.add('hidden');
    grantBtn?.classList.remove('hidden');
    if (skipBtn) skipBtn.textContent = 'Plus tard';
  }

  modal.classList.remove('hidden');
}

function maybePromptNotificationPermissionOnFirstLaunch() {
  if (window.VaultNativeShell && typeof window.VaultNativeShell.showMaskedCopyNotification === 'function') return;
  if (!('Notification' in window)) return;
  if (Notification.permission === 'default' && !localStorage.getItem(NOTIF_PROMPTED_STORAGE_KEY)) {
    openNotifPermModal(null);
  }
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
  localStorage.setItem(NOTIF_PROMPTED_STORAGE_KEY, '1');
  closeNotifPermModal();
});
document.getElementById('btn-skip-notif-perm')?.addEventListener('click', () => {
  localStorage.setItem(NOTIF_PROMPTED_STORAGE_KEY, '1');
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

  // Appeler Notification.requestPermission() immédiatement dans le geste utilisateur
  const permPromise = requestNotificationPermissionCompat();
  try { localStorage.setItem(NOTIF_PROMPTED_STORAGE_KEY, '1'); } catch (_) {}

  if (grantBtn) {
    grantBtn.disabled = true;
    grantBtn.textContent = 'Demande en cours...';
  }

  try {
    const perm = await permPromise;
    if (perm === 'granted') {
      closeNotifPermModal();
      if (noteToSend) {
        await sendNoteToQuickNotification(noteToSend);
      } else {
        const status = document.getElementById('vault-status');
        if (status) status.textContent = '🔔 Notifications autorisées sur cet appareil.';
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
    if (!auto) alert('Les notifications ne sont pas supportées par ce navigateur.');
    return;
  }

  if (Notification.permission !== 'granted') {
    // Envoi automatique à la copie : on n'interrompt pas l'utilisateur avec la fenêtre d'autorisation
    if (!auto) openNotifPermModal(noteItem);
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
          vibrate: [],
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
    if (!auto) alert('Impossible d’envoyer la notification : ' + err.message);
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
            if (currentPreviewUrl) URL.revokeObjectURL(currentPreviewUrl);
            currentPreviewUrl = URL.createObjectURL(blob);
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
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = att.name;
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 4000);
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
  const hasNoteTags = Array.isArray(noteItem.tags) && noteItem.tags.length > 0;
  const noteTagsRowHtml = hasNoteTags
    ? `<div class="details-label">Tags</div><div class="details-value">${noteItem.tags.map(t => '#' + escapeHtml(t)).join(', ')}</div>`
    : '';

  const detailsEl = document.getElementById('view-note-details');
  if (detailsEl) {
    detailsEl.innerHTML = `
      <div class="details-label">Personne</div>
      <div class="details-value">${personLabel(noteItem.personId) ? '👤 ' + escapeHtml(personLabel(noteItem.personId)) : 'Non attribuée'}</div>
      <div class="details-label">Dossier</div>
      <div class="details-value">📁 ${escapeHtml(folderName)}</div>
      ${noteTagsRowHtml}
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

  document.getElementById('view-note-modal')?.classList.remove('hidden');
}

function closeViewNoteModal() {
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
  { id: 'notif-perm-modal', close: () => { localStorage.setItem(NOTIF_PROMPTED_STORAGE_KEY, '1'); closeNotifPermModal(); } }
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

      if (isOcrEligible(newEntry)) {
        status.textContent = `Extraction texte / OCR de ${file.name}...`;
        const mime = inferMimeType(newEntry);
        newEntry.ocrText = await extractSearchableText(await file.arrayBuffer(), mime, file.name, (msg) => {
          status.textContent = msg;
        });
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
    const entries = results.map((r) => vaultData.files.find((f) => f.id === r.fileId)).filter(Boolean);
    if (entries.length > 0) openEditFileModal(entries, true);
  }
});

async function addFilesToVault(files) {
  await loadVault();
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