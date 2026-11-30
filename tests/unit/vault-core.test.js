import { describe, it, expect, beforeEach, vi } from 'vitest';

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k)
};

const core = await import('../../vault-core.js');
const MASTER = btoa(String.fromCharCode(...new Uint8Array(32).fill(9)));

function mockServer({ allowed = true } = {}) {
  const calls = [];
  globalThis.fetch = vi.fn(async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    if (body.action === 'auth-challenge') return { ok: true, json: async () => ({ options: { challenge: 'defi-test' }, challengeToken: 'jeton' }) };
    if (body.action === 'auth-verify') {
      if (!allowed) return { ok: false, json: async () => ({ error: 'Utilisateur non autorisé' }) };
      return { ok: true, json: async () => ({ sessionToken: 'session' }) };
    }
    return { ok: false, json: async () => ({ error: 'Action inconnue' }) };
  });
  return calls;
}

beforeEach(() => {
  store.clear();
  core.lockVaultMemory();
});

describe('accès PC par PIN', () => {
  it('génère une entrée {id, publicKey, counter} et mémorise le nom de l’appareil', async () => {
    const entry = await core.setupLocalPinAccess('1234', MASTER, ' PC bureau ');
    expect(Object.keys(entry)).toEqual(['id', 'publicKey', 'counter']);
    expect(entry.counter).toBe(0);
    expect(core.getCurrentDevice()).toEqual({ id: entry.id, name: 'PC bureau', kind: 'pc' });
    expect(JSON.stringify([...store.values()])).not.toContain(MASTER);
  });

  it('déverrouille avec le bon PIN, refuse le mauvais', async () => {
    await core.setupLocalPinAccess('1234', MASTER);
    const calls = mockServer();
    await expect(core.unlockWithLocalPin('0000', () => {})).rejects.toThrow('incorrect');
    expect(calls).toHaveLength(0);
    await core.unlockWithLocalPin('1234', () => {});
    expect(core.isUnlocked()).toBe(true);
    const verify = calls.find((c) => c.action === 'auth-verify');
    expect(verify.credential.response.signature.length).toBeGreaterThan(40);
    core.lockVaultMemory();
    expect(core.isUnlocked()).toBe(false);
  });

  it('test de connexion : ok ou appareil inconnu, sans changer l’état de session', async () => {
    await core.setupLocalPinAccess('1234', MASTER);
    mockServer({ allowed: true });
    expect(await core.testDeviceConnection('1234')).toBe('ok');
    expect(core.isUnlocked()).toBe(false);
    mockServer({ allowed: false });
    expect(await core.testDeviceConnection('1234')).toBe('unknown-device');
    await expect(core.testDeviceConnection('9999')).rejects.toThrow('incorrect');
  });

  it('changement de PIN : l’ancien ne marche plus, le nouveau déverrouille', async () => {
    await core.setupLocalPinAccess('1234', MASTER);
    mockServer();
    await expect(core.changeLocalPin('0000', 'nouveau')).rejects.toThrow('Ancien');
    await expect(core.changeLocalPin('1234', 'abc')).rejects.toThrow('4 caractères');
    await core.changeLocalPin('1234', 'nouveau-pin');
    await expect(core.unlockWithLocalPin('1234', () => {})).rejects.toThrow('incorrect');
    await core.unlockWithLocalPin('nouveau-pin', () => {});
    expect(core.isUnlocked()).toBe(true);
  });

  it('refuse la révocation avec un identifiant douteux', async () => {
    await expect(core.deleteDeviceKey('../secret')).rejects.toThrow('invalide');
  });
});
