import { test, expect } from '@playwright/test';
import { openPage, unlock, sendOtp } from './helpers.js';

const readClipboard = (page) => page.evaluate(() => navigator.clipboard.readText());

test.beforeEach(async ({ context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
});

test('copie sans espaces, retour visuel, effacement après 30 s', async ({ context }) => {
  const page = await openPage(context);
  await page.clock.install();
  await page.goto('/index.html');
  await sendOtp(page);
  await expect(page.locator('#otp-code')).toHaveText('123 456');
  await page.click('#btn-copy-otp');
  await expect(page.locator('#otp-status')).toHaveText('Copié ✓ — effacement dans 30 s');
  expect(await readClipboard(page)).toBe('123456');
  await page.clock.runFor('00:31');
  await expect.poll(() => readClipboard(page)).toBe('');
});

test('toucher le code le copie ; effacement = min(30 s, expiration) ; ne touche pas un autre contenu', async ({ context }) => {
  const page = await openPage(context);
  await page.clock.install();
  await page.goto('/index.html');
  await sendOtp(page, { validitySeconds: 10 });
  await page.click('#otp-code');
  await expect(page.locator('#otp-status')).toHaveText('Copié ✓ — effacement dans 10 s');
  await page.clock.runFor('00:11');
  expect(await readClipboard(page)).toBe('');

  await sendOtp(page, { code: '654321' });
  await page.click('#btn-copy-otp');
  await page.evaluate(() => navigator.clipboard.writeText('autre contenu'));
  await page.clock.runFor('00:31');
  expect(await readClipboard(page)).toBe('autre contenu');
});

test('option « fermer après la copie »', async ({ context }) => {
  const page = await openPage(context);
  await page.clock.install();
  await page.goto('/index.html');
  await sendOtp(page);
  await page.check('#otp-close-after-copy');
  await page.click('#btn-copy-otp');
  await page.clock.runFor('00:02');
  await expect(page.locator('#otp-modal')).toBeHidden();
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('vault_settings_v1')).closeOtpAfterCopy)).toBe(true);
});

test('compte à rebours : alerte sous 30 s (texte), puis « probablement expiré » avec copie encore possible', async ({ context }) => {
  const page = await openPage(context);
  await page.clock.install();
  await page.goto('/index.html');
  await sendOtp(page, { validitySeconds: 600 });
  await expect(page.locator('#otp-validity')).toBeVisible();
  await expect(page.locator('#otp-validity-label')).toHaveText('Validité indiquée par le mail');
  await expect(page.locator('#otp-countdown')).toHaveText('10:00');
  await page.clock.runFor('09:35');
  await expect(page.locator('#otp-countdown')).toHaveText('00:25');
  await expect(page.locator('#otp-expiry-text')).toHaveText('⚠ Expire dans moins de 30 s');
  await page.clock.runFor('00:30');
  await expect(page.locator('#otp-expiry-text')).toHaveText('Code probablement expiré');
  await expect(page.locator('#btn-copy-otp')).toHaveClass(/dim/);
  await expect(page.locator('#btn-copy-otp')).toBeEnabled();
  await page.click('#btn-copy-otp');
  expect(await readClipboard(page)).toBe('123456');
  // la fermeture arrête le minuteur : plus aucun intervalle de décompte actif
  await page.click('#btn-close-otp');
  await expect(page.locator('#otp-modal')).toBeHidden();
});

test('sans durée détectée : pas de décompte, seulement « Reçu il y a X min »', async ({ context }) => {
  const page = await openPage(context);
  await page.clock.install();
  await page.goto('/index.html');
  await sendOtp(page, { validitySeconds: null });
  await expect(page.locator('#otp-validity')).toBeHidden();
  await expect(page.locator('#otp-age')).toHaveText('Reçu à l’instant');
  await page.clock.runFor('03:05');
  await expect(page.locator('#otp-age')).toHaveText('Reçu il y a 3 min');
});

test('historique : en mémoire, masqué, re-masquage auto, suppression, purge au verrouillage', async ({ context }) => {
  const page = await openPage(context);
  await page.clock.install();
  await unlock(page);
  await sendOtp(page, { code: '111111', validitySeconds: 600 });
  await page.click('#btn-close-otp');
  await sendOtp(page, { code: '111111', validitySeconds: 600 }); // doublon < 60 s
  await page.click('#btn-close-otp');
  await sendOtp(page, { code: '222222', institution: 'Autre', __received: true }); // reçu sans ouvrir la modale
  await expect(page.locator('#otp-modal')).toBeHidden();
  await page.click('#btn-otp-history');
  const items = page.locator('.otp-history-item');
  await expect(items).toHaveCount(2);
  await expect(page.locator('#otp-history-list')).not.toContainText('111111');
  await expect(items.filter({ hasText: 'Banque Test' })).toContainText('✔ Valide');
  await expect(items.filter({ hasText: 'Autre' })).toContainText('Durée de validité inconnue');

  const bank = items.filter({ hasText: 'Banque Test' });
  await bank.getByRole('button', { name: 'Afficher' }).click();
  await expect(bank).toContainText('111 111');
  await page.clock.runFor('00:31');
  await expect(bank).not.toContainText('111 111');

  await bank.getByRole('button', { name: 'Copier' }).click();
  expect(await readClipboard(page)).toBe('111111');
  await bank.getByRole('button', { name: 'Supprimer' }).click();
  await expect(items).toHaveCount(1);

  expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain('222222');
  await page.click('#btn-close-otp-history');
  await page.click('#btn-lock-manual');
  await expect(page.locator('#login-view')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.innerHTML)).not.toContain('222222');
  await unlock(page);
  await page.click('#btn-otp-history');
  await expect(page.locator('.otp-history-item')).toHaveCount(0);
});

test('historique : un code reçu application fermée (notification en attente) est ajouté à l’ouverture', async ({ context }) => {
  const page = await openPage(context);
  await page.addInitScript(() => {
    const otp = {
      type: 'VAULT_OTP', code: '125658', institution: 'Banque Test', senderEmail: 'no-reply@banque.test',
      recipientAccount: 'moi@example.com', timestamp: Date.now(), receivedAt: Date.now(), validitySeconds: 420
    };
    navigator.serviceWorker.getRegistration = async () => ({ getNotifications: async () => [{ data: otp }, { data: { type: 'VAULT_TEST' } }] });
  });
  await unlock(page);
  await page.click('#btn-otp-history');
  const items = page.locator('.otp-history-item');
  await expect(items).toHaveCount(1);
  await expect(items).toContainText('Banque Test');
  await expect(items).toContainText('✔ Valide');
  await page.click('#btn-close-otp-history');
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.click('#btn-otp-history');
  await expect(items).toHaveCount(1);
});

test('historique désactivé : rien n’est conservé', async ({ context }) => {
  const page = await openPage(context);
  await unlock(page);
  await page.click('#btn-otp-history');
  await page.selectOption('#otp-history-retention', '0');
  await page.click('#btn-close-otp-history');
  await sendOtp(page, { code: '333333' });
  await page.click('#btn-close-otp');
  await page.click('#btn-otp-history');
  await expect(page.locator('.otp-history-item')).toHaveCount(0);
  await expect(page.locator('#otp-history-list')).toContainText('Historique désactivé');
});
