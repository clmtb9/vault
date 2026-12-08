// Lien d'ajout d'appareil : la clé maître est chiffrée par un code à usage unique (AES-GCM, clé PBKDF2 du code)
// et placée dans le fragment d'URL (#join=…), qui n'est jamais envoyé au serveur. Le code se transmet par un autre canal.
// L'expiration est authentifiée (données associées AES-GCM) mais reste appliquée côté client : un lien n'est pas révocable.

const VERSION = 1;
const PBKDF2_ITERATIONS = 600000;
export const JOIN_TTL_MS = 15 * 60 * 1000;
export const JOIN_HASH_PREFIX = '#join=';

// Sans 0/O/1/I/L pour éviter les confusions à la saisie : 31 symboles, 10 caractères ≈ 49 bits
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const CODE_LENGTH = 10;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const toB64Url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64Url = (str) => {
  const b64 = String(str).replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4)), (c) => c.charCodeAt(0));
};

export class JoinLinkError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'JoinLinkError';
    this.code = code;
  }
}

export function generateJoinCode() {
  const limit = 256 - (256 % CODE_ALPHABET.length);
  let code = '';
  while (code.length < CODE_LENGTH) {
    for (const byte of crypto.getRandomValues(new Uint8Array(CODE_LENGTH * 2))) {
      if (byte < limit && code.length < CODE_LENGTH) code += CODE_ALPHABET[byte % CODE_ALPHABET.length];
    }
  }
  return code;
}

export const formatJoinCode = (code) => `${code.slice(0, 5)}-${code.slice(5)}`;
export const normalizeJoinCode = (input) => String(input || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

async function deriveKey(code, salt) {
  const material = await crypto.subtle.importKey('raw', encoder.encode(normalizeJoinCode(code)), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

const aad = (expiresAt) => encoder.encode(`vault-join-v${VERSION}|${expiresAt}`);

function isValidMasterKey(masterB64) {
  try {
    return fromB64Url(String(masterB64).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')).length === 32;
  } catch (_) {
    return false;
  }
}

export async function createJoinPayload(masterB64, code, { now = Date.now(), ttlMs = JOIN_TTL_MS, enrollToken = null } = {}) {
  if (!isValidMasterKey(masterB64)) throw new JoinLinkError('invalid', 'Clé maître invalide.');
  if (normalizeJoinCode(code).length !== CODE_LENGTH) throw new JoinLinkError('invalid', 'Code invalide.');
  const expiresAt = now + ttlMs;
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(code, salt);
  const body = enrollToken ? { m: masterB64, t: enrollToken } : { m: masterB64 };
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aad(expiresAt) },
    key,
    encoder.encode(JSON.stringify(body))
  );
  const payload = toB64Url(encoder.encode(JSON.stringify({
    v: VERSION, e: expiresAt, s: toB64Url(salt), i: toB64Url(iv), c: toB64Url(ciphertext)
  })));
  return { payload, expiresAt };
}

export function parseJoinPayload(payload) {
  try {
    const data = JSON.parse(decoder.decode(fromB64Url(payload)));
    if (data.v !== VERSION || !Number.isFinite(data.e) || ![data.s, data.i, data.c].every((v) => typeof v === 'string')) throw new Error();
    return data;
  } catch (_) {
    throw new JoinLinkError('invalid', 'Lien invalide ou incomplet.');
  }
}

export function isJoinExpired(payload, now = Date.now()) {
  return now > parseJoinPayload(payload).e;
}

export async function openJoinPayloadDetails(payload, code, { now = Date.now() } = {}) {
  const data = parseJoinPayload(payload);
  if (now > data.e) throw new JoinLinkError('expired', 'Ce lien a expiré. Générez-en un nouveau.');
  if (normalizeJoinCode(code).length !== CODE_LENGTH) throw new JoinLinkError('code', 'Code incorrect.');
  let parsed;
  try {
    const key = await deriveKey(code, fromB64Url(data.s));
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: fromB64Url(data.i), additionalData: aad(data.e) },
      key,
      fromB64Url(data.c)
    );
    parsed = JSON.parse(decoder.decode(plain));
  } catch (_) {
    throw new JoinLinkError('code', 'Code incorrect.');
  }
  if (!isValidMasterKey(parsed?.m)) throw new JoinLinkError('invalid', 'Lien invalide ou incomplet.');
  return {
    masterB64: parsed.m,
    enrollToken: typeof parsed.t === 'string' && parsed.t ? parsed.t : null
  };
}

export async function openJoinPayload(payload, code, opts) {
  return (await openJoinPayloadDetails(payload, code, opts)).masterB64;
}

export const buildJoinLink = (baseUrl, payload) => `${baseUrl}${JOIN_HASH_PREFIX}${payload}`;
export const buildJoinQrLink = (baseUrl, payload, code) => `${baseUrl}${JOIN_HASH_PREFIX}${payload}&c=${normalizeJoinCode(code)}`;

// Retourne la charge utile (et un éventuel code QR) d'un fragment d'URL « #join=… »
export function extractJoinQrData(hash) {
  const match = /^#join=([A-Za-z0-9_-]{40,4000})(?:&c=([A-Z0-9]{10}))?$/i.exec(String(hash || ''));
  if (!match) return { payload: null, code: null };
  return { payload: match[1], code: match[2] ? match[2].toUpperCase() : null };
}

// Retourne la charge utile d'un fragment d'URL « #join=… », ou null
export function extractJoinPayload(hash) {
  return extractJoinQrData(hash).payload;
}

const PAIR_AAD = encoder.encode('vault-pair-v1');

export async function createReversePairSession() {
  const keyPair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveKey']);
  const pubRaw = await crypto.subtle.exportKey('raw', keyPair.publicKey);
  const pairId = toB64Url(crypto.getRandomValues(new Uint8Array(16)));
  return { pairId, pubB64Url: toB64Url(pubRaw), privateKey: keyPair.privateKey };
}

export const buildReversePairLink = (baseUrl, pairId, pubB64Url) => `${baseUrl}#pair=${pairId}&pk=${pubB64Url}`;

export function extractReversePairData(hash) {
  const match = /^#pair=([A-Za-z0-9_-]{16,128})&pk=([A-Za-z0-9_-]{40,200})$/.exec(String(hash || ''));
  return match ? { pairId: match[1], pubB64Url: match[2] } : null;
}

export async function encryptReversePairResponse(pcPubB64Url, data) {
  const pcPub = await crypto.subtle.importKey('raw', fromB64Url(pcPubB64Url), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ephem = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveKey']);
  const aesKey = await crypto.subtle.deriveKey(
    { name: 'ECDH', public: pcPub },
    ephem.privateKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt']
  );
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: PAIR_AAD },
    aesKey,
    encoder.encode(JSON.stringify(data))
  );
  const epk = await crypto.subtle.exportKey('raw', ephem.publicKey);
  return { iv: toB64Url(iv), ct: toB64Url(ct), epk: toB64Url(epk) };
}

export async function decryptReversePairResponse(pcPrivateKey, payload) {
  const phonePub = await crypto.subtle.importKey('raw', fromB64Url(payload.epk), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const aesKey = await crypto.subtle.deriveKey(
    { name: 'ECDH', public: phonePub },
    pcPrivateKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt']
  );
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromB64Url(payload.iv), additionalData: PAIR_AAD },
    aesKey,
    fromB64Url(payload.ct)
  );
  return JSON.parse(decoder.decode(plain));
}
