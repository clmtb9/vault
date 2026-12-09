export const API_URL = 'https://vaultns4fnm0pvd-vault-auth.functions.fnc.fr-par.scw.cloud';
export const RP_ID = 'clmtb9.github.io';
export const API_TIMEOUT_MS = 20000;
const SLOW_SERVER_DELAY_MS = 3000;
const PREFETCH_CHALLENGE_MAX_AGE_MS = 30000;
const LOCAL_VAULT_STORAGE_KEY = 'vault_local_pc_cred_v1';

let sessionToken = null;
let masterKey = null;
let currentCredentialId = null;
let webauthnLibPromise = null;
let prefetchedChallenge = null;

function createAbortError() {
  return Object.assign(new Error('Opération annulée.'), { name: 'AbortError' });
}

export function clearPrefetchedChallenge() {
  prefetchedChallenge = null;
}

export async function getWebAuthn() {
  if (!webauthnLibPromise) {
    webauthnLibPromise = import('./vendor/simplewebauthn-browser.mjs').catch((err) => {
      webauthnLibPromise = null;
      throw err;
    });
  }
  return webauthnLibPromise;
}

export const bufToB64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
export const bufToB64Url = (buf) => bufToB64(buf).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const b64ToBuf = (b64) => Uint8Array.from(atob(b64), c => c.charCodeAt(0));
export const b64UrlToBuf = (b64url) => {
  const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(b64url.length / 4) * 4, '=');
  return b64ToBuf(b64);
};

export function hasLocalPinAccount() {
  return Boolean(localStorage.getItem(LOCAL_VAULT_STORAGE_KEY));
}

export function isUnlocked() {
  return Boolean(sessionToken && masterKey);
}

export function lockVaultMemory() {
  sessionToken = null;
  masterKey = null;
  clearPrefetchedChallenge();
}

async function deriveWrappingKey(prfOutput) {
  const keyMaterial = await crypto.subtle.importKey('raw', prfOutput, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new TextEncoder().encode('coffre-prf-salt'), info: new Uint8Array() },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

async function derivePinKey(pin, saltBuf) {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(pin),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: saltBuf, iterations: 310000, hash: 'SHA-256' },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function encryptData(key, arrayBuffer) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, arrayBuffer);
  const combined = new Uint8Array(iv.length + ciphertext.byteLength);
  combined.set(iv, 0);
  combined.set(new Uint8Array(ciphertext), iv.length);
  return combined.buffer;
}

export async function decryptData(key, combinedBuffer) {
  const data = new Uint8Array(combinedBuffer);
  const iv = data.slice(0, 12);
  const ciphertext = data.slice(12);
  return crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
}

export async function apiCall(payload, { timeoutMs = API_TIMEOUT_MS, signal, onSlow, slowMs = SLOW_SERVER_DELAY_MS } = {}) {
  if (signal?.aborted) throw createAbortError();

  const controller = new AbortController();
  let timedOut = false;
  let timeoutId = null;
  let slowId = null;
  const onExternalAbort = () => controller.abort();
  if (signal) signal.addEventListener('abort', onExternalAbort, { once: true });
  if (timeoutMs > 0) {
    timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  }
  if (typeof onSlow === 'function' && slowMs > 0) {
    slowId = setTimeout(() => {
      if (!controller.signal.aborted) onSlow();
    }, slowMs);
  }

  try {
    const res = await fetch(API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {})
      },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    if (!res.ok) {
      let errMsg = res.status ? `Erreur serveur (${res.status})` : 'Erreur serveur';
      try {
        const errBody = await res.json();
        if (errBody?.error) errMsg = errBody.error;
      } catch (_) {}
      throw new Error(errMsg);
    }
    return await res.json();
  } catch (err) {
    if (timedOut) {
      throw new Error('Le serveur met trop de temps à répondre. Vérifiez votre connexion et réessayez.');
    }
    if (signal?.aborted || err?.name === 'AbortError') {
      throw createAbortError();
    }
    throw err;
  } finally {
    if (timeoutId !== null) clearTimeout(timeoutId);
    if (slowId !== null) clearTimeout(slowId);
    if (signal) signal.removeEventListener('abort', onExternalAbort);
  }
}

