import { test, expect } from '@playwright/test';
import { PDFDocument, PDFRawStream, decodePDFRawStream } from 'pdf-lib';
import { openPage, unlock, INDEX } from './helpers.js';

async function buildPdf(count) {
  const doc = await PDFDocument.create();
  doc.setTitle('Titre secret');
  doc.setAuthor('Auteur secret');
  for (let i = 1; i <= count; i++) {
    const page = doc.addPage([100 + i, 160]);
    page.drawText(`Page ${i} CONFIDENTIEL`, { x: 5, y: 80, size: 8 });
  }
  return [...(await doc.save())];
}

const index = {
  ...INDEX,
  files: [...INDEX.files, { id: 'pdf1', name: 'Contrat.pdf', type: 'application/pdf', size: 5000, tags: [], date: '01/01/2026' }]
};

async function openShare(page, bytes) {
  await page.addInitScript((b) => {
    window.__fileBytes = b;
    window.__shared = null;
    navigator.canShare = () => true;
    navigator.share = async (data) => {
      window.__shared = { name: data.files[0].name, bytes: [...new Uint8Array(await data.files[0].arrayBuffer())] };
    };
  }, bytes);
  await unlock(page);
  await page.getByText('Contrat.pdf', { exact: true }).first().click();
  await expect(page.locator('#open-modal')).toBeVisible();
  await expect(page.locator('#preview-container canvas')).toBeVisible({ timeout: 15000 });
  await page.click('#preview-container');
  await expect(page.locator('#file-viewer-modal')).toBeVisible();
  await page.getByRole('button', { name: 'Partager des pages de ce PDF' }).click();
  await expect(page.locator('#pdf-share-modal')).toBeVisible();
}

async function acknowledge(page) {
  await expect(page.locator('#btn-pdf-share-prepare')).toBeDisabled();
  await page.click('#btn-pdf-share-ack');
  await expect(page.locator('#btn-pdf-share-prepare')).toBeEnabled();
}

async function sharedDoc(page) {
  const shared = await page.evaluate(() => window.__shared);
  return { name: shared.name, doc: await PDFDocument.load(Uint8Array.from(shared.bytes), { updateMetadata: false }), bytes: Buffer.from(shared.bytes) };
}

test('pages non contiguës : saisie, cases, ordre, nom, métadonnées effacées, rappel au premier usage', async ({ context }) => {
  const page = await openPage(context, { index });
  await openShare(page, await buildPdf(12));
  await expect(page.locator('#pdf-share-notice')).toBeVisible();
  await acknowledge(page);

  await page.fill('#pdf-share-range', '1-3, 5, 8');
  await expect(page.locator('#pdf-share-count')).toHaveText('5 pages sélectionnées sur 12');
  await expect(page.getByRole('checkbox', { name: 'Page 5' })).toBeChecked();
  await expect(page.getByRole('checkbox', { name: 'Page 4' })).not.toBeChecked();
  await page.getByRole('checkbox', { name: 'Page 12' }).check();
  await expect(page.locator('#pdf-share-range')).toHaveValue('1-3, 5, 8, 12');
  await page.getByRole('checkbox', { name: 'Page 12' }).uncheck();

  await page.click('#btn-pdf-share-prepare');
  await expect(page.locator('#pdf-share-status')).toContainText('Prêt : Contrat_p1-3+5+8.pdf');
  await expect(page.locator('#pdf-share-status')).toContainText('5 pages');
  await page.click('#btn-pdf-share-send');
  await expect(page.locator('#pdf-share-status')).toContainText('Partagé.');
  const { name, doc } = await sharedDoc(page);
  expect(name).toBe('Contrat_p1-3+5+8.pdf');
  expect(doc.getPages().map((p) => p.getSize().width)).toEqual([101, 102, 103, 105, 108]);
  expect(doc.getTitle()).toBeUndefined();
  expect(doc.getAuthor()).toBeUndefined();
});

test('page courante, sélection modifiée invalide la préparation, rappel non répété', async ({ context }) => {
  const page = await openPage(context, { index });
  await openShare(page, await buildPdf(4));
  await acknowledge(page);
  await page.click('#btn-pdf-share-current');
  await expect(page.locator('#pdf-share-range')).toHaveValue('1');
  await page.click('#btn-pdf-share-prepare');
  await expect(page.locator('#btn-pdf-share-send')).toBeEnabled();
  await page.getByRole('checkbox', { name: 'Page 2' }).check();
  await expect(page.locator('#btn-pdf-share-send')).toBeDisabled();
  await expect(page.locator('#pdf-share-status')).toContainText('préparez à nouveau');
  expect(await page.evaluate(() => localStorage.getItem('vault_share_notice_v1'))).toBe('1');
});

test('aplatir en images : plus de texte d’origine, pages conservées', async ({ context }) => {
  const page = await openPage(context, { index });
  await openShare(page, await buildPdf(3));
  await acknowledge(page);
  await page.fill('#pdf-share-range', '2-3');
  await page.check('#pdf-share-flatten');
  await page.click('#btn-pdf-share-prepare');
  await expect(page.locator('#pdf-share-status')).toContainText('Prêt : Contrat_p2-3.pdf', { timeout: 20000 });
  await page.click('#btn-pdf-share-send');
  await expect(page.locator('#pdf-share-status')).toContainText('Partagé.');
  const { doc, bytes } = await sharedDoc(page);
  expect(doc.getPageCount()).toBe(2);
  expect(bytes.includes('DCTDecode')).toBe(true);
  expect(bytes.includes('CONFIDENTIEL')).toBe(false);
  expect(bytes.includes('/Font')).toBe(false);
});

