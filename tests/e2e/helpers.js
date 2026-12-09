import { expect } from '@playwright/test';

// Remplace vault-core.js (chiffrement/réseau) par un module factice : seuls l'interface et la logique de l'application sont testées.
export const CORE_STUB = `
let unlocked = false;
window.__vaultStub = { lockCalls: 0, writes: [], calls: [], deleted: [] };
export const API_URL = '', RP_ID = 'localhost', CHUNK_SIZE = 8 * 1024 * 1024;
export const bufToB64 = () => '';
export const b64UrlToBuf = () => new Uint8Array();
export const hasLocalPinAccount = () => true;
export const isUnlocked = () => unlocked;
export function lockVaultMemory() { unlocked = false; window.__vaultStub.lockCalls++; }
export const apiCall = async (payload) => { window.__vaultStub.calls.push(payload); return (window.__apiResponses && window.__apiResponses[payload.action]) || {}; };
export const setupLocalPinAccess = async () => ({ id: 'stub-cred-id-0001', publicKey: btoa(String.fromCharCode(0xa5, 1, 2, 3, 0x26, 0x20, 1, 0x21, 0x58, 0x20, ...new Array(67).fill(7))), counter: 0 });
export const prefetchAuthChallenge = () => {};
const maybeHangUnlock = (opts) => {
  if (!window.__hangUnlock) return Promise.resolve();
  return new Promise((_, reject) => {
    const abort = () => reject(Object.assign(new Error('Opération annulée.'), { name: 'AbortError' }));
    if (opts?.signal?.aborted) return abort();
    opts?.signal?.addEventListener('abort', abort, { once: true });
  });
};
export const unlockWithLocalPin = async (_pin, _onProgress, opts) => { await maybeHangUnlock(opts); unlocked = true; };
export const unlockWithBiometrics = async (_onProgress, opts) => { await maybeHangUnlock(opts); unlocked = true; };
export const verifySensitiveAction = async () => { window.__vaultStub.reauth = (window.__vaultStub.reauth || 0) + 1; if (window.__reauthFails) throw new Error('Confirmation annulée.'); };
export const getCurrentDevice = () => ({ id: 'cur-device-0001', name: 'Test PC', kind: 'pc' });
export const changeLocalPin = async () => {};
export const deleteDeviceKey = async (id) => { window.__vaultStub.deleted.push('keys/' + id + '.enc'); };
export const listAuthorizedDevices = async () => (window.__serverDevices || null);
export const requestEnrollToken = async () => 'stub-enroll-token';
export const enrollDeviceEntry = async (entry) => { window.__vaultStub.calls.push({ action: 'device-enroll', userEntry: entry }); return { ok: true }; };
export const revokeDeviceBackend = async (id) => { window.__vaultStub.calls.push({ action: 'device-remove', deviceId: id }); return { ok: true }; };
export const registerPasskey = async () => ({});
export const bindMasterKey = async () => {};
export const readEncryptedJson = async () => JSON.parse(JSON.stringify(window.__vaultIndex));
export const writeEncryptedJson = async (key, data) => { window.__vaultStub.writes.push(JSON.parse(JSON.stringify(data))); window.__vaultIndex = JSON.parse(JSON.stringify(data)); };
export const downloadDecryptedFile = async () => (window.__fileBytes ? new Uint8Array(window.__fileBytes).buffer : new ArrayBuffer(8));
export const deleteStoredFile = async (id) => { window.__vaultStub.deleted.push(id); };
export const uploadSingleFile = async () => (window.__hangUpload ? new Promise(() => {}) : {});
export const uploadFileChunk = async () => ({});
export const deleteChunks = async () => {};
export const exportRawMasterKeyB64 = async () => window.__masterB64 || '';
export const exportCurrentSessionToken = () => 'stub-session-token';
export const importSessionFromPair = async () => { unlocked = true; };
export const pollPairRequest = async () => ({ status: 'pending' });
export const fulfillPairRequest = async () => ({ ok: true });
export const s3Delete = async (key) => { window.__vaultStub.deleted.push(key); };
export const testDeviceConnection = async () => (window.__testConnectionResult || 'ok');
`;

export const INDEX = {
  folders: [],
  people: [],
  files: [
    { id: 'f1', name: 'SECRETDOC.txt', type: 'text/plain', size: 10, tags: [], date: '01/01/2026', ocrText: 'SECRET-OCR-TEXT' },
    { id: 'n1', kind: 'note', name: 'SECRETTITLE', tags: [], date: '01/01/2026', secrets: [{ label: 'Code', value: 'SECRETVALUE', masked: false }] }
  ]
};
export const LEAKS = ['SECRETDOC', 'SECRETTITLE', 'SECRETVALUE', 'SECRET-OCR-TEXT'];

export async function openPage(context, { index = INDEX } = {}) {
  const page = await context.newPage();
  await page.route('**/vault-core.js', (route) => route.fulfill({ contentType: 'text/javascript', body: CORE_STUB }));
  await page.route('https://esm.sh/**', (route) => route.abort());
  await page.addInitScript((idx) => { window.__vaultIndex = idx; }, index);
  return page;
}

export async function unlock(page) {
  await page.goto('/index.html');
  await page.fill('#login-pin-input', '1234');
  await page.click('#btn-unlock-pin');
  await expect(page.locator('#vault-view')).toBeVisible();
}

export async function sendOtp(page, otp = {}) {
  await page.evaluate((extra) => {
    const otpData = {
      type: 'VAULT_OTP', code: '123456', institution: 'Banque Test', senderEmail: 'no-reply@banque.test',
      recipientAccount: 'moi@example.com', timestamp: Date.now(), receivedAt: Date.now(), validitySeconds: null, ...extra
    };
    const type = extra.__received ? 'VAULT_OTP_RECEIVED' : 'VAULT_OTP_OPEN';
    delete otpData.__received;
    navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { type, id: crypto.randomUUID(), otp: otpData } }));
  }, otp);
}