export function prefetchAuthChallenge() {
  if (isUnlocked()) return null;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return null;
  if (prefetchedChallenge && (!prefetchedChallenge.resolvedAt || (Date.now() - prefetchedChallenge.resolvedAt) < PREFETCH_CHALLENGE_MAX_AGE_MS)) {
    return prefetchedChallenge.promise;
  }
  const entry = { promise: null, resolvedAt: 0, data: null };
  prefetchedChallenge = entry;
  entry.promise = apiCall({ action: 'auth-challenge' }, { timeoutMs: API_TIMEOUT_MS })
    .then((data) => {
      if (prefetchedChallenge === entry) {
        entry.data = data;
        entry.resolvedAt = Date.now();
      }
      return data;
    })
    .catch(() => {
      if (prefetchedChallenge === entry) prefetchedChallenge = null;
      return null;
    });
  return entry.promise;
}

async function getAuthChallenge({ signal, onSlow, slowMs = SLOW_SERVER_DELAY_MS } = {}) {
  if (signal?.aborted) throw createAbortError();
  const entry = prefetchedChallenge;
  prefetchedChallenge = null;

  if (entry?.data && (Date.now() - entry.resolvedAt) < PREFETCH_CHALLENGE_MAX_AGE_MS) {
    return entry.data;
  }
  if (entry && !entry.resolvedAt && entry.promise) {
    let slowId = null;
    let onAbort = null;
    try {
      if (typeof onSlow === 'function' && slowMs > 0) {
        slowId = setTimeout(() => {
          if (!signal?.aborted) onSlow();
        }, slowMs);
      }
      const result = await new Promise((resolve, reject) => {
        if (signal) {
          onAbort = () => reject(createAbortError());
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener('abort', onAbort, { once: true });
        }
        Promise.resolve(entry.promise).then(resolve, reject);
      });
      if (result) return result;
    } finally {
      if (slowId !== null) clearTimeout(slowId);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    }
    if (signal?.aborted) throw createAbortError();
  }
  return apiCall({ action: 'auth-challenge' }, { signal, onSlow, slowMs });
}

export async function s3Upload(fileKey, arrayBuffer) {
  const { url } = await apiCall({ action: 'presign', operation: 'put', fileKey });
  const res = await fetch(url, { method: 'PUT', body: arrayBuffer });
  if (!res.ok) throw new Error('Échec upload S3');
}

export async function s3Download(fileKey) {
  const { url } = await apiCall({ action: 'presign', operation: 'get', fileKey });
  const res = await fetch(url);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error('Échec téléchargement S3');
  return res.arrayBuffer();
}

export async function s3Delete(fileKey) {
  const { url } = await apiCall({ action: 'presign', operation: 'delete', fileKey });
  const res = await fetch(url, { method: 'DELETE' });
  if (!res.ok) throw new Error('Échec suppression S3');
}

// Encodage CBOR minimal pour la clé publique COSE P-256 (-7) attendue par @simplewebauthn/server
function encodeCoseP256PublicKey(xBytes, yBytes) {
  const header = new Uint8Array([
    0xa5,                   // map(5)
    0x01, 0x02,             // 1 (kty): 2 (EC2)
    0x03, 0x26,             // 3 (alg): -7 (ES256)
    0x20, 0x01,             // -1 (crv): 1 (P-256)
    0x21, 0x58, 0x20        // -2 (x): bytes(32)
  ]);
  const yPrefix = new Uint8Array([0x22, 0x58, 0x20]); // -3 (y): bytes(32)
  const cose = new Uint8Array(header.length + 32 + yPrefix.length + 32);
  cose.set(header, 0);
  cose.set(xBytes, header.length);
  cose.set(yPrefix, header.length + 32);
  cose.set(yBytes, header.length + 32 + yPrefix.length);
  return cose;
}

