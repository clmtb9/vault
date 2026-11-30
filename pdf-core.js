// Cœur de la génération de PDF (pdf-lib injecté : version locale dans le Worker, version npm dans les tests).

function stripMetadata(doc) {
  // Aucune métadonnée (titre, auteur, producteur, dates…) ne doit suivre le fichier partagé
  doc.context.trailerInfo.Info = undefined;
}

async function drawWatermark(PDFLib, doc, text) {
  const { StandardFonts, rgb, degrees } = PDFLib;
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const page of doc.getPages()) {
    const { width, height } = page.getSize();
    const size = Math.max(10, Math.min(width, height) / 14);
    // Orientation lisible à l'écran : diagonale à 45°, compensée par la rotation de la page
    const angle = 45 - page.getRotation().angle;
    const radians = (angle * Math.PI) / 180;
    const half = font.widthOfTextAtSize(text, size) / 2;
    page.drawText(text, {
      x: width / 2 - half * Math.cos(radians),
      y: height / 2 - half * Math.sin(radians),
      size,
      font,
      color: rgb(0.45, 0.45, 0.45),
      opacity: 0.3,
      rotate: degrees(angle)
    });
  }
}

// pages : numéros 1-indexés, dans l'ordre souhaité
export async function extractPages(PDFLib, sourceBytes, pages, { watermark } = {}) {
  const { PDFDocument } = PDFLib;
  const source = await PDFDocument.load(sourceBytes, { ignoreEncryption: true, updateMetadata: false });
  const total = source.getPageCount();
  if (!pages.length) throw new Error('Aucune page sélectionnée.');
  if (pages.some((p) => !Number.isInteger(p) || p < 1 || p > total)) throw new Error(`Les pages vont de 1 à ${total}.`);
  const out = await PDFDocument.create({ updateMetadata: false });
  const copied = await out.copyPages(source, pages.map((p) => p - 1));
  copied.forEach((page) => out.addPage(page));
  if (watermark) await drawWatermark(PDFLib, out, watermark);
  stripMetadata(out);
  return out.save();
}

// images : [{ bytes: Uint8Array (JPEG), width, height }] en points ; le texte d'origine n'est pas conservé
export async function imagesToPdf(PDFLib, images) {
  const { PDFDocument } = PDFLib;
  if (!images.length) throw new Error('Aucune page sélectionnée.');
  const out = await PDFDocument.create({ updateMetadata: false });
  for (const image of images) {
    const embedded = await out.embedJpg(image.bytes);
    const page = out.addPage([image.width, image.height]);
    page.drawImage(embedded, { x: 0, y: 0, width: image.width, height: image.height });
  }
  stripMetadata(out);
  return out.save();
}
