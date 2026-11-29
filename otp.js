// Logique pure des codes 2FA : validité, compte à rebours, historique en mémoire.

export const WARN_BELOW_MS = 30_000;
export const MAX_HISTORY_ENTRIES = 10;
export const DEDUPE_WINDOW_MS = 60_000;
// Au-delà, la durée détectée est ignorée (ce n'est plus un code éphémère)
export const MAX_VALIDITY_SECONDS = 3600;

// receivedAt est fixé côté serveur ; expiresAt = receivedAt + validitySeconds × 1000
export function computeExpiresAt(otp, now = Date.now()) {
  const validity = Number(otp?.validitySeconds);
  if (!Number.isFinite(validity) || validity <= 0 || validity > MAX_VALIDITY_SECONDS) return null;
  const receivedAt = Number.isFinite(otp.receivedAt) ? Math.min(otp.receivedAt, now) : now;
  return receivedAt + validity * 1000;
}

export function remainingMs(expiresAt, now = Date.now()) {
  return Math.max(0, expiresAt - now);
}

export function formatMmSs(ms) {
  const total = Math.ceil(Math.max(0, ms) / 1000);
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

// 'valid' | 'warn' (moins de 30 s) | 'expired'
export function validityState(expiresAt, now = Date.now()) {
  const left = expiresAt - now;
  if (left <= 0) return 'expired';
  return left < WARN_BELOW_MS ? 'warn' : 'valid';
}

export function relativeAge(receivedAt, now = Date.now()) {
  const minutes = Math.floor(Math.max(0, now - receivedAt) / 60_000);
  if (minutes < 1) return 'Reçu à l’instant';
  if (minutes === 1) return 'Reçu il y a 1 min';
  if (minutes < 60) return `Reçu il y a ${minutes} min`;
  return `Reçu il y a ${Math.floor(minutes / 60)} h`;
}

// --- Historique (en mémoire uniquement) ---

export function pruneHistory(history, { now = Date.now(), retentionMinutes = 10, maxEntries = MAX_HISTORY_ENTRIES } = {}) {
  if (!retentionMinutes) return [];
  const limit = retentionMinutes * 60_000;
  return history
    .filter((entry) => now - entry.receivedAt <= limit)
    .sort((a, b) => b.receivedAt - a.receivedAt)
    .slice(0, maxEntries);
}

// Ajoute une entrée en tête ; même code + même expéditeur reçus à moins de 60 s : dédoublonné
export function addToHistory(history, entry, options = {}) {
  const now = options.now ?? Date.now();
  if (!options.retentionMinutes && options.retentionMinutes !== undefined) return [];
  const duplicate = history.some((e) =>
    e.code === entry.code && e.sender === entry.sender && Math.abs(e.receivedAt - entry.receivedAt) < DEDUPE_WINDOW_MS);
  if (duplicate) return pruneHistory(history, { ...options, now });
  return pruneHistory([entry, ...history], { ...options, now });
}

export function removeFromHistory(history, id) {
  return history.filter((entry) => entry.id !== id);
}

export function maskCode(code) {
  return '•'.repeat(String(code).length);
}
