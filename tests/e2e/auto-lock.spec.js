import { test, expect } from '@playwright/test';

// Remplace vault-core.js (chiffrement/réseau) par un module factice : seuls l'interface et le verrouillage sont testés.
const CORE_STUB = `
let unlocked = false;
window.__vaultStub = { lockCalls: 0, writes: 0 };
export const API_URL = '', RP_ID = 'localhost', CHUNK_SIZE = 8 * 1024 * 1024;
export const bufToB64 = () => '';
export const b64UrlToBuf = () => new Uint8Array();
export const hasLocalPinAccount = () => true;
export const isUnlocked = () => unlocked;
export function lockVaultMemory() { unlocked = false; window.__vaultStub.lockCalls++; }
export const apiCall = async () => ({});
export const setupLocalPinAccess = async () => {};
export const unlockWithLocalPin = async () => { unlocked = true; };
export const unlockWithBiometrics = async () => { unlocked = true; };
export const verifySensitiveAction = async () => {};
export const registerPasskey = async () => ({});
export const bindMasterKey = async () => {};
export const readEncryptedJson = async () => window.__vaultIndex;
export const writeEncryptedJson = async () => { window.__vaultStub.writes++; };
export const downloadDecryptedFile = async () => new ArrayBuffer(8);
export const deleteStoredFile = async () => {};
export const uploadSingleFile = async () => ({});
export const uploadFileChunk = async () => ({});
export const deleteChunks = async () => {};
export const exportRawMasterKeyB64 = async () => '';
`;

const INDEX = {
  folders: [],
  people: [],
  files: [
    { id: 'f1', name: 'SECRETDOC.txt', type: 'text/plain', size: 10, tags: [], date: '01/01/2026', ocrText: 'SECRET-OCR-TEXT' },
    { id: 'n1', kind: 'note', name: 'SECRETTITLE', tags: [], date: '01/01/2026', secrets: [{ label: 'Code', value: 'SECRETVALUE', masked: false }] }
  ]
};
const LEAKS = ['SECRETDOC', 'SECRETTITLE', 'SECRETVALUE', 'SECRET-OCR-TEXT'];

async function openPage(context) {
  const page = await context.newPage();
  await page.route('**/vault-core.js', (route) => route.fulfill({ contentType: 'text/javascript', body: CORE_STUB }));
  await page.route('https://esm.sh/**', (route) => route.abort());
  await page.addInitScript((index) => { window.__vaultIndex = index; }, INDEX);
  return page;
}

async function unlockAndExposeSecrets(page) {
  await page.goto('/index.html');
  await page.fill('#login-pin-input', '1234');
  await page.click('#btn-unlock-pin');
  await expect(page.locator('#vault-view')).toBeVisible();
  await page.fill('#search-input', 'SECRET-OCR');
  await expect(page.getByText('SECRETDOC.txt').first()).toBeVisible();
  await page.fill('#search-input', '');
  await page.getByText('SECRETTITLE').first().click();
  await expect(page.locator('#view-note-modal')).toBeVisible();
  await expect(page.locator('#view-note-secrets')).toContainText('SECRETVALUE');
}

async function expectNothingLeft(page) {
  await expect(page.locator('#login-view')).toBeVisible();
  await expect(page.locator('#vault-view')).toBeHidden();
  const html = await page.evaluate(() => document.documentElement.innerHTML);
  for (const leak of LEAKS) expect(html).not.toContain(leak);
  expect(await page.evaluate(() => document.querySelectorAll('canvas, video, audio, img[src^="blob:"]').length)).toBe(0);
  expect(await page.evaluate(() => window.__vaultStub.lockCalls)).toBeGreaterThanOrEqual(1);
}

test('verrouille après 2 min d’inactivité et ne laisse aucune donnée en clair', async ({ context }) => {
  const page = await openPage(context);
  await page.clock.install();
  await unlockAndExposeSecrets(page);
  await page.clock.runFor('02:05');
  await expectNothingLeft(page);
  await expect(page.locator('#login-status')).toContainText('inactivité');
});

test('toast « Rester » : prévient 10 s avant et prolonge la session', async ({ context }) => {
  const page = await openPage(context);
  await page.clock.install();
  await page.goto('/index.html');
  await page.fill('#login-pin-input', '1234');
  await page.click('#btn-unlock-pin');
  await expect(page.locator('#vault-view')).toBeVisible();
  await page.clock.runFor('01:52');
  await expect(page.locator('#autolock-toast')).toBeVisible();
  await page.click('#btn-autolock-stay');
  await expect(page.locator('#autolock-toast')).toBeHidden();
  await page.clock.runFor('00:30');
  await expect(page.locator('#vault-view')).toBeVisible();
});

test('retour d’arrière-plan après le délai : verrouillé avant réaffichage', async ({ context }) => {
  const page = await openPage(context);
  await page.clock.install();
  await unlockAndExposeSecrets(page);
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(page.locator('#privacy-cover')).toBeVisible();
  await page.clock.fastForward('03:00');
  const state = await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
    return {
      loginVisible: !document.getElementById('login-view').classList.contains('hidden'),
      vaultHidden: document.getElementById('vault-view').classList.contains('hidden'),
      coverHidden: document.getElementById('privacy-cover').classList.contains('hidden')
    };
  });
  expect(state).toEqual({ loginVisible: true, vaultHidden: true, coverHidden: true });
  await expectNothingLeft(page);
});

test('option « dès l’arrière-plan » verrouille immédiatement', async ({ context }) => {
  const page = await openPage(context);
  await page.goto('/index.html');
  await page.fill('#login-pin-input', '1234');
  await page.click('#btn-unlock-pin');
  await expect(page.locator('#vault-view')).toBeVisible();
  await page.click('#lock-settings summary');
  await page.selectOption('#auto-lock-select', '0');
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(page.locator('#login-view')).toBeVisible();
  await expect(page.locator('#login-status')).toContainText('arrière-plan');
});

test('le verrouillage d’un onglet verrouille les autres', async ({ context }) => {
  const a = await openPage(context);
  const b = await openPage(context);
  for (const page of [a, b]) {
    await page.goto('/index.html');
    await page.fill('#login-pin-input', '1234');
    await page.click('#btn-unlock-pin');
    await expect(page.locator('#vault-view')).toBeVisible();
  }
  await a.click('#btn-lock-manual');
  await expect(b.locator('#login-view')).toBeVisible();
  await expect(b.locator('#login-status')).toContainText('autre onglet');
});
