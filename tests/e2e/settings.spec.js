import { test, expect } from '@playwright/test';
import { openPage, unlock, INDEX } from './helpers.js';

const index = {
  ...INDEX,
  files: [
    ...INDEX.files,
    { id: 'p1', name: 'Scan.pdf', type: 'application/pdf', size: 3_000_000, tags: [], date: '01/01/2026', ocrText: 'texte', ocrPages: { done: 5, total: 42 } },
    { id: 'p2', name: 'Jamais.png', type: 'image/png', size: 4_000, tags: [], date: '01/01/2026' }
  ],
  devices: [{ id: 'mob-device-0002', name: 'Pixel', kind: 'mobile', fingerprint: 'AAAA-BBBB', addedAt: 1, lastAccess: 2 }]
};

async function openSettings(page) {
  await unlock(page);
  await page.click('#btn-open-settings');
  await expect(page.locator('#settings-modal')).toBeVisible();
}

const lastWrite = (page) => page.evaluate(() => window.__vaultStub.writes.at(-1));

test('écran unique : sections, badges appareil / partagé, statistiques', async ({ context }) => {
  const page = await openPage(context, { index });
  await openSettings(page);
  for (const title of ['Sécurité', 'Notifications', 'Indexation et OCR', 'Stockage', 'Synchronisation', 'À propos']) {
    await expect(page.getByRole('heading', { name: title })).toBeVisible();
  }
  await expect(page.locator('.badge-device').first()).toBeVisible();
  await expect(page.locator('.badge-shared').first()).toBeVisible();
  await expect(page.locator('#settings-body')).toContainText('5/42 pages');
  await expect(page.locator('#settings-body')).toContainText('Scan.pdf');
  await expect(page.locator('#settings-body')).toContainText('Jamais indexés');
  await expect(page.locator('#settings-body')).toContainText('Dernière synchronisation');
});

test('baisse de sécurité : ré-authentification exigée ; renforcement libre', async ({ context }) => {
  const page = await openPage(context, { index });
  await openSettings(page);
  await page.selectOption('#auto-lock-select', '30000');
  expect(await page.evaluate(() => window.__vaultStub.reauth || 0)).toBe(0);
  await page.selectOption('#auto-lock-select', '900000');
  expect(await page.evaluate(() => window.__vaultStub.reauth)).toBe(1);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('vault_settings_v1')).autoLockMs)).toBe(900000);

  await page.evaluate(() => { window.__reauthFails = true; });
  await page.selectOption('#clipboard-select', '120000');
  await expect(page.locator('#settings-security-status')).toContainText('Modification annulée');
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('vault_settings_v1')).clipboardClearMs ?? 30000)).toBe(30000);
  await expect(page.locator('#clipboard-select')).toHaveValue('30000');
});

test('rappels partagés enregistrés dans l’index chiffré et rechargés', async ({ context }) => {
  const page = await openPage(context, { index });
  await openSettings(page);
  await page.uncheck('#reminder-d7');
  await expect.poll(async () => (await lastWrite(page))?.settings?.reminders).toEqual({ d30: true, d7: false, d1: true });
  await page.click('#btn-sync-now');
  await expect(page.locator('#reminder-d7')).not.toBeChecked();
});

test('export de l’index sans secrets, avec ré-authentification', async ({ context }) => {
  const page = await openPage(context, { index });
  await openSettings(page);
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#btn-export-index')]);
  const content = await (await import('node:fs/promises')).readFile(await download.path(), 'utf8');
  expect(content).toContain('SECRETTITLE');
  expect(content).not.toContain('SECRETVALUE');
  expect(content).not.toContain('SECRET-OCR-TEXT');
  expect(await page.evaluate(() => window.__vaultStub.reauth)).toBe(1);
});

test('test des notifications : reçu sur cet appareil', async ({ context }) => {
  const page = await openPage(context, { index });
  await page.addInitScript(() => { window.__apiResponses = { 'push-test': { sent: 1 } }; });
  await openSettings(page);
  await page.click('#btn-push-test');
  await page.evaluate(() => navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { type: 'VAULT_PUSH_TEST_OK', sentAt: Date.now() } })));
  await expect(page.locator('#settings-body')).toContainText('reçu sur cet appareil ✓');
});

test('appareils : enregistrement au déverrouillage, révocation avec instructions', async ({ context }) => {
  const page = await openPage(context, { index });
  await openSettings(page);
  await expect.poll(async () => (await lastWrite(page))?.devices?.map((d) => d.id)).toContain('cur-device-0001');
  await page.click('#btn-open-devices');
  const items = page.locator('#devices-list .otp-history-item');
  await expect(items).toHaveCount(2);
  await expect(items.filter({ hasText: 'cet appareil' }).getByRole('button', { name: 'Révoquer' })).toBeDisabled();
  page.once('dialog', (dialog) => dialog.accept());
  await items.filter({ hasText: 'Pixel' }).getByRole('button', { name: 'Révoquer' }).click();
  await expect(page.locator('#devices-revoke-result')).toContainText('révoqué et retiré du serveur');
  await expect(items).toHaveCount(1);
  expect(await page.evaluate(() => window.__vaultStub.deleted)).toContain('keys/mob-device-0002.enc');
  expect((await lastWrite(page)).devices.map((d) => d.id)).toEqual(['cur-device-0001']);
});

test('assistant d’ajout d’appareil : entrée exacte, validation, empreinte, QR, copie, test de connexion', async ({ context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const page = await openPage(context, { index });
  await page.goto('/index.html');
  await page.click('#btn-show-setup');
  await page.fill('#pc-master-key-input', 'MASTERKEY-SECRET');
  await page.fill('#pc-device-name', 'PC salon');
  await page.fill('#pc-pin-input', '4321');
  await page.click('#btn-setup-pc-pin');
  await expect(page.locator('#pc-setup-output')).toBeVisible();
  const json = await page.inputValue('#pc-public-key-json');
  expect(Object.keys(JSON.parse(json))).toEqual(['id', 'publicKey', 'counter']);
  await expect(page.locator('#pc-entry-validation')).toContainText('✔ Forme valide');
  await expect(page.locator('#pc-fingerprint')).toHaveText(/^[0-9A-F]{4}-[0-9A-F]{4}$/);
  await expect(page.locator('#pc-qr svg')).toBeVisible();
  expect(await page.inputValue('#pc-master-key-input')).toBe('');
  expect(await page.evaluate(() => document.body.innerText)).not.toContain('MASTERKEY-SECRET');
  await page.click('#btn-copy-user-entry');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(json);

  await page.click('#btn-test-connection');
  await expect(page.locator('#pc-test-result')).toContainText('✔ Connexion OK');
  await page.evaluate(() => { window.__testConnectionResult = 'unknown-device'; });
  await page.click('#btn-test-connection');
  await expect(page.locator('#pc-test-result')).toContainText('Appareil inconnu');
});

test('le verrouillage retire les réglages du DOM', async ({ context }) => {
  const page = await openPage(context, { index });
  await openSettings(page);
  await expect(page.locator('#settings-body')).toContainText('Scan.pdf');
  await page.evaluate(() => document.getElementById('btn-lock-manual').click());
  await expect(page.locator('#login-view')).toBeVisible();
  const html = await page.evaluate(() => document.documentElement.innerHTML);
  expect(html).not.toContain('Scan.pdf');
  expect(html).not.toContain('Jamais.png');
});
