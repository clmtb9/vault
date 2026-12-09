import { test, expect } from '@playwright/test';
import { openPage } from './helpers.js';

test('annule un déverrouillage bloqué et permet de réessayer', async ({ context }) => {
  const page = await openPage(context);
  await page.addInitScript(() => { window.__hangUnlock = true; });
  await page.goto('/index.html');
  await page.fill('#login-pin-input', '1234');
  await page.click('#btn-unlock-pin');

  await expect(page.locator('#loading-overlay')).toBeVisible();
  await expect(page.locator('#btn-loading-overlay-cancel')).toBeVisible();

  await page.click('#btn-loading-overlay-cancel');
  await expect(page.locator('#loading-overlay')).toBeHidden();
  await expect(page.locator('#login-status')).toContainText('Déverrouillage annulé.');

  await page.evaluate(() => { window.__hangUnlock = false; });
  await page.click('#btn-unlock-pin');
  await expect(page.locator('#vault-view')).toBeVisible();
  await expect(page.locator('#loading-overlay')).toBeHidden();
});
