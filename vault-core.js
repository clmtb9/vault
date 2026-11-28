export const API_URL = 'https://vaultns4fnm0pvd-vault-auth.functions.fnc.fr-par.scw.cloud';
export const RP_ID = 'clmtb9.github.io';

let sessionToken = null;
let masterKey = null;
let webauthnLib = null;

export async function getWebAuthn() {
  if (!webauthnLib) {
    webauthnLib = await import('https://esm.sh/@simplewebauthn/browser@10.0.0');
  }
  return webauthnLib;
}

export const bufToB64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
export const bufToB64Url = (buf) => bufToB64(buf).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const b64ToBuf = (b64) => Uint8Array.from(atob(b64), c => c.charCodeAt(0));

export function isUnlocked() {
  return Boolean(sessionToken && masterKey);
}

export function lockVaultMemory() {
  sessionToken = null;
  masterKey = null;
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

export async function apiCall(payload) {
  const res = await fetch(API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {})
    },
    body: JSON.stringify(payload)
  });
  if (!res.ok) throw new Error((await res.json()).error || 'Erreur serveur');
  return res.json();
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

// Déverrouillage complet du coffre
export async function unlockWithBiometrics(onProgress) {
  onProgress('1/5 Demande de défi...');
  const { startAuthentication } = await getWebAuthn();
  const { options, challengeToken } = await apiCall({ action: 'auth-challenge' });

  onProgress('2/5 Attente empreinte...');
  options.extensions = { prf: { eval: { first: new TextEncoder().encode('coffre-master-wrap') } } };
  const credential = await startAuthentication(options);
  const prfResult = credential.clientExtensionResults?.prf?.results?.first;
  if (!prfResult) throw new Error('Votre navigateur ne supporte pas WebAuthn PRF.');

  onProgress('3/5 Vérification serveur...');
  const authRes = await apiCall({ action: 'auth-verify', challengeToken, credential });
  sessionToken = authRes.sessionToken;

  onProgress('4/5 Récupération Clé Maître...');
  const wrappingKey = await deriveWrappingKey(prfResult);
  const wrappedMasterBuf = await s3Download(`keys/${credential.id}.enc`);
  if (!wrappedMasterBuf) throw new Error('Clé Maître introuvable pour cet appareil.');

  onProgress('5/5 Déchiffrement...');
  const rawMasterKey = await decryptData(wrappingKey, wrappedMasterBuf);
  masterKey = await crypto.subtle.importKey('raw', rawMasterKey, { name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
}

// Vérification biométrique ponctuelle (pour suppression sensible)
export async function verifyBiometricAction() {
  const { startAuthentication } = await getWebAuthn();
  const { options, challengeToken } = await apiCall({ action: 'auth-challenge' });
  const credential = await startAuthentication(options);
  const authRes = await apiCall({ action: 'auth-verify', challengeToken, credential });
  if (!authRes.sessionToken) throw new Error('Authentification biométrique refusée.');
  sessionToken = authRes.sessionToken;
}

// Enrôlement nouvel appareil
export async function registerPasskey(username) {
  const { startRegistration } = await getWebAuthn();
  const challenge = bufToB64Url(crypto.getRandomValues(new Uint8Array(32)));
  const reg = await startRegistration({
    challenge,
    rp: { name: 'Vault Clmtb9', id: RP_ID },
    user: { id: bufToB64Url(crypto.getRandomValues(new Uint8Array(16))), name: username, displayName: username },
    pubKeyCredParams: [{ alg: -7, type: 'public-key' }],
    authenticatorSelection: {
      authenticatorAttachment: 'platform',
      userVerification: 'required',
      residentKey: 'required'
    },
    extensions: { prf: {} }
  });
  const { userEntry } = await apiCall({ action: 'reg-verify', challenge, credential: reg });
  return userEntry;
}

// Liaison Clé Maître
export async function bindMasterKey(masterB64, onProgress) {
  onProgress('1/5 Demande de défi...');
  const { startAuthentication } = await getWebAuthn();
  const { options, challengeToken } = await apiCall({ action: 'auth-challenge' });

  onProgress('2/5 Attente empreinte...');
  options.extensions = { prf: { eval: { first: new TextEncoder().encode('coffre-master-wrap') } } };
  const credential = await startAuthentication(options);
  const prfOutput = credential.clientExtensionResults?.prf?.results?.first;
  if (!prfOutput) throw new Error('Extension PRF absente.');

  onProgress('3/5 Vérification serveur...');
  const authRes = await apiCall({ action: 'auth-verify', challengeToken, credential });
  sessionToken = authRes.sessionToken;

  onProgress('4/5 Chiffrement Clé Maître...');
  const wrappingKey = await deriveWrappingKey(prfOutput);
  const wrappedMaster = await encryptData(wrappingKey, b64ToBuf(masterB64));

  onProgress('5/5 Envoi vers S3...');
  await s3Upload(`keys/${credential.id}.enc`, wrappedMaster);
}

// Opérations haut niveau sur le coffre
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

export async function downloadDecryptedFile(fileId) {
  const enc = await s3Download(`files/${fileId}.enc`);
  if (!enc) throw new Error('Fichier introuvable.');
  return decryptData(masterKey, enc);
}

export async function exportRawMasterKeyB64() {
  const raw = await crypto.subtle.exportKey('raw', masterKey);
  return bufToB64(raw);
}
