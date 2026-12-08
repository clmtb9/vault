import { describe, it, expect } from 'vitest';
import {
  generateJoinCode, formatJoinCode, normalizeJoinCode, createJoinPayload, openJoinPayload, parseJoinPayload,
  isJoinExpired, buildJoinLink, buildJoinQrLink, extractJoinPayload, extractJoinQrData, JOIN_TTL_MS,
  createReversePairSession, buildReversePairLink, extractReversePairData, encryptReversePairResponse, decryptReversePairResponse
} from '../../join-link.js';

const master = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));

describe('code à usage unique', () => {
  it('10 caractères sans symboles ambigus, saisie tolérante', () => {
    const code = generateJoinCode();
    expect(code).toMatch(/^[2-9A-HJKMNP-Z]{10}$/);
    expect(formatJoinCode(code)).toMatch(/^.{5}-.{5}$/);
    expect(normalizeJoinCode(` ${formatJoinCode(code).toLowerCase()} `)).toBe(code);
  });
});

describe('lien chiffré', () => {
  it('restitue la clé maître avec le bon code, sans qu’elle apparaisse dans le lien', async () => {
    const code = generateJoinCode();
    const { payload, expiresAt } = await createJoinPayload(master, code, { now: 1000 });
    expect(expiresAt).toBe(1000 + JOIN_TTL_MS);
    expect(payload).not.toContain(master.slice(0, 20));
    expect(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))).not.toContain(master.slice(0, 20));
    expect(await openJoinPayload(payload, formatJoinCode(code).toLowerCase(), { now: 2000 })).toBe(master);
  });

  it('refuse un mauvais code', async () => {
    const { payload } = await createJoinPayload(master, generateJoinCode());
    await expect(openJoinPayload(payload, 'AAAAA-AAAAA')).rejects.toMatchObject({ code: 'code' });
    await expect(openJoinPayload(payload, 'court')).rejects.toMatchObject({ code: 'code' });
  });

  it('refuse un lien expiré, détectable avant la saisie du code', async () => {
    const code = generateJoinCode();
    const { payload, expiresAt } = await createJoinPayload(master, code, { now: 0 });
    expect(isJoinExpired(payload, expiresAt)).toBe(false);
    expect(isJoinExpired(payload, expiresAt + 1)).toBe(true);
    await expect(openJoinPayload(payload, code, { now: expiresAt + 1 })).rejects.toMatchObject({ code: 'expired' });
  });

  it('l’expiration est authentifiée : la repousser invalide le déchiffrement', async () => {
    const code = generateJoinCode();
    const { payload, expiresAt } = await createJoinPayload(master, code, { now: 0 });
    const data = parseJoinPayload(payload);
    const forged = btoa(JSON.stringify({ ...data, e: expiresAt + 3600000 })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    await expect(openJoinPayload(forged, code, { now: 0 })).rejects.toMatchObject({ code: 'code' });
  });

  it('refuse une clé maître ou une charge utile invalide', async () => {
    await expect(createJoinPayload('abc', generateJoinCode())).rejects.toMatchObject({ code: 'invalid' });
    expect(() => parseJoinPayload('n’importe quoi')).toThrow(/invalide/);
    expect(() => parseJoinPayload(btoa(JSON.stringify({ v: 2 })))).toThrow(/invalide/);
  });
});

describe('fragment d’URL', () => {
  it('construit et extrait le lien', async () => {
    const { payload } = await createJoinPayload(master, generateJoinCode());
    const link = buildJoinLink('https://exemple.test/vault/', payload);
    expect(link.startsWith('https://exemple.test/vault/#join=')).toBe(true);
    expect(extractJoinPayload(new URL(link).hash)).toBe(payload);
    expect(extractJoinPayload('#autre=1')).toBeNull();
    expect(extractJoinPayload('')).toBeNull();

    const code = generateJoinCode();
    const qrLink = buildJoinQrLink('https://exemple.test/vault/', payload, code);
    expect(extractJoinQrData(new URL(qrLink).hash)).toEqual({ payload, code });
    expect(extractJoinPayload(new URL(qrLink).hash)).toBe(payload);
  });

  it('appariement QR inversé ECDH : chiffre et déchiffre la session', async () => {
    const pc = await createReversePairSession();
    const link = buildReversePairLink('https://exemple.test/vault/', pc.pairId, pc.pubB64Url);
    const extracted = extractReversePairData(new URL(link).hash);
    expect(extracted).toEqual({ pairId: pc.pairId, pubB64Url: pc.pubB64Url });

    const enc = await encryptReversePairResponse(extracted.pubB64Url, { m: master, t: 'enroll-tok', s: 'sess-tok' });
    const dec = await decryptReversePairResponse(pc.privateKey, enc);
    expect(dec).toEqual({ m: master, t: 'enroll-tok', s: 'sess-tok' });
  });
});