// Configuration initiale d'un accès PC par code PIN / mot de passe local
export async function setupLocalPinAccess(pin, masterB64, deviceName = '') {
  if (!pin || pin.length < 4) throw new Error('Le code PIN / mot de passe doit contenir au moins 4 caractères.');
  if (!masterB64) throw new Error('Renseignez la Clé Maître.');

  const keyPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', keyPair.publicKey);
  const pkcs8 = await crypto.subtle.exportKey('pkcs8', keyPair.privateKey);

  const xBytes = b64UrlToBuf(jwk.x);
  const yBytes = b64UrlToBuf(jwk.y);
  const cosePublicKey = encodeCoseP256PublicKey(xBytes, yBytes);
  const credId = bufToB64Url(crypto.getRandomValues(new Uint8Array(24)));

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const pinKey = await derivePinKey(pin, salt);

  const secretPayload = new TextEncoder().encode(JSON.stringify({
    pkcs8B64: bufToB64(pkcs8),
    masterB64: masterB64.trim()
  }));
  const encryptedPayload = await encryptData(pinKey, secretPayload);

  localStorage.setItem(LOCAL_VAULT_STORAGE_KEY, JSON.stringify({
    id: credId,
    name: String(deviceName || '').trim().slice(0, 60),
    saltB64: bufToB64(salt),
    dataB64: bufToB64(encryptedPayload)
  }));

  return {
    id: credId,
    publicKey: bufToB64Url(cosePublicKey),
    counter: 0
  };
}

// Informations non secrètes sur l'appareil courant (PC : identifiant local ; mobile : dernier identifiant utilisé)
export function getCurrentDevice() {
  if (hasLocalPinAccount()) {
    try {
      const stored = JSON.parse(localStorage.getItem(LOCAL_VAULT_STORAGE_KEY));
      return { id: stored.id, name: stored.name || '', kind: 'pc' };
    } catch (_) { /* repli ci-dessous */ }
  }
  return currentCredentialId ? { id: currentCredentialId, name: localStorage.getItem('vault_device_name_v1') || '', kind: 'mobile' } : null;
}

// Changement du code PIN local : l'ancien PIN déchiffre, le nouveau rechiffre avec un nouveau sel
export async function changeLocalPin(oldPin, newPin) {
  if (!newPin || newPin.length < 4) throw new Error('Le nouveau code PIN / mot de passe doit contenir au moins 4 caractères.');
  const stored = JSON.parse(localStorage.getItem(LOCAL_VAULT_STORAGE_KEY) || 'null');
  if (!stored) throw new Error('Aucun code PIN configuré sur ce PC.');
  let secretPayload;
  try {
    const oldKey = await derivePinKey(oldPin, b64ToBuf(stored.saltB64));
    secretPayload = await decryptData(oldKey, b64ToBuf(stored.dataB64));
  } catch (_) {
    throw new Error('Ancien code PIN ou mot de passe incorrect.');
  }
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const newKey = await derivePinKey(newPin, salt);
  const encrypted = await encryptData(newKey, secretPayload);
  localStorage.setItem(LOCAL_VAULT_STORAGE_KEY, JSON.stringify({ ...stored, saltB64: bufToB64(salt), dataB64: bufToB64(encrypted) }));
}

