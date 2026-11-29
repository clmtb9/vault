import { describe, it, expect } from 'vitest';
import {
  computeExpiresAt, formatMmSs, validityState, relativeAge, addToHistory, pruneHistory, removeFromHistory, maskCode
} from '../../otp.js';

describe('validité', () => {
  it('expiresAt = receivedAt + durée', () => {
    expect(computeExpiresAt({ receivedAt: 1000, validitySeconds: 600 }, 5000)).toBe(1000 + 600_000);
  });

  it('ignore une durée absente, nulle ou trop longue', () => {
    expect(computeExpiresAt({ receivedAt: 1000 }, 5000)).toBeNull();
    expect(computeExpiresAt({ receivedAt: 1000, validitySeconds: null }, 5000)).toBeNull();
    expect(computeExpiresAt({ receivedAt: 1000, validitySeconds: 0 }, 5000)).toBeNull();
    expect(computeExpiresAt({ receivedAt: 1000, validitySeconds: 7200 }, 5000)).toBeNull();
  });

  it('borne receivedAt au présent si l’horloge de l’appareil est en retard', () => {
    expect(computeExpiresAt({ receivedAt: 9_000_000, validitySeconds: 60 }, 5000)).toBe(5000 + 60_000);
  });

  it('formate mm:ss et calcule l’état', () => {
    expect(formatMmSs(600_000)).toBe('10:00');
    expect(formatMmSs(59_001)).toBe('01:00');
    expect(formatMmSs(-5)).toBe('00:00');
    expect(validityState(100_000, 0)).toBe('valid');
    expect(validityState(29_999, 0)).toBe('warn');
    expect(validityState(30_000, 0)).toBe('valid');
    expect(validityState(0, 0)).toBe('expired');
  });

  it('âge relatif', () => {
    expect(relativeAge(0, 30_000)).toBe('Reçu à l’instant');
    expect(relativeAge(0, 60_000)).toBe('Reçu il y a 1 min');
    expect(relativeAge(0, 5 * 60_000)).toBe('Reçu il y a 5 min');
    expect(relativeAge(0, 2 * 3_600_000)).toBe('Reçu il y a 2 h');
  });
});

describe('historique', () => {
  const entry = (id, code, receivedAt, sender = 'a@b.fr') => ({ id, code, sender, institution: 'X', mailbox: 'm@x.fr', receivedAt, expiresAt: null });

  it('limite à 10 entrées, les plus récentes d’abord', () => {
    let h = [];
    for (let i = 0; i < 12; i++) h = addToHistory(h, entry(`e${i}`, String(100000 + i), i * 61_000), { now: 12 * 61_000, retentionMinutes: 30 });
    expect(h).toHaveLength(10);
    expect(h[0].id).toBe('e11');
  });

  it('dédoublonne même code + même expéditeur à moins de 60 s', () => {
    let h = addToHistory([], entry('a', '123456', 0), { now: 1000, retentionMinutes: 10 });
    h = addToHistory(h, entry('b', '123456', 30_000), { now: 31_000, retentionMinutes: 10 });
    expect(h).toHaveLength(1);
    h = addToHistory(h, entry('c', '123456', 30_000, 'autre@b.fr'), { now: 31_000, retentionMinutes: 10 });
    expect(h).toHaveLength(2);
    h = addToHistory(h, entry('d', '123456', 120_000), { now: 121_000, retentionMinutes: 10 });
    expect(h).toHaveLength(3);
  });

  it('purge par durée et désactive avec « pas d’historique »', () => {
    const h = [entry('a', '111111', 0), entry('b', '222222', 9 * 60_000)];
    expect(pruneHistory(h, { now: 11 * 60_000, retentionMinutes: 10 }).map((e) => e.id)).toEqual(['b']);
    expect(pruneHistory(h, { now: 1000, retentionMinutes: 0 })).toEqual([]);
    expect(addToHistory([], entry('a', '1', 0), { now: 0, retentionMinutes: 0 })).toEqual([]);
  });

  it('supprime une entrée et masque le code', () => {
    expect(removeFromHistory([entry('a', '1', 0), entry('b', '2', 0)], 'a').map((e) => e.id)).toEqual(['b']);
    expect(maskCode('123456')).toBe('••••••');
  });
});
