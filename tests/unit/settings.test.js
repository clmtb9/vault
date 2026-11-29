import { describe, it, expect, beforeEach } from 'vitest';
import { loadDeviceSettings, saveDeviceSettings, normalizeDeviceSettings, SETTINGS_KEY } from '../../settings.js';
import { normalizeAutoLockMs, DEFAULT_AUTO_LOCK_MS } from '../../auto-lock.js';

describe('réglages par appareil', () => {
  let storage;
  beforeEach(() => {
    const data = new Map();
    storage = { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) };
  });

  it('valeurs par défaut sûres si absent ou invalide', () => {
    expect(loadDeviceSettings(storage)).toEqual({
      version: 1, autoLockMs: DEFAULT_AUTO_LOCK_MS, blurOnFocusLoss: false, closeOtpAfterCopy: false,
      clipboardClearMs: 30_000, remaskMs: 30_000, otpHistoryMinutes: 10, ocrWifiOnly: false
    });
    storage.setItem(SETTINGS_KEY, '{oops');
    expect(loadDeviceSettings(storage).autoLockMs).toBe(DEFAULT_AUTO_LOCK_MS);
    expect(normalizeAutoLockMs('Infinity')).toBe(DEFAULT_AUTO_LOCK_MS);
    expect(normalizeAutoLockMs(null)).toBe(DEFAULT_AUTO_LOCK_MS);
    expect(normalizeAutoLockMs(7_000)).toBe(DEFAULT_AUTO_LOCK_MS);
    expect(normalizeDeviceSettings({ clipboardClearMs: 5, ocrWifiOnly: 'oui' })).toMatchObject({ clipboardClearMs: 30_000, ocrWifiOnly: false });
  });

  it('enregistre sans perdre les champs inconnus et accepte « arrière-plan » (0)', () => {
    storage.setItem(SETTINGS_KEY, JSON.stringify({ version: 1, futur: 'x' }));
    saveDeviceSettings(storage, { autoLockMs: '0', blurOnFocusLoss: true });
    expect(JSON.parse(storage.getItem(SETTINGS_KEY))).toMatchObject({ version: 1, futur: 'x', autoLockMs: 0, blurOnFocusLoss: true });
    expect(loadDeviceSettings(storage).autoLockMs).toBe(0);
    expect(loadDeviceSettings(storage).otpHistoryMinutes).toBe(10);
  });
});