// Authentification auprès du serveur avec la clé ECDSA locale (signature WebAuthn simulée)
async function authenticateWithStoredKey(secrets, stored, { signal, onSlow } = {}) {
  const { options, challengeToken } = await getAuthChallenge({ signal, onSlow });

  const rpIdHash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(RP_ID)));
  const flags = new Uint8Array([0x05]); // UP (0x01) + UV (0x04)
  const signCount = new Uint8Array(4);
  const authData = new Uint8Array(37);
  authData.set(rpIdHash, 0);
  authData.set(flags, 32);
  authData.set(signCount, 33);

  const clientDataJSON = new TextEncoder().encode(JSON.stringify({
    type: 'webauthn.get',
    challenge: options.challenge,
    origin: `https://${RP_ID}`,
    crossOrigin: false
  }));
  const clientDataHash = new Uint8Array(await crypto.subtle.digest('SHA-256', clientDataJSON));

  const signedBytes = new Uint8Array(authData.length + clientDataHash.length);
  signedBytes.set(authData, 0);
  signedBytes.set(clientDataHash, authData.length);

  const privateKey = await crypto.subtle.importKey(
    'pkcs8',
    b64ToBuf(secrets.pkcs8B64),
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign']
  );

  // WebCrypto produit r||s (64 octets), WebAuthn attend du DER ASN.1
  const rawSig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, signedBytes));
  const derSig = rawEcdsaToDer(rawSig);

  const credential = {
    id: stored.id,
    rawId: stored.id,
    type: 'public-key',
    response: {
      authenticatorData: bufToB64Url(authData),
      clientDataJSON: bufToB64Url(clientDataJSON),
      signature: bufToB64Url(derSig),
      userHandle: ''
    },
    clientExtensionResults: {}
  };

  if (signal?.aborted) throw createAbortError();
  return apiCall({ action: 'auth-verify', challengeToken, credential }, { signal });
}

async function decryptLocalSecrets(pin) {
  const rawStore = localStorage.getItem(LOCAL_VAULT_STORAGE_KEY);
  if (!rawStore) throw new Error('Aucun code PIN configuré sur ce PC. Passez par "Initialiser".');
  const stored = JSON.parse(rawStore);
  try {
    const pinKey = await derivePinKey(pin, b64ToBuf(stored.saltB64));
    const decBuf = await decryptData(pinKey, b64ToBuf(stored.dataB64));
    return { stored, secrets: JSON.parse(new TextDecoder().decode(decBuf)) };
  } catch (_) {
    throw new Error('Code PIN ou mot de passe incorrect.');
  }
}

// Test de connexion d'un appareil fraîchement configuré : 'ok' ou 'unknown-device' (absent de ALLOWED_USERS_JSON).
// Ne modifie ni la session ni la clé maître en mémoire.
export async function testDeviceConnection(pin) {
  const { stored, secrets } = await decryptLocalSecrets(pin);
  try {
    const res = await authenticateWithStoredKey(secrets, stored);
    return res?.sessionToken ? 'ok' : 'unknown-device';
  } catch (err) {
    if (/non autoris/i.test(err.message)) return 'unknown-device';
    throw err;
  }
}

// Déverrouillage via le code PIN / mot de passe local du PC
export async function unlockWithLocalPin(pin, onProgress, { signal } = {}) {
  if (signal?.aborted) throw createAbortError();
  onProgress('1/3 Vérification du code PIN...');
  const { stored, secrets } = await decryptLocalSecrets(pin);
  if (signal?.aborted) throw createAbortError();

  onProgress('2/3 Authentification auprès du serveur...');
  const authRes = await authenticateWithStoredKey(secrets, stored, {
    signal,
    onSlow: () => onProgress('2/3 Réveil du serveur en cours...')
  });
  sessionToken = authRes.sessionToken;
  currentCredentialId = stored.id;

  onProgress('3/3 Chargement de la Clé Maître...');
  masterKey = await crypto.subtle.importKey(
    'raw',
    b64ToBuf(secrets.masterB64),
    { name: 'AES-GCM', length: 256 },
    true,
    ['encrypt', 'decrypt']
  );
}

function rawEcdsaToDer(raw) {
  const encodeInt = (bytes) => {
    let i = 0;
    while (i < bytes.length - 1 && bytes[i] === 0) i++;
    const trimmed = bytes.slice(i);
    if (trimmed[0] & 0x80) {
      const out = new Uint8Array(trimmed.length + 1);
      out[0] = 0x00;
      out.set(trimmed, 1);
      return out;
    }
    return trimmed;
  };
  const r = encodeInt(raw.slice(0, 32));
  const s = encodeInt(raw.slice(32, 64));
  const totalLen = 2 + r.length + 2 + s.length;
  const der = new Uint8Array(2 + totalLen);
  der[0] = 0x30;
  der[1] = totalLen;
  der[2] = 0x02;
  der[3] = r.length;
  der.set(r, 4);
  der[4 + r.length] = 0x02;
  der[5 + r.length] = s.length;
  der.set(s, 6 + r.length);
  return der;
}

