import { test, expect } from '@playwright/test';
import { openPage, unlock } from './helpers.js';

const file = { name: 'courrier.txt', mimeType: 'text/plain', buffer: Buffer.from('CONTENU-IMPORT') };

test('envoi en cours : le document local peut être consulté, le voile est masqué', async ({ context }) => {
  const page = await openPage(context);
  await page.addInitScript(() => { window.__hangUpload = true; });
  await unlock(page);
  await page.setInputFiles('#file-input', file);

  await expect(page.locator('#upload-overlay')).toBeVisible();
  await page.click('#btn-upload-overlay-preview');
  await expect(page.locator('#upload-overlay')).toBeHidden();
  await expect(page.locator('#file-viewer-modal')).toBeVisible();
  await expect(page.locator('#file-viewer-content')).toContainText('CONTENU-IMPORT');

  await page.click('#btn-close-file-viewer');
  await expect(page.locator('#file-viewer-modal')).toBeHidden();
});

test('classement du nouveau document : bouton « Voir » ouvre la visionneuse', async ({ context }) => {
  const page = await openPage(context);
  await page.addInitScript(() => { window.__fileBytes = [...new TextEncoder().encode('CONTENU-COFFRE')]; });
  await unlock(page);
  await page.setInputFiles('#file-input', file);

  await expect(page.locator('#edit-file-modal')).toBeVisible({ timeout: 15000 });
  await page.getByRole('button', { name: 'Voir courrier.txt' }).click();
  await expect(page.locator('#file-viewer-content')).toContainText('CONTENU-COFFRE');
  await page.click('#btn-close-file-viewer');
  await expect(page.locator('#edit-file-modal')).toBeVisible();
});
