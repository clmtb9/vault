// Web Worker (module) : génération des PDF partagés hors du fil principal, avec pdf-lib hébergé localement.
import * as PDFLib from './vendor/pdf-lib.esm.min.js';
import { extractPages, imagesToPdf } from './pdf-core.js';

self.onmessage = async (event) => {
  const { type, source, pages, watermark, images } = event.data || {};
  try {
    let bytes;
    if (type === 'extract') bytes = await extractPages(PDFLib, new Uint8Array(source), pages, { watermark });
    else if (type === 'images') bytes = await imagesToPdf(PDFLib, images.map((i) => ({ ...i, bytes: new Uint8Array(i.bytes) })));
    else throw new Error('Opération inconnue.');
    self.postMessage({ ok: true, bytes }, [bytes.buffer]);
  } catch (err) {
    self.postMessage({ ok: false, name: err?.name || 'Error', message: err?.message || String(err) });
  }
};