// Déverrouillage biométrique (Smartphone)
export async function unlockWithBiometrics(onProgress, { signal } = {}) {
  onProgress('1/5 Demande de défi...');
  const [{ startAuthentication }, { options, challengeToken }] = await Promise.all([
    getWebAuthn(),
    getAuthChallenge({
      signal,
      onSlow: () => onProgress('1/5 Réveil du serveur en cours...')
    })
  ]);
  if (signal?.aborted) throw createAbortError();

  onProgress('2/5 Attente empreinte...');
  options.extensions = { prf: { eval: { first: new TextEncoder().encode('coffre-master-wrap') } } };
  const credential = await startAuthentication(options);
  if (signal?.aborted) throw createAbortError();
  const prfResult = credential.clientExtensionResults?.prf?.results?.first;
  if (!prfResult) throw new Error('Votre navigateur ne supporte pas WebAuthn PRF.');

  onProgress('3/5 Vérification serveur...');
  const authRes = await apiCall(
    { action: 'auth-verify', challengeToken, credential },
    { signal, onSlow: () => onProgress('3/5 Vérification serveur (lent)...') }
  );
  sessionToken = authRes.sessionToken;
  currentCredentialId = credential.id;

  onProgress('4/5 Récupération Clé Maître...');
  const wrappingKey = await deriveWrappingKey(prfResult);
  const wrappedMasterBuf = await s3Download(`keys/${credential.id}.enc`);
  if (!wrappedMasterBuf) throw new Error('Clé Maître introuvable pour cet appareil.');

  onProgress('5/5 Déchiffrement...');
  const rawMasterKey = await decryptData(wrappingKey, wrappedMasterBuf);
  masterKey = await crypto.subtle.importKey('raw', rawMasterKey, { name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
}

// Vérification sensible (biométrie sur mobile OU confirmation PIN sur PC)
export async function verifySensitiveAction() {
  if (hasLocalPinAccount()) {
    const pin = prompt('Confirmez votre code PIN / mot de passe PC pour supprimer :');
    if (!pin) throw new Error('Confirmation annulée.');
    await unlockWithLocalPin(pin, () => {});
    return;
  }
  const [{ startAuthentication }, { options, challengeToken }] = await Promise.all([
    getWebAuthn(),
    apiCall({ action: 'auth-challenge' })
  ]);
  const credential = await startAuthentication(options);
  const authRes = await apiCall({ action: 'auth-verify', challengeToken, credential });
  if (!authRes.sessionToken) throw new Error('Authentification biométrique refusée.');
  sessionToken = authRes.sessionToken;
}

// Enrôlement biométrique (Smartphone)
export async function registerPasskey(username) {
  const { startRegistration } = await getWebAuthn();
  const challenge = bufToB64Url(crypto.getRandomValues(new Uint8Array(32)));
  const reg = await startRegistration({
    challenge,
    rp: { name: 'Vault Clmtb9', id: RP_ID },
    user: { id: bufToB64Url(crypto.getRandomValues(new Uint8Array(16))), name: username, displayName: username },
    pubKeyCredParams: [{ alg: -7, type: 'public-key' }],
    authenticatorSelection: { userVerification: 'required', residentKey: 'preferred' },
    extensions: { prf: {} }
  });
  const { userEntry } = await apiCall({ action: 'reg-verify', challenge, credential: reg });
  return userEntry;
}

// Liaison Clé Maître biométrique (Smartphone)
export async function bindMasterKey(masterB64, onProgress, { signal } = {}) {
  onProgress('1/5 Demande de défi...');
  const [{ startAuthentication }, { options, challengeToken }] = await Promise.all([
    getWebAuthn(),
    getAuthChallenge({
      signal,
      onSlow: () => onProgress('1/5 Réveil du serveur en cours...')
    })
  ]);
  if (signal?.aborted) throw createAbortError();

  onProgress('2/5 Attente empreinte...');
  options.extensions = { prf: { eval: { first: new TextEncoder().encode('coffre-master-wrap') } } };
  const credential = await startAuthentication(options);
  if (signal?.aborted) throw createAbortError();
  const prfOutput = credential.clientExtensionResults?.prf?.results?.first;
  if (!prfOutput) throw new Error('Extension PRF absente.');

  onProgress('3/5 Vérification serveur...');
  const authRes = await apiCall({ action: 'auth-verify', challengeToken, credential }, { signal });
  sessionToken = authRes.sessionToken;

  onProgress('4/5 Chiffrement Clé Maître...');
  const wrappingKey = await deriveWrappingKey(prfOutput);
  const wrappedMaster = await encryptData(wrappingKey, b64ToBuf(masterB64));

  onProgress('5/5 Envoi vers S3...');
  await s3Upload(`keys/${credential.id}.enc`, wrappedMaster);
  currentCredentialId = credential.id;
  masterKey = await crypto.subtle.importKey('raw', b64ToBuf(masterB64), { name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
}

export async function readEncryptedJson(keyName, fallback) {
  const enc = await s3Download(keyName);
  if (!enc) return fallback;
  const dec = await decryptData(masterKey, enc);
  return JSON.parse(new TextDecoder().decode(dec));
}

export async function writeEncryptedJson(keyName, data) {
  const encoded = new TextEncoder().encode(JSON.stringify(data));
  const encrypted = await encryptData(masterKey, encoded);
  await s3Upload(keyName, encrypted);
}

export async function uploadEncryptedFile(fileId, arrayBuffer) {
  const encrypted = await encryptData(masterKey, arrayBuffer);
  await s3Upload(`files/${fileId}.enc`, encrypted);
}

// --- GROS FICHIERS : CHIFFREMENT PAR BLOCS (une tranche du fichier en RAM à la fois) ---
// Chaque bloc est un objet S3 indépendant chiffré en AES-GCM. L'id du fichier, l'index et le nombre total de blocs
// sont liés au chiffrement (données authentifiées) : un bloc ne peut ni être déplacé, ni réordonné, ni tronqué.
export const CHUNK_SIZE = 8 * 1024 * 1024;

export function chunkKey(fileId, index) {
  return `files/${fileId}.c${String(index).padStart(5, '0')}.enc`;
}

const chunkAad = (fileId, index, total) => new TextEncoder().encode(`${fileId}:${index}:${total}`);

async function encryptChunk(plainBuffer, fileId, index, total) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: chunkAad(fileId, index, total) },
    masterKey,
    plainBuffer
  );
  const combined = new Uint8Array(12 + ciphertext.byteLength);
  combined.set(iv, 0);
  combined.set(new Uint8Array(ciphertext), 12);
  return combined;
}

async function decryptChunk(combinedBuffer, fileId, index, total) {
  const data = new Uint8Array(combinedBuffer);
  return crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: data.slice(0, 12), additionalData: chunkAad(fileId, index, total) },
    masterKey,
    data.slice(12)
  );
}

