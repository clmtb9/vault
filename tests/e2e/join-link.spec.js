import { test, expect } from '@playwright/test';
import { openPage, unlock } from './helpers.js';

const MASTER = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1)).toString('base64');

async function generateLink(context) {
  const page = await openPage(context);
  await page.addInitScript((m) => { window.__masterB64 = m; }, MASTER);
  await unlock(page);
  await page.click('#btn-open-settings');
  await page.click('#btn-join-link');
  await expect(page.locator('#join-link-modal')).toBeVisible();
  await expect(page.locator('#join-link-code')).toHaveText(/^[2-9A-HJKMNP-Z]{5}-[2-9A-HJKMNP-Z]{5}$/);
  const link = await page.inputValue('#join-link-url');
  const code = await page.locator('#join-link-code').innerText();
  return { page, link, code };
}

test('génération : ré-authentification, lien sans clé en clair, QR, effacement au verrouillage', async ({ context }) => {
  const { page, link } = await generateLink(context);
  expect(await page.evaluate(() => window.__vaultStub.reauth)).toBe(1);
  expect(link).toContain('#join=');
  expect(link).not.toContain(MASTER.slice(0, 16));
  await expect(page.locator('#join-link-qr svg')).toBeVisible();
  await expect(page.locator('#join-link-remaining')).toContainText('expire dans');

  await page.locator('#btn-lock-manual').dispatchEvent('click');
  await expect(page.locator('#join-link-modal')).toBeHidden();
  expect(await page.inputValue('#join-link-url')).toBe('');
  await expect(page.locator('#join-link-code')).toHaveText('');
});

test('réception : ouverture du lien, mauvais code refusé, bon code préremplit la clé masquée', async ({ context }) => {
  const { link, code } = await generateLink(context);
  const page = await openPage(context);
  await page.goto(link.replace(/^https?:\/\/[^/]+/, 'http://127.0.0.1:4173'));

  await expect(page.locator('#setup-view')).toBeVisible();
  await expect(page.locator('#join-incoming')).toBeVisible();
  expect(page.url()).not.toContain('#join');

  await page.fill('#join-code-input', 'AAAAA-AAAAA');
  await page.click('#btn-join-open');
  await expect(page.locator('#join-incoming-status')).toHaveText('Code incorrect.');
  await expect(page.locator('#pc-master-key-input')).toHaveValue('');

  await page.fill('#join-code-input', code.toLowerCase());
  await page.click('#btn-join-open');
  await expect(page.locator('#join-incoming')).toBeHidden();
  await expect(page.locator('#pc-master-key-input')).toHaveValue(MASTER);
  await expect(page.locator('#pc-master-key-input')).toHaveAttribute('type', 'password');
  await expect(page.locator('#master-key-input')).toHaveValue(MASTER);
});

test('réception : lien tronqué ou expiré signalé, sans clé préremplie', async ({ context }) => {
  const page = await openPage(context);
  const forged = btoa(JSON.stringify({ v: 1, e: 1, s: 'AAAA', i: 'AAAA', c: 'AAAA' })).replace(/=+$/, '');
  await page.goto(`/index.html#join=${forged}`);
  await expect(page.locator('#join-incoming-status')).toContainText('expiré');
  await expect(page.locator('#pc-master-key-input')).toHaveValue('');
});
