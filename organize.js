// Organisation des documents : personnes, types automatiques, suggestions de dossier / personne / nom, vues prédéfinies.
// Module pur (sans DOM) : la logique est testable indépendamment de l'interface.

export const DEFAULT_PEOPLE = [
  { id: 'moi', name: 'Moi' },
  { id: 'elle', name: 'Elle' },
  { id: 'enfants', name: 'Enfants' },
  { id: 'foyer', name: 'Foyer' }
];
export const HOUSEHOLD_ID = 'foyer';

const GENERIC_NAMES = new Set(['moi', 'elle', 'lui', 'enfants', 'enfant', 'foyer', 'commun', 'nous', 'famille']);

export const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[’]/g, "'");
const normFileName = (s) => norm(s).replace(/[_\-.]+/g, ' ');

// Types de documents (ordre d'affichage). `folder` : nom du dossier proposé à la création, `hints` : mots reconnus dans un dossier existant.
export const DOC_TYPES = [
  { id: 'identite', icon: '🪪', label: 'Pièces d’identité', folder: 'Identité', hints: ['identit', 'papier'] },
  { id: 'banque', icon: '🏦', label: 'Banque & paiement', folder: 'Banque', hints: ['banque', 'bancaire', 'finance'] },
  { id: 'sante', icon: '🩺', label: 'Santé', folder: 'Santé', hints: ['sante', 'medic'] },
  { id: 'assurance', icon: '🛡️', label: 'Assurances', folder: 'Assurances', hints: ['assurance'] },
  { id: 'logement', icon: '🏠', label: 'Logement', folder: 'Logement', hints: ['logement', 'maison', 'habitat', 'appartement'] },
  { id: 'impots', icon: '🏛️', label: 'Impôts & administration', folder: 'Impôts', hints: ['impot', 'fiscal', 'administr'] },
  { id: 'vehicule', icon: '🚗', label: 'Véhicule', folder: 'Voiture', hints: ['voiture', 'vehicule', 'auto'] },
  { id: 'travail', icon: '💼', label: 'Travail & revenus', folder: 'Travail', hints: ['travail', 'emploi', 'pro', 'revenu'] },
  { id: 'facture', icon: '🧾', label: 'Factures', folder: null, hints: ['facture'] },
  { id: 'contrat', icon: '📝', label: 'Contrats', folder: null, hints: ['contrat'] },
  { id: 'voyage', icon: '✈️', label: 'Voyages', folder: 'Voyages', hints: ['voyage', 'vacance'] },
  { id: 'scolaire', icon: '🎓', label: 'Études & diplômes', folder: 'Études', hints: ['etude', 'ecole', 'scolaire', 'diplome'] },
  { id: 'identifiants', icon: '🔑', label: 'Identifiants', folder: null, hints: [] },
  { id: 'perso', icon: '👤', label: 'Données personnelles', folder: null, hints: [] },
  { id: 'reseau', icon: '📶', label: 'Wi-Fi & Réseaux', folder: null, hints: [] },
  { id: 'notes', icon: '🗒️', label: 'Notes sécurisées', folder: null, hints: [] },
  { id: 'fichiers', icon: '📎', label: 'Autres fichiers', folder: null, hints: [] }
];
export const DEFAULT_FOLDER_NAMES = DOC_TYPES.filter((t) => t.folder).map((t) => t.folder);

export const TYPE_BY_ID = Object.fromEntries(DOC_TYPES.map((t) => [t.id, t]));

// Fiches (modèles de NOTE_TEMPLATES) -> type
const NOTE_TEMPLATE_TYPES = {
  login: 'identifiants', api_key: 'identifiants',
  libre: 'notes', code_porte: 'notes', licence: 'notes',
  cb: 'banque', rib: 'banque',
  perso_contact: 'perso', perso_adresse: 'perso',
  mutuelle: 'sante', secu: 'sante',
  cni: 'identite', passeport: 'identite', permis: 'identite',
  impots: 'impots',
  wifi: 'reseau', box_internet: 'reseau'
};