function putWithProgress(url, body, onProgress, signal) {
  return new Promise((resolve, reject) => {
    const abortError = () => Object.assign(new Error('Envoi annulé'), { name: 'AbortError' });
    if (signal?.aborted) return reject(abortError());
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    xhr.timeout = 5 * 60 * 1000;
    xhr.upload.onprogress = (e) => { if (e.lengthComputable && onProgress) onProgress(e.loaded, e.total); };
    xhr.onload = () => (xhr.status >= 200 && xhr.status < 300)
      ? resolve()
      : reject(new Error(`Échec upload S3 (${xhr.status})`));
    xhr.onerror = () => reject(new Error('Erreur réseau pendant l’envoi'));
    xhr.ontimeout = () => reject(new Error('Délai dépassé pendant l’envoi'));
    if (signal) {
      signal.addEventListener('abort', () => { xhr.abort(); reject(abortError()); }, { once: true });
    }
    xhr.send(body);
  });
}

async function presignedPut(fileKey, body, onProgress, signal) {
  const { url } = await apiCall({ action: 'presign', operation: 'put', fileKey });
  await putWithProgress(url, body, onProgress, signal);
}

// Fichier court : un seul objet, format historique (compatible avec les fichiers déjà dans le coffre)
export async function uploadSingleFile(fileId, file, { onProgress, signal } = {}) {
  const encrypted = await encryptData(masterKey, await file.arrayBuffer());
  await presignedPut(`files/${fileId}.enc`, encrypted, onProgress, signal);
}

