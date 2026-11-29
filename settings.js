// Réglages par appareil (localStorage). Schéma versionné ; champ absent ou invalide = valeur par défaut sûre.
import { normalizeAutoLockMs, DEFAULT_AUTO_LOCK_MS } from './auto-lock.js';

export const SETTINGS_KEY = 'vault_settings_v1';
export const SETTINGS_VERSION = 1;

const bool = (def) => ({ default: def, normalize: (v) => (v === true || v === false ? v : def) });
const oneOf = (values, def) => ({
  default: def,
  normalize: (v) => {
    if (v === null || v === undefined || v === '') return def;
    const n = Number(v);
    return values.includes(n) ? n : def;
  }
});

export const CLIPBOARD_CLEAR_CHOICES = [
  { ms: 15_000, label: '15 secondes' },
  { ms: 30_000, label: '30 secondes' },
  { ms: 60_000, label: '1 minute' },
  { ms: 120_000, label: '2 minutes' }
];
export const REMASK_CHOICES = [
  { ms: 10_000, label: '10 secondes' },
  { ms: 30_000, label: '30 secondes' },
  { ms: 60_000, label: '1 minute' }
];
export const OTP_HISTORY_CHOICES = [
  { minutes: 0, label: 'Pas d’historique' },
  { minutes: 5, label: '5 minutes' },
  { minutes: 10, label: '10 minutes' },
  { minutes: 30, label: '30 minutes' }
];

export const DEVICE_SCHEMA = {
  autoLockMs: { default: DEFAULT_AUTO_LOCK_MS, normalize: normalizeAutoLockMs },
  blurOnFocusLoss: bool(false),
  closeOtpAfterCopy: bool(false),
  clipboardClearMs: oneOf(CLIPBOARD_CLEAR_CHOICES.map((c) => c.ms), 30_000),
  remaskMs: oneOf(REMASK_CHOICES.map((c) => c.ms), 30_000),
  otpHistoryMinutes: oneOf(OTP_HISTORY_CHOICES.map((c) => c.minutes), 10),
  ocrWifiOnly: bool(false)
};

export function normalizeDeviceSettings(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const out = { version: SETTINGS_VERSION };
  for (const [key, spec] of Object.entries(DEVICE_SCHEMA)) out[key] = spec.normalize(source[key]);
  return out;
}

function readRaw(storage) {
  try { return JSON.parse(storage.getItem(SETTINGS_KEY)) || {}; } catch (_) { return {}; }
}

export function loadDeviceSettings(storage) {
  return normalizeDeviceSettings(readRaw(storage));
}

// Fusionne un patch, conserve les champs inconnus (versions futures) et renvoie les réglages normalisés
export function saveDeviceSettings(storage, patch) {
  const existing = readRaw(storage);
  const normalized = normalizeDeviceSettings({ ...existing, ...patch });
  try { storage.setItem(SETTINGS_KEY, JSON.stringify({ ...existing, ...normalized })); } catch (_) {}
  return normalized;
}