// [motif sur texte normalisé (sans accents), poids]
const TYPE_PATTERNS = {
  identite: [[/carte (nationale )?d'?identite/, 5], [/passeport|passport/, 5], [/permis de conduire/, 5], [/titre de sejour/, 5], [/livret de famille/, 4], [/acte de naissance/, 4], [/\bcni\b/, 4], [/\bvisa\b/, 2]],
  banque: [[/releve d'?identite bancaire/, 5], [/\brib\b/, 4], [/\biban\b/, 4], [/releve (de compte|bancaire)/, 4], [/carte bancaire/, 3], [/\bbic\b/, 2], [/banque/, 1]],
  sante: [[/ordonnance/, 5], [/carte vitale|attestation de droits/, 5], [/assurance maladie|cpam|ameli/, 5], [/mutuelle/, 3], [/analyses? (medicale|de sang)|radiologie|compte rendu/, 4], [/medecin|pharmacie|certificat medical|remboursement/, 3]],
  assurance: [[/attestation d'?assurance|police d'?assurance|contrat d'?assurance/, 5], [/assurance/, 3], [/sinistre|cotisation/, 2], [/\b(macif|maif|axa|allianz|matmut|groupama|generali)\b/, 3]],
  logement: [[/quittance (de )?loyer|\bbail\b|etat des lieux/, 5], [/taxe fonciere|taxe d'?habitation|copropriete|syndic/, 4], [/loyer|compromis|acte de vente/, 3], [/\b(edf|engie)\b|electricite/, 3]],
  impots: [[/avis d'?(impot|imposition)/, 6], [/impots\.gouv|dgfip|declaration (de )?revenus?/, 5], [/numero fiscal|revenu fiscal/, 4], [/\bcaf\b|allocations?/, 3]],
  vehicule: [[/carte grise|certificat d'?immatriculation/, 6], [/controle technique|immatriculation|vignette/, 4], [/assurance auto|contravention|garage/, 3]],
  travail: [[/bulletin (de )?(paie|salaire)|fiche (de )?paie/, 6], [/contrat (de )?travail|attestation employeur|certificat (de )?travail/, 5], [/france travail|pole emploi|urssaf/, 4], [/\bcv\b|lettre de motivation|salaire/, 3]],
  facture: [[/facture|invoice/, 4], [/\brecu\b|ticket de caisse|bon de commande/, 2]],
  contrat: [[/contrat/, 3], [/conditions generales|abonnement|avenant|resiliation/, 3]],
  voyage: [[/billet|e-?ticket|boarding|reservation/, 4], [/itineraire|\bsncf\b|air france|booking|airbnb|hotel/, 3]],
  scolaire: [[/diplome|baccalaureat|releve de notes/, 5], [/certificat de scolarite|bulletin scolaire|attestation de reussite/, 5], [/universite|ecole|inscription/, 2]]
};

const MIN_TYPE_SCORE = 3;

export function detectDocType(entry) {
  if (!entry) return 'fichiers';
  if (entry.docType && TYPE_BY_ID[entry.docType]) return entry.docType;
  if (entry.kind === 'note') return NOTE_TEMPLATE_TYPES[entry.templateId] || 'notes';

  const name = normFileName(entry.name);
  const text = norm(entry.ocrText).slice(0, 5000);
  let best = null;
  for (const [typeId, patterns] of Object.entries(TYPE_PATTERNS)) {
    let score = 0;
    for (const [re, weight] of patterns) {
      if (re.test(name)) score += weight * 2;
      else if (text && re.test(text)) score += weight;
    }
    if (!best || score > best.score) best = { typeId, score };
  }
  return best && best.score >= MIN_TYPE_SCORE ? best.typeId : 'fichiers';
}

// --- Personnes ---
const personNameTokens = (person) => norm(person.name).split(/[^a-z0-9]+/).filter((t) => t.length >= 3 && !GENERIC_NAMES.has(t));

// Personne dont le prénom apparaît dans le nom du fichier ou son texte OCR (null si aucune ou ambiguïté)
export function suggestPersonId(entry, people) {
  const hay = ` ${norm(entry.name)} ${norm(entry.ocrText).slice(0, 5000)} `;
  const scored = (people || [])
    .map((p) => {
      const tokens = personNameTokens(p);
      const hits = tokens.reduce((n, t) => n + (new RegExp(`[^a-z0-9]${t}[^a-z0-9]`).test(hay) ? 1 : 0), 0);
      return { id: p.id, hits };
    })
    .filter((s) => s.hits > 0)
    .sort((a, b) => b.hits - a.hits);
  if (scored.length === 0) return null;
  if (scored.length > 1 && scored[0].hits === scored[1].hits) return null;
  return scored[0].id;
}

// --- Dossiers ---
export function suggestFolderId(typeId, folders) {
  const hints = TYPE_BY_ID[typeId]?.hints || [];
  if (hints.length === 0) return null;
  const match = (folders || []).find((f) => hints.some((h) => norm(f.name).includes(h)));
  return match ? match.id : null;
}

export function suggestFolderToCreate(typeId, folders) {
  const type = TYPE_BY_ID[typeId];
  if (!type?.folder) return null;
  return suggestFolderId(typeId, folders) ? null : type.folder;
}

// --- Nom normalisé ---
const SPECIFIC_LABELS = [
  [/carte (nationale )?d'?identite|\bcni\b/, 'CNI'], [/passeport|passport/, 'Passeport'], [/permis de conduire/, 'Permis de conduire'],
  [/titre de sejour/, 'Titre de séjour'], [/livret de famille/, 'Livret de famille'], [/acte de naissance/, 'Acte de naissance'],
  [/releve d'?identite bancaire|\brib\b/, 'RIB'], [/carte vitale|attestation de droits/, 'Attestation Sécu'],
  [/avis d'?(impot|imposition)/, 'Avis d’imposition'], [/bulletin (de )?(paie|salaire)|fiche (de )?paie/, 'Bulletin de paie'],
  [/quittance (de )?loyer/, 'Quittance de loyer'], [/attestation d'?assurance/, 'Attestation d’assurance'],
  [/carte grise|certificat d'?immatriculation/, 'Carte grise'], [/diplome/, 'Diplôme']
];

export function specificDocLabel(entry) {
  const name = normFileName(entry.name);
  const text = norm(entry.ocrText).slice(0, 3000);
  for (const [re, label] of SPECIFIC_LABELS) if (re.test(name)) return label;
  for (const [re, label] of SPECIFIC_LABELS) if (re.test(text)) return label;
  return null;
}

export function suggestFileName(entry, person) {
  const label = specificDocLabel(entry);
  if (!label) return null;
  const parts = [label];
  if (person && person.id !== HOUSEHOLD_ID) parts.push(person.name);
  if (entry.expiresAt) parts.push(`exp. ${entry.expiresAt.slice(0, 4)}`);
  const ext = (String(entry.name).match(/\.[A-Za-z0-9]{1,5}$/) || [''])[0];
  const suggested = parts.join(' – ') + ext;
  return suggested === entry.name ? null : suggested;
}

// --- Vues prédéfinies ---
export const BUILTIN_VIEWS = [
  { id: 'builtin-expiring', name: '⏰ Expire dans 90 jours', expiry: 'soon' },
  { id: 'builtin-expired', name: '⛔ Expirés', expiry: 'expired' },
  { id: 'builtin-identite', name: '🪪 Pièces d’identité', type: 'identite' },
  { id: 'builtin-unassigned', name: '👥 À attribuer', person: 'unassigned' }
];
export const EXPIRY_SOON_DAYS = 90;

// Filtre d'échéance partagé par les vues et les pastilles
export function matchesExpiryFilter(daysLeft, mode) {
  if (daysLeft === null || daysLeft === undefined) return false;
  if (mode === 'expired') return daysLeft < 0;
  if (mode === 'soon') return daysLeft >= 0 && daysLeft <= EXPIRY_SOON_DAYS;
  return true;
}
