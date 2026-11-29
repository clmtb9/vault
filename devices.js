// Appareils autorisés : empreinte, validation de l'entrée ALLOWED_USERS_JSON, registre dans l'index chiffré.

export const DEVICES_VERSION = 1;

// Empreinte courte (ex. A3F9-12BC) dérivée de l'identifiant d'identifiant (credential id) de l'appareil
export async function deviceFingerprint(id) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(id))));
  const hex = [...digest.slice(0, 4)].map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
  return `${hex.slice(0, 4)}-${hex.slice(4)}`;
}

const B64_RE = /^[A-Za-z0-9+/_-]+={0,2}$/;

function base64Bytes(value) {
  const b64 = value.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
  const padded = b64.padEnd(Math.ceil(b64.length / 4) * 4, '=');
  const bin = atob(padded);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

// Valide la forme d'une entrée {id, publicKey, counter} attendue par handler.js (ALLOWED_USERS_JSON)
export function validateUserEntry(entry) {
  const errors = [];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return { ok: false, errors: ['Entrée absente ou invalide.'] };
  if (typeof entry.id !== 'string' || !/^[A-Za-z0-9_-]{8,200}$/.test(entry.id)) errors.push('« id » doit être un identifiant base64url (8 à 200 caractères).');
  if (typeof entry.publicKey !== 'string' || !B64_RE.test(entry.publicKey)) {
    errors.push('« publicKey » doit être encodée en base64.');
  } else {
    try {
      const bytes = base64Bytes(entry.publicKey);
      // Clé COSE EC2 P-256 : map(5) + kty 2 + alg -7 + crv 1 + x(32) + y(32) = 77 octets
      if (bytes.length !== 77 || bytes[0] !== 0xa5 || bytes[1] !== 0x01 || bytes[2] !== 0x02) errors.push('« publicKey » n’est pas une clé COSE P-256 valide.');
    } catch (_) {
      errors.push('« publicKey » n’est pas décodable.');
    }
  }
  if (!Number.isInteger(entry.counter) || entry.counter < 0) errors.push('« counter » doit être un entier positif ou nul.');
  const extra = Object.keys(entry).filter((k) => !['id', 'publicKey', 'counter'].includes(k));
  if (extra.length) errors.push(`Champs inattendus : ${extra.join(', ')}.`);
  return { ok: errors.length === 0, errors };
}

export const formatUserEntry = (entry) => JSON.stringify({ id: entry.id, publicKey: entry.publicKey, counter: entry.counter });

// --- Registre (vaultData.devices) ---

export function normalizeDevices(raw) {
  return (Array.isArray(raw) ? raw : [])
    .filter((d) => d && typeof d.id === 'string')
    .map((d) => ({
      id: d.id,
      name: typeof d.name === 'string' && d.name ? d.name : 'Appareil sans nom',
      kind: d.kind === 'mobile' ? 'mobile' : 'pc',
      fingerprint: typeof d.fingerprint === 'string' ? d.fingerprint : '',
      addedAt: Number.isFinite(d.addedAt) ? d.addedAt : 0,
      lastAccess: Number.isFinite(d.lastAccess) ? d.lastAccess : 0
    }));
}

// Met à jour le dernier accès de l'appareil courant, ou l'ajoute s'il est inconnu du registre
export function touchDevice(devices, current, fingerprint, now = Date.now()) {
  const list = normalizeDevices(devices);
  const existing = list.find((d) => d.id === current.id);
  if (existing) {
    return list.map((d) => (d.id === current.id
      ? { ...d, lastAccess: now, fingerprint: d.fingerprint || fingerprint, name: d.name === 'Appareil sans nom' && current.name ? current.name : d.name }
      : d));
  }
  const name = current.name || (current.kind === 'mobile' ? 'Appareil mobile' : 'Ordinateur');
  return [...list, { id: current.id, name, kind: current.kind, fingerprint, addedAt: now, lastAccess: now }];
}

export const removeDevice = (devices, id) => normalizeDevices(devices).filter((d) => d.id !== id);

export const renameDevice = (devices, id, name) =>
  normalizeDevices(devices).map((d) => (d.id === id ? { ...d, name: String(name).trim().slice(0, 60) || d.name } : d));

// Étapes de révocation (le serveur ne peut pas modifier sa propre configuration)
export function revocationSteps(device) {
  const steps = [];
  if (device.kind === 'mobile') steps.push('La clé maître enveloppée de cet appareil (keys/<id>.enc) est supprimée du stockage.');
  steps.push(`Ouvrez la configuration de la fonction Scaleway, retirez de ALLOWED_USERS_JSON l’entrée dont l’empreinte est ${device.fingerprint || '(inconnue)'} (id « ${device.id} »), puis redéployez.`);
  return steps;
}