// Un bloc d'un gros fichier : lecture de la tranche, chiffrement, envoi (renvoyable indépendamment)
export async function uploadFileChunk(fileId, file, index, total, { onProgress, signal } = {}) {
  const start = index * CHUNK_SIZE;
  const plain = await file.slice(start, Math.min(start + CHUNK_SIZE, file.size)).arrayBuffer();
  const encrypted = await encryptChunk(plain, fileId, index, total);
  await presignedPut(chunkKey(fileId, index), encrypted, onProgress, signal);
}

export async function downloadDecryptedFile(fileId, meta = null) {
  if (meta && meta.chunks) {
    const out = new Uint8Array(meta.size);
    let offset = 0;
    for (let i = 0; i < meta.chunks; i++) {
      const enc = await s3Download(chunkKey(fileId, i));
      if (!enc) throw new Error(`Bloc ${i + 1}/${meta.chunks} introuvable.`);
      const plain = new Uint8Array(await decryptChunk(enc, fileId, i, meta.chunks));
      out.set(plain, offset);
      offset += plain.byteLength;
    }
    return out.buffer;
  }
  const enc = await s3Download(`files/${fileId}.enc`);
  if (!enc) throw new Error('Fichier introuvable.');
  return decryptData(masterKey, enc);
}

export async function deleteStoredFile(fileId, meta = null) {
  if (meta && meta.chunks) {
    for (let i = 0; i < meta.chunks; i++) await s3Delete(chunkKey(fileId, i));
    return;
  }
  await s3Delete(`files/${fileId}.enc`);
}

export async function deleteChunks(fileId, indices) {
  for (const i of indices) await s3Delete(chunkKey(fileId, i)).catch(() => {});
}

// Révocation d'un appareil mobile : supprime sa clé maître enveloppée
export async function deleteDeviceKey(credentialId) {
  if (!/^[A-Za-z0-9_-]{8,200}$/.test(credentialId)) throw new Error('Identifiant d’appareil invalide.');
  await s3Delete(`keys/${credentialId}.enc`);
}

export async function listAuthorizedDevices() {
  const { devices } = await apiCall({ action: 'device-list' });
  return Array.isArray(devices) ? devices : [];
}

export async function requestEnrollToken() {
  const { enrollToken } = await apiCall({ action: 'enroll-token' });
  return enrollToken;
}

export async function enrollDeviceEntry(userEntry, enrollToken = null) {
  return apiCall({
    action: 'device-enroll',
    userEntry,
    ...(enrollToken ? { enrollToken } : {})
  });
}

export async function revokeDeviceBackend(deviceId) {
  return apiCall({ action: 'device-remove', deviceId });
}

export async function exportRawMasterKeyB64() {
  const raw = await crypto.subtle.exportKey('raw', masterKey);
  return bufToB64(raw);
}

export function exportCurrentSessionToken() {
  return sessionToken;
}

export async function importSessionFromPair(masterB64, token) {
  if (!masterB64 || !token) throw new Error('Session reçue incomplète.');
  masterKey = await crypto.subtle.importKey('raw', b64ToBuf(masterB64), { name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  sessionToken = token;
  currentCredentialId = null;
}

export const pollPairRequest = (pairId) => apiCall({ action: 'pair-poll', pairId });
export const fulfillPairRequest = (pairId, payload) => apiCall({ action: 'pair-fulfill', pairId, payload });