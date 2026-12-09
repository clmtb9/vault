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

describe('chargement WebAuthn local, délais réseau et préchargement de défi', () => {
  it('charge @simplewebauthn/browser localement sans réseau', async () => {
    const mod = await core.getWebAuthn();
    expect(typeof mod.startAuthentication).toBe('function');
    expect(typeof mod.startRegistration).toBe('function');
  });

  it('apiCall déclenche onSlow si lent et gère un timeout', async () => {
    globalThis.fetch = vi.fn((_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })), { once: true });
    }));
    let slowCalled = 0;
    await expect(core.apiCall(
      { action: 'auth-challenge' },
      { slowMs: 10, timeoutMs: 40, onSlow: () => { slowCalled++; } }
    )).rejects.toThrow('Le serveur met trop de temps à répondre');
    expect(slowCalled).toBe(1);
  });

  it('apiCall rejette avec AbortError lors d’une annulation externe', async () => {
    globalThis.fetch = vi.fn((_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })), { once: true });
    }));
    const controller = new AbortController();
    const p = core.apiCall({ action: 'auth-challenge' }, { timeoutMs: 5000, signal: controller.signal });
    controller.abort();
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('apiCall gère proprement une réponse HTTP d’erreur non-JSON (ex. 504)', async () => {
    globalThis.fetch = vi.fn(async () => ({
      ok: false,
      status: 504,
      json: async () => { throw new SyntaxError('Unexpected token <'); }
    }));
    await expect(core.apiCall({ action: 'auth-challenge' })).rejects.toThrow('Erreur serveur (504)');
  });

  it('prefetchAuthChallenge met en cache un défi à usage unique et lockVaultMemory le vide', async () => {
    await core.setupLocalPinAccess('1234', MASTER);
    const calls = mockServer();

    await core.prefetchAuthChallenge();
    expect(calls.filter((c) => c.action === 'auth-challenge')).toHaveLength(1);

    await core.unlockWithLocalPin('1234', () => {});
    // Le défi préchargé a été réutilisé : toujours 1 seul appel auth-challenge
    expect(calls.filter((c) => c.action === 'auth-challenge')).toHaveLength(1);

    // Second déverrouillage : le défi était à usage unique, un nouveau est demandé
    core.lockVaultMemory();
    await core.unlockWithLocalPin('1234', () => {});
    expect(calls.filter((c) => c.action === 'auth-challenge')).toHaveLength(2);

    // lockVaultMemory vide aussi un défi préchargé non encore consommé
    core.lockVaultMemory();
    await core.prefetchAuthChallenge();
    expect(calls.filter((c) => c.action === 'auth-challenge')).toHaveLength(3);
    core.lockVaultMemory();
    await core.unlockWithLocalPin('1234', () => {});
    expect(calls.filter((c) => c.action === 'auth-challenge')).toHaveLength(4);
  });

  it('prefetchAuthChallenge déduplique les appels en cours et respecte signal lors du déverrouillage', async () => {
    await core.setupLocalPinAccess('1234', MASTER);
    let resolveFetch;
    const fetchMock = vi.fn(() => new Promise((resolve) => { resolveFetch = resolve; }));
    globalThis.fetch = fetchMock;

    const p1 = core.prefetchAuthChallenge();
    const p2 = core.prefetchAuthChallenge();
    expect(p1).toBe(p2);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const controller = new AbortController();
    const unlockPromise = core.unlockWithLocalPin('1234', () => {}, { signal: controller.signal });
    // Laisse decryptLocalSecrets (PBKDF2) atteindre getAuthChallenge
    await new Promise((r) => setTimeout(r, 80));
    controller.abort();
    await expect(unlockPromise).rejects.toMatchObject({ name: 'AbortError' });

    resolveFetch({ ok: true, json: async () => ({ options: { challenge: 'defi-late' }, challengeToken: 'j' }) });
    await p1;
  });

  it('unlockWithBiometrics signale le réveil serveur si lent et s’annule via signal', async () => {
    vi.useFakeTimers();
    try {
      globalThis.fetch = vi.fn((_url, init) => new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })), { once: true });
      }));
      const progress = [];
      const controller = new AbortController();
      const unlockPromise = core.unlockWithBiometrics((msg) => progress.push(msg), { signal: controller.signal });

      await vi.advanceTimersByTimeAsync(3100);
      expect(progress).toContain('1/5 Demande de défi...');
      expect(progress).toContain('1/5 Réveil du serveur en cours...');

      controller.abort();
      await expect(unlockPromise).rejects.toMatchObject({ name: 'AbortError' });
    } finally {
      vi.useRealTimers();
    }
  });
});

