import { describe, it, expect } from 'vitest';
import * as PDFLib from 'pdf-lib';
import { extractPages } from '../../pdf-core.js';

const { PDFDocument, PDFName, PDFNumber, degrees } = PDFLib;

// Page n a pour largeur 100 + n : permet d'identifier l'ordre en sortie
async function buildPdf(count, { mutate } = {}) {
  const doc = await PDFDocument.create();
  doc.setTitle('Titre secret');
  doc.setAuthor('Auteur secret');
  doc.setProducer('Producteur');
  for (let i = 1; i <= count; i++) doc.addPage([100 + i, 200]);
  mutate?.(doc);
  return doc.save();
}

const widths = async (bytes) => (await PDFDocument.load(bytes)).getPages().map((p) => p.getSize().width);

describe('extraction de pages', () => {
  it('pages non contiguës, ordre du document conservé', async () => {
    const out = await extractPages(PDFLib, await buildPdf(8), [2, 5, 8]);
    expect(await widths(out)).toEqual([102, 105, 108]);
  });

  it('PDF d’une page', async () => {
    const out = await extractPages(PDFLib, await buildPdf(1), [1]);
    expect(await widths(out)).toEqual([101]);
  });

  it('pages pivotées : rotation propre à la page et rotation héritée', async () => {
    const source = await buildPdf(3, {
      mutate: (doc) => {
        doc.getPage(1).setRotation(degrees(90));
        // Rotation héritée du nœud /Pages, absente de la page 3
        doc.catalog.lookup(PDFName.of('Pages')).set(PDFName.of('Rotate'), PDFNumber.of(180));
        doc.getPage(0).setRotation(degrees(0));
        doc.getPage(2).node.delete(PDFName.of('Rotate'));
      }
    });
    const out = await PDFDocument.load(await extractPages(PDFLib, source, [1, 2, 3]));
    expect(out.getPages().map((p) => p.getRotation().angle)).toEqual([0, 90, 180]);
  });

  it('efface les métadonnées (titre, auteur, producteur…)', async () => {
    const out = await PDFDocument.load(await extractPages(PDFLib, await buildPdf(3), [1, 2]), { updateMetadata: false });
    expect(out.getTitle()).toBeUndefined();
    expect(out.getAuthor()).toBeUndefined();
    expect(out.getProducer()).toBeUndefined();
    expect(out.getCreationDate()).toBeUndefined();
  });

  it('filigrane sans changer le nombre ni la taille des pages', async () => {
    const source = await buildPdf(4);
    const plain = await extractPages(PDFLib, source, [1, 3]);
    const marked = await extractPages(PDFLib, source, [1, 3], { watermark: 'Copie pour Élodie, 01/03/2026' });
    expect(await widths(marked)).toEqual([101, 103]);
    expect(marked.length).toBeGreaterThan(plain.length);
  });

  it('refuse une sélection vide ou hors limites', async () => {
    const source = await buildPdf(3);
    await expect(extractPages(PDFLib, source, [])).rejects.toThrow('Aucune page');
    await expect(extractPages(PDFLib, source, [4])).rejects.toThrow('1 à 3');
  });

  it('PDF de 200 pages : extraction d’une page, d’une plage et de tout', async () => {
    const source = await buildPdf(200);
    expect(await widths(await extractPages(PDFLib, source, [1, 100, 200]))).toEqual([101, 200, 300]);
    expect(await widths(await extractPages(PDFLib, source, Array.from({ length: 150 }, (_, i) => i + 25)))).toHaveLength(150);
    expect((await PDFDocument.load(await extractPages(PDFLib, source, Array.from({ length: 200 }, (_, i) => i + 1)))).getPageCount()).toBe(200);
  }, 30000);
});
