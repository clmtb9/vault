import { test, expect } from '@playwright/test';
import { openPage, unlock, INDEX } from './helpers.js';

const index = {
  ...INDEX,
  files: [
    ...INDEX.files,
    { id: 'n2', kind: 'note', name: 'Compte MAIF', tags: [], date: '01/01/2026', secrets: [{ label: 'Identifiant', value: 'CODE-INTERDIT-DANS-LES-PASTILLES', masked: true }] }
  ]
};
const lastWrite = (page) => page.evaluate(() => window.__vaultStub.writes.at(-1));

async function openNote(page, title) {
  await page.getByText(title, { exact: true }).first().click();
  await expect(page.locator('#view-note-modal')).toBeVisible();
}

test('lier deux éléments : pastille icône + nom, sans champ secret, lien non orienté', async ({ context }) => {
  const page = await openPage(context, { index });
  await unlock(page);
  await openNote(page, 'SECRETTITLE');
  await expect(page.locator('#view-note-linked')).toContainText('Aucun élément lié');
  await page.getByRole('button', { name: '🔗 Lier à…' }).click();
  const options = page.locator('#link-picker-list button');
  await expect(options).toHaveCount(2); // ni lui-même
  await page.fill('#link-picker-search', 'maif');
  await expect(options).toHaveCount(1);
  await page.selectOption('#link-picker-kind', 'credentialsFor');
  await options.first().click();

  const chip = page.locator('#view-note-linked .link-chip');
  await expect(chip).toHaveCount(1);
  await expect(chip).toContainText('Compte MAIF');
  await expect(chip).toContainText('Identifiants');
  await expect(page.locator('#view-note-linked')).not.toContainText('CODE-INTERDIT');
  const links = (await lastWrite(page)).links;
  expect(links).toHaveLength(1);
  expect(links[0]).toMatchObject({ kind: 'credentialsFor' });
  expect([links[0].a, links[0].b].sort()).toEqual(['n1', 'n2']);

  // doublon impossible : l'élément déjà lié n'est plus proposé
  await page.getByRole('button', { name: '🔗 Lier à…' }).click();
  await expect(page.locator('#link-picker-list button')).toHaveCount(1);
  await page.click('#btn-close-link-picker');

  // navigation avec pile de retour, lien visible des deux côtés (A-B = B-A)
  await chip.getByRole('button', { name: /Ouvrir Compte MAIF/ }).click();
  await expect(page.locator('#view-note-modal .dl-banner-title')).toHaveText('Compte MAIF');
  await expect(page.locator('#view-note-linked .link-chip')).toContainText('SECRETTITLE');
  await page.getByRole('button', { name: '← Retour' }).click();
  await expect(page.locator('#view-note-modal .dl-banner-title')).toHaveText('SECRETTITLE');
});

test('document ↔ fiche, retrait d’un lien, filtre par type dans le sélecteur', async ({ context }) => {
  const page = await openPage(context, { index });
  await unlock(page);
  await openNote(page, 'SECRETTITLE');
  await page.getByRole('button', { name: '🔗 Lier à…' }).click();
  await page.selectOption('#link-picker-type', 'notes');
  await expect(page.locator('#link-picker-list button')).toHaveCount(1);
  await page.selectOption('#link-picker-type', 'all');
  await page.locator('#link-picker-list button', { hasText: 'SECRETDOC.txt' }).click();
  await expect(page.locator('#view-note-linked .link-chip')).toContainText('SECRETDOC.txt');
  await page.getByRole('button', { name: /Retirer le lien/ }).click();
  await expect(page.locator('#view-note-linked .link-chip')).toHaveCount(0);
  expect((await lastWrite(page)).links).toEqual([]);
});

test('suppression d’un élément lié : avertissement puis suppression des arêtes', async ({ context }) => {
  const withLink = { ...index, links: [{ id: 'l1', a: 'n1', b: 'n2', kind: 'relatedTo', createdAt: 1 }] };
  const page = await openPage(context, { index: withLink });
  await unlock(page);
  await openNote(page, 'Compte MAIF');
  let message = '';
  page.on('dialog', (dialog) => { message = dialog.message(); dialog.accept(); });
  await page.click('#btn-delete-from-view-note');
  await expect.poll(async () => (await lastWrite(page))?.files.map((f) => f.id)).not.toContain('n2');
  expect(message).toContain('lié à 1 élément');
  expect((await lastWrite(page)).links).toEqual([]);
});

test('outil d’intégrité : liens orphelins comptés puis retirés', async ({ context }) => {
  const orphaned = { ...index, links: [{ id: 'l1', a: 'n1', b: 'n2', kind: 'relatedTo', createdAt: 1 }, { id: 'l2', a: 'n1', b: 'disparu', kind: 'relatedTo', createdAt: 2 }] };
  const page = await openPage(context, { index: orphaned });
  await unlock(page);
  await page.click('#btn-open-settings');
  await expect(page.locator('#settings-body')).toContainText('Liens orphelins');
  await page.click('#btn-clean-links');
  await expect.poll(async () => (await lastWrite(page))?.links.map((l) => l.id)).toEqual(['l1']);
});

test('migration : un index sans links se charge et le verrouillage vide la section', async ({ context }) => {
  const page = await openPage(context, { index });
  await unlock(page);
  await openNote(page, 'SECRETTITLE');
  await expect(page.locator('#view-note-linked')).toContainText('Éléments liés');
  await page.evaluate(() => document.getElementById('btn-lock-manual').click());
  await expect(page.locator('#login-view')).toBeVisible();
  expect(await page.evaluate(() => document.getElementById('view-note-linked').children.length)).toBe(0);
});
