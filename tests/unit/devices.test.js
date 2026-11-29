import { describe, it, expect } from 'vitest';
import {
  deviceFingerprint, validateUserEntry, formatUserEntry, normalizeDevices, touchDevice, removeDevice, renameDevice, revocationSteps
} from '../../devices.js';

function cosePublicKeyB64() {
  const bytes = new Uint8Array(77);
  bytes.set([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20], 0);
  return btoa(String.fromCharCode(...bytes));
}
const goodEntry = () => ({ id: 'AbCdEfGh12345678AbCdEfGh', publicKey: cosePublicKeyB64(), counter: 0 });

describe('empreinte', () => {
  it('est courte, stable et au format XXXX-XXXX', async () => {
    const a = await deviceFingerprint('abc');
    expect(a).toMatch(/^[0-9A-F]{4}-[0-9A-F]{4}$/);
    expect(await deviceFingerprint('abc')).toBe(a);
    expect(await deviceFingerprint('abd')).not.toBe(a);
  });
});

describe('entrée ALLOWED_USERS_JSON', () => {
  it('accepte une entrée générée par l’application', () => {
    expect(validateUserEntry(goodEntry())).toEqual({ ok: true, errors: [] });
    expect(JSON.parse(formatUserEntry(goodEntry()))).toEqual(goodEntry());
  });

  it('refuse les formes invalides', () => {
    expect(validateUserEntry(null).ok).toBe(false);
    expect(validateUserEntry({ ...goodEntry(), id: 'court' }).ok).toBe(false);
    expect(validateUserEntry({ ...goodEntry(), publicKey: '***' }).ok).toBe(false);
    expect(validateUserEntry({ ...goodEntry(), publicKey: btoa('trop court') }).ok).toBe(false);
    expect(validateUserEntry({ ...goodEntry(), counter: -1 }).ok).toBe(false);
    expect(validateUserEntry({ ...goodEntry(), counter: '0' }).ok).toBe(false);
    const extra = validateUserEntry({ ...goodEntry(), privateKey: 'x' });
    expect(extra.ok).toBe(false);
    expect(extra.errors.join(' ')).toContain('privateKey');
  });
});

describe('registre des appareils', () => {
  it('ajoute puis met à jour l’appareil courant', () => {
    let list = touchDevice(undefined, { id: 'dev1', name: 'PC bureau', kind: 'pc' }, 'AAAA-BBBB', 1000);
    expect(list).toEqual([{ id: 'dev1', name: 'PC bureau', kind: 'pc', fingerprint: 'AAAA-BBBB', addedAt: 1000, lastAccess: 1000 }]);
    list = touchDevice(list, { id: 'dev1', name: '', kind: 'pc' }, 'AAAA-BBBB', 5000);
    expect(list[0]).toMatchObject({ addedAt: 1000, lastAccess: 5000 });
  });

  it('traite les champs absents comme des valeurs par défaut', () => {
    expect(normalizeDevices([{ id: 'x' }, null, { name: 'sans id' }])).toEqual([
      { id: 'x', name: 'Appareil sans nom', kind: 'pc', fingerprint: '', addedAt: 0, lastAccess: 0 }
    ]);
    expect(normalizeDevices('n’importe quoi')).toEqual([]);
  });

  it('renomme et supprime', () => {
    const list = touchDevice(touchDevice([], { id: 'a', kind: 'pc' }, 'F', 1), { id: 'b', kind: 'mobile' }, 'G', 2);
    expect(renameDevice(list, 'a', '  Salon  ').find((d) => d.id === 'a').name).toBe('Salon');
    expect(removeDevice(list, 'a').map((d) => d.id)).toEqual(['b']);
  });

  it('décrit la révocation', () => {
    const steps = revocationSteps({ id: 'b', kind: 'mobile', fingerprint: 'AAAA-BBBB' });
    expect(steps).toHaveLength(2);
    expect(steps[1]).toContain('AAAA-BBBB');
  });
});
