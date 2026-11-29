import { describe, it, expect, beforeEach } from 'vitest';
import {
  createAutoLock, normalizeAutoLockMs, loadLockSettings, saveLockSettings,
  DEFAULT_AUTO_LOCK_MS, FOREGROUND_FALLBACK_MS, SETTINGS_KEY
} from '../../auto-lock.js';

function setup({ timeoutMs = 120_000, busy = false } = {}) {
  const env = { t: 1_000_000, timeoutMs, busy, locks: [], covers: [], warnings: [], clears: 0 };
  const lock = createAutoLock({
    now: () => env.t,
    getTimeoutMs: () => env.timeoutMs,
    isBusy: () => env.busy,
    onLock: (reason) => env.locks.push(reason),
    onCover: (on) => env.covers.push(on),
    onWarning: (s, first) => env.warnings.push([s, first]),
    onWarningClear: () => { env.clears++; }
  });
  const advance = (ms) => { env.t += ms; };
  const tickFor = (ms) => { for (let i = 0; i < ms / 1000; i++) { advance(1000); lock.tick(); } };
  lock.start();
  return { env, lock, advance, tickFor };
}

describe('inactivité', () => {
  it('verrouille après le délai sans activité', () => {
    const { env, tickFor } = setup({ timeoutMs: 30_000 });
    tickFor(29_000);
    expect(env.locks).toEqual([]);
    tickFor(1_000);
    expect(env.locks).toEqual(['idle']);
  });

  it("l'activité repousse le verrouillage", () => {
    const { env, lock, tickFor } = setup({ timeoutMs: 30_000 });
    tickFor(20_000);
    lock.activity();
    tickFor(29_000);
    expect(env.locks).toEqual([]);
    tickFor(1_000);
    expect(env.locks).toEqual(['idle']);
  });

  it('limite la prise en compte de l’activité à 1 par seconde', () => {
    const { env, lock, advance } = setup({ timeoutMs: 30_000 });
    advance(500);
    lock.activity(); // moins d'une seconde après le démarrage : ignorée
    advance(29_500);
    lock.tick();
    expect(env.locks).toEqual(['idle']);
  });

  it('avertit 10 s avant (annonce unique) puis se retire sur « Rester »', () => {
    const { env, lock, tickFor } = setup({ timeoutMs: 30_000 });
    tickFor(20_000);
    expect(env.warnings[0]).toEqual([10, true]);
    tickFor(3_000);
    expect(env.warnings.at(-1)).toEqual([7, false]);
    expect(env.warnings.filter(([, first]) => first)).toHaveLength(1);
    lock.keepAlive();
    expect(env.clears).toBe(1);
    tickFor(5_000);
    expect(env.locks).toEqual([]);
  });

  it('ne verrouille pas pendant une lecture média ou une modale 2FA (occupé)', () => {
    const { env, tickFor } = setup({ timeoutMs: 30_000, busy: true });
    tickFor(120_000);
    expect(env.locks).toEqual([]);
    env.busy = false;
    tickFor(29_000);
    expect(env.locks).toEqual([]);
    tickFor(1_000);
    expect(env.locks).toEqual(['idle']);
  });

  it('suspend pendant un prompt système', () => {
    const { env, lock, tickFor } = setup({ timeoutMs: 30_000 });
    lock.suspend(60_000);
    tickFor(60_000);
    expect(env.locks).toEqual([]);
  });

  it('le mode « arrière-plan » garde une limite en avant-plan (jamais de « Jamais »)', () => {
    const { env, tickFor } = setup({ timeoutMs: 0 });
    tickFor(FOREGROUND_FALLBACK_MS - 1000);
    expect(env.locks).toEqual([]);
    tickFor(1000);
    expect(env.locks).toEqual(['idle']);
  });
});

describe('arrière-plan', () => {
  it('couvre immédiatement et verrouille avant de réafficher si le délai est dépassé', () => {
    const { env, lock, advance } = setup({ timeoutMs: 60_000 });
    lock.hidden();
    expect(env.covers).toEqual([true]);
    advance(61_000); // timers suspendus : aucun tick
    lock.visible();
    expect(env.locks).toEqual(['idle']);
    expect(env.covers).toEqual([true, false]);
  });

  it('ne verrouille pas pour un retour rapide', () => {
    const { env, lock, advance } = setup({ timeoutMs: 60_000 });
    lock.hidden();
    advance(10_000);
    lock.visible();
    expect(env.locks).toEqual([]);
    expect(env.covers).toEqual([true, false]);
  });

  it('« dès l’arrière-plan » verrouille au passage en hidden', () => {
    const { env, lock } = setup({ timeoutMs: 0 });
    lock.hidden();
    expect(env.locks).toEqual(['background']);
  });

  it('respecte le drapeau de suspension pour le sélecteur de fichiers', () => {
    const { env, lock, advance } = setup({ timeoutMs: 0 });
    lock.suspend(120_000);
    lock.hidden();
    advance(90_000);
    lock.visible();
    expect(env.locks).toEqual([]);
  });

  it('ne verrouille pas en arrière-plan si un média joue', () => {
    const { env, lock } = setup({ timeoutMs: 0, busy: true });
    lock.hidden();
    expect(env.locks).toEqual([]);
  });

  it("verrouille si l'horloge a reculé", () => {
    const { env, lock, advance } = setup({ timeoutMs: 120_000 });
    lock.hidden();
    advance(-3_600_000);
    lock.visible();
    expect(env.locks).toEqual(['clock']);

    const other = setup();
    other.advance(-3_600_000);
    other.lock.tick();
    expect(other.env.locks).toEqual(['clock']);
  });

  it('inactif après verrouillage : plus aucun effet et recouvrement retiré', () => {
    const { env, lock, tickFor } = setup({ timeoutMs: 30_000 });
    tickFor(30_000);
    expect(env.locks).toHaveLength(1);
    tickFor(120_000);
    lock.hidden();
    lock.visible();
    expect(env.locks).toHaveLength(1);
    expect(env.covers).toEqual([false]);
  });
});

describe('réglages', () => {
  let storage;
  beforeEach(() => {
    const data = new Map();
    storage = { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) };
  });

  it('valeurs par défaut sûres si absent ou invalide', () => {
    expect(loadLockSettings(storage)).toEqual({ version: 1, autoLockMs: DEFAULT_AUTO_LOCK_MS, blurOnFocusLoss: false });
    storage.setItem(SETTINGS_KEY, '{oops');
    expect(loadLockSettings(storage).autoLockMs).toBe(DEFAULT_AUTO_LOCK_MS);
    expect(normalizeAutoLockMs('Infinity')).toBe(DEFAULT_AUTO_LOCK_MS);
    expect(normalizeAutoLockMs(null)).toBe(DEFAULT_AUTO_LOCK_MS);
    expect(normalizeAutoLockMs(7_000)).toBe(DEFAULT_AUTO_LOCK_MS);
  });

  it('enregistre sans perdre les champs inconnus et accepte « arrière-plan » (0)', () => {
    storage.setItem(SETTINGS_KEY, JSON.stringify({ version: 1, futur: 'x' }));
    saveLockSettings(storage, { autoLockMs: '0', blurOnFocusLoss: true });
    expect(JSON.parse(storage.getItem(SETTINGS_KEY))).toEqual({ version: 1, futur: 'x', autoLockMs: 0, blurOnFocusLoss: true });
    expect(loadLockSettings(storage).autoLockMs).toBe(0);
  });
});