test('filigrane « Copie pour… » appliqué', async ({ context }) => {
  const page = await openPage(context, { index });
  await openShare(page, await buildPdf(2));
  await acknowledge(page);
  await page.fill('#pdf-share-range', '1');
  await page.check('#pdf-share-watermark');
  await page.fill('#pdf-share-recipient', 'la banque');
  await page.click('#btn-pdf-share-prepare');
  await expect(page.locator('#pdf-share-status')).toContainText('Prêt');
  await page.click('#btn-pdf-share-send');
  await expect(page.locator('#pdf-share-status')).toContainText('Partagé.');
  const { doc } = await sharedDoc(page);
  expect(doc.getPageCount()).toBe(1);
  // le texte du filigrane est écrit en hexadécimal dans le flux de contenu de la page
  const decoded = [];
  for (const [, object] of doc.context.enumerateIndirectObjects()) {
    if (object instanceof PDFRawStream) decoded.push(Buffer.from(decodePDFRawStream(object).decode()).toString('latin1'));
  }
  expect(decoded.join('\n').toUpperCase()).toContain('436F706965' + '20706F7572' + '20' + '6C61' + '2062616E71756'); // « Copie pour la banq… »
});

test('repli en téléchargement quand le partage de fichiers n’est pas pris en charge', async ({ context }) => {
  const page = await openPage(context, { index });
  await openShare(page, await buildPdf(2));
  await page.evaluate(() => { navigator.canShare = () => false; });
  await acknowledge(page);
  await page.fill('#pdf-share-range', '2');
  await page.click('#btn-pdf-share-prepare');
  await expect(page.locator('#btn-pdf-share-send')).toBeEnabled();
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#btn-pdf-share-send')]);
  expect(download.suggestedFilename()).toBe('Contrat_p2.pdf');
  await expect(page.locator('#pdf-share-status')).toContainText('téléchargé');
});

test('mémoire insuffisante : message clair', async ({ context }) => {
  const page = await openPage(context, { index });
  await openShare(page, await buildPdf(2));
  await acknowledge(page);
  await page.fill('#pdf-share-range', '1');
  await page.evaluate(() => { window.Worker = class { constructor() { throw new RangeError('Array buffer allocation failed'); } }; });
  await page.click('#btn-pdf-share-prepare');
  await expect(page.locator('#pdf-share-status')).toContainText('Mémoire insuffisante');
});

test('enregistrer aussi dans le coffre : copie liée à l’original', async ({ context }) => {
  const page = await openPage(context, { index });
  await openShare(page, await buildPdf(3));
  await acknowledge(page);
  await page.fill('#pdf-share-range', '1-2');
  await page.check('#pdf-share-save');
  await page.click('#btn-pdf-share-prepare');
  await expect(page.locator('#pdf-share-status')).toContainText('Prêt');
  await page.click('#btn-pdf-share-send');
  await expect(page.locator('#pdf-share-status')).toContainText('Copie enregistrée dans le coffre', { timeout: 20000 });
  const write = await page.evaluate(() => window.__vaultStub.writes.at(-1));
  const copy = write.files.find((f) => f.name === 'Contrat_p1-2.pdf');
  expect(copy).toBeTruthy();
  expect(write.links.some((l) => [l.a, l.b].sort().join() === ['pdf1', copy.id].sort().join())).toBe(true);
});

test('PDF de 200 pages : miniatures à la demande, tout sélectionner, génération', async ({ context }) => {
  const page = await openPage(context, { index });
  await openShare(page, await buildPdf(200));
  await acknowledge(page);
  await expect.poll(() => page.locator('#pdf-share-thumbs canvas').count()).toBeGreaterThan(0);
  expect(await page.locator('#pdf-share-thumbs canvas').count()).toBeLessThan(120);
  await page.click('#btn-pdf-share-all');
  await expect(page.locator('#pdf-share-count')).toHaveText('200 pages sélectionnées sur 200');
  await page.click('#btn-pdf-share-prepare');
  await expect(page.locator('#pdf-share-status')).toContainText('200 pages', { timeout: 30000 });
  await page.click('#btn-pdf-share-send');
  await expect(page.locator('#pdf-share-status')).toContainText('Partagé.');
  expect((await sharedDoc(page)).doc.getPageCount()).toBe(200);
});

test('le verrouillage ferme et vide le partage de pages', async ({ context }) => {
  const page = await openPage(context, { index });
  await openShare(page, await buildPdf(3));
  await page.fill('#pdf-share-range', '1');
  await page.evaluate(() => document.getElementById('btn-lock-manual').click());
  await expect(page.locator('#login-view')).toBeVisible();
  expect(await page.evaluate(() => document.getElementById('pdf-share-thumbs').children.length)).toBe(0);
  expect(await page.inputValue('#pdf-share-range')).toBe('');
  expect(await page.evaluate(() => document.querySelectorAll('canvas').length)).toBe(0);
});
