// Verrouillage automatique : logique pure (horloge et effets injectés) pour être testable sans navigateur.

export const SETTINGS_KEY = 'vault_settings_v1';
export const SETTINGS_VERSION = 1;
export const DEFAULT_AUTO_LOCK_MS = 120_000;
export const FOREGROUND_FALLBACK_MS = 900_000;
export const WARNING_MS = 10_000;
export const ACTIVITY_THROTTLE_MS = 1000;
export const CLOCK_BACKWARD_TOLERANCE_MS = 2000;

// 0 = « dès l'arrière-plan ». Pas d'option « Jamais ».
export const AUTO_LOCK_CHOICES = [
  { ms: 30_000, label: '30 secondes' },
  { ms: 60_000, label: '1 minute' },
  { ms: 120_000, label: '2 minutes' },
  { ms: 300_000, label: '5 minutes' },
  { ms: 900_000, label: '15 minutes' },
  { ms: 0, label: 'Dès l’arrière-plan' }
];

export function normalizeAutoLockMs(value) {
  if (value === null || value === undefined || value === '') return DEFAULT_AUTO_LOCK_MS;
  const n = Number(value);
  return AUTO_LOCK_CHOICES.some((c) => c.ms === n) ? n : DEFAULT_AUTO_LOCK_MS;
}

// Réglages par appareil. Champ absent ou invalide = valeur par défaut sûre.
export function loadLockSettings(storage) {
  let raw = {};
  try { raw = JSON.parse(storage.getItem(SETTINGS_KEY)) || {}; } catch (_) { raw = {}; }
  return {
    version: SETTINGS_VERSION,
    autoLockMs: normalizeAutoLockMs(raw.autoLockMs),
    blurOnFocusLoss: raw.blurOnFocusLoss === true
  };
}

export function saveLockSettings(storage, settings) {
  let existing = {};
  try { existing = JSON.parse(storage.getItem(SETTINGS_KEY)) || {}; } catch (_) { existing = {}; }
  const next = {
    ...existing,
    version: SETTINGS_VERSION,
    autoLockMs: normalizeAutoLockMs(settings.autoLockMs),
    blurOnFocusLoss: settings.blurOnFocusLoss === true
  };
  try { storage.setItem(SETTINGS_KEY, JSON.stringify(next)); } catch (_) {}
  return next;
}

export function createAutoLock({
  now = Date.now,
  getTimeoutMs,
  isBusy = () => false,
  onLock,
  onCover = () => {},
  onWarning = () => {},
  onWarningClear = () => {}
}) {
  let active = false;
  let lastActivity = 0;
  let lastActivityStamp = 0;
  let lastTick = 0;
  let hiddenAt = null;
  let suspendUntil = 0;
  let warning = false;

  const idleLimit = () => (getTimeoutMs() === 0 ? FOREGROUND_FALLBACK_MS : getTimeoutMs());

  function clearWarning() {
    if (!warning) return;
    warning = false;
    onWarningClear();
  }

  function lock(reason) {
    if (!active) return;
    active = false;
    hiddenAt = null;
    clearWarning();
    onLock(reason);
  }

  function start() {
    const t = now();
    active = true;
    lastActivity = lastActivityStamp = lastTick = t;
    hiddenAt = null;
    suspendUntil = 0;
    clearWarning();
  }

  function stop() {
    active = false;
    hiddenAt = null;
    clearWarning();
  }

  // Événements passifs, pris en compte au plus une fois par seconde
  function activity() {
    if (!active) return;
    const t = now();
    const delta = t - lastActivityStamp;
    if (delta >= 0 && delta < ACTIVITY_THROTTLE_MS) return;
    lastActivityStamp = lastActivity = t;
  }

  function keepAlive() {
    if (!active) return;
    lastActivityStamp = lastActivity = now();
    clearWarning();
  }

  // Prompts système (sélecteur de fichiers, partage…) : la page passe en arrière-plan sans être abandonnée
  function suspend(ms) {
    suspendUntil = Math.max(suspendUntil, now() + ms);
  }

  function tick() {
    if (!active) return;
    const t = now();
    if (t < lastTick - CLOCK_BACKWARD_TOLERANCE_MS) return lock('clock');
    lastTick = t;
    if (isBusy() || t < suspendUntil) {
      lastActivity = t;
      clearWarning();
      return;
    }
    const limit = idleLimit();
    const idle = t - lastActivity;
    if (idle >= limit) return lock('idle');
    if (limit - idle <= WARNING_MS) {
      const first = !warning;
      warning = true;
      onWarning(Math.ceil((limit - idle) / 1000), first);
    } else {
      clearWarning();
    }
  }

  // Le recouvrement est appliqué de façon synchrone, avant toute décision
  function hidden() {
    if (!active) return;
    const t = now();
    hiddenAt = t;
    onCover(true);
    if (t < suspendUntil || isBusy()) return;
    if (getTimeoutMs() === 0) lock('background');
  }

  // Verrouille AVANT de réafficher le contenu
  function visible() {
    if (!active) {
      onCover(false);
      return;
    }
    const t = now();
    const away = hiddenAt === null ? 0 : t - hiddenAt;
    hiddenAt = null;
    const wasSuspended = suspendUntil > 0 && t <= suspendUntil;
    suspendUntil = 0;

    if (away < -CLOCK_BACKWARD_TOLERANCE_MS || t < lastTick - CLOCK_BACKWARD_TOLERANCE_MS) {
      lock('clock');
    } else if (wasSuspended || isBusy()) {
      lastActivity = t;
    } else {
      const timeout = getTimeoutMs();
      if ((timeout > 0 && away >= timeout) || t - lastActivity >= idleLimit()) lock('idle');
      else lastActivity = t;
    }
    lastTick = Math.max(lastTick, t);
    onCover(false);
  }

  return { start, stop, activity, keepAlive, suspend, tick, hidden, visible, isActive: () => active };
}
