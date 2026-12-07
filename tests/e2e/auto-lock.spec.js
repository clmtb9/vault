import { test, expect } from '@playwright/test';
import { openPage, LEAKS } from './helpers.js';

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
  await page.click('#btn-open-settings');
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

test('envoi bloqué au verrouillage : la clé est quand même effacée après 60 s', async ({ context }) => {
  const page = await openPage(context);
  await page.addInitScript(() => { window.__hangUpload = true; });
  await page.clock.install();
  await page.goto('/index.html');
  await page.fill('#login-pin-input', '1234');
  await page.click('#btn-unlock-pin');
  await expect(page.locator('#vault-view')).toBeVisible();
  await page.setInputFiles('#file-input', { name: 'ENVOI-SECRET.txt', mimeType: 'text/plain', buffer: Buffer.from('x') });
  await page.evaluate(() => document.getElementById('btn-lock-manual').click());
  await expect(page.locator('#login-view')).toBeVisible();
  expect(await page.evaluate(() => window.__vaultStub.lockCalls)).toBe(0);
  await page.clock.runFor('01:05');
  expect(await page.evaluate(() => window.__vaultStub.lockCalls)).toBe(1);
  expect(await page.evaluate(() => document.documentElement.innerHTML)).not.toContain('ENVOI-SECRET');
});