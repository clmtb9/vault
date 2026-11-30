// Génération du PDF partagé (Worker) et rendu « aplati en images » (PDF.js → JPEG).

export function explainPdfError(err) {
  const message = String(err?.message || err);
  if (err?.name === 'RangeError' || /memory|allocation|out of|quota/i.test(message)) {
    return 'Mémoire insuffisante pour ce PDF. Sélectionnez moins de pages, désactivez « aplatir en images » ou fermez d’autres applications.';
  }
  return message;
}

// Un Worker par tâche, terminé à la fin pour libérer la mémoire
export function runPdfJob(message, transfer = []) {
  return new Promise((resolve, reject) => {
    let worker;
    try {
      worker = new Worker(new URL('./pdf-worker.js', import.meta.url), { type: 'module' });
    } catch (err) {
      reject(err);
      return;
    }
    const finish = () => worker.terminate();
    worker.onmessage = (event) => {
      finish();
      if (event.data.ok) resolve(event.data.bytes);
      else reject(Object.assign(new Error(event.data.message), { name: event.data.name }));
    };
    worker.onerror = (event) => {
      finish();
      reject(new Error(event.message || 'Erreur du Worker PDF'));
    };
    worker.postMessage(message, transfer);
  });
}

// Copie du tampon source : l'original reste utilisable par le visualiseur
export function extractPdfPages(sourceBuffer, pages, { watermark } = {}) {
  const copy = sourceBuffer.slice(0);
  return runPdfJob({ type: 'extract', source: copy, pages, watermark }, [copy]);
}

// Rendu des pages en JPEG puis assemblage : le texte et les calques d'origine disparaissent réellement
export async function flattenPdfPages(pdf, pages, { scale = 1.8, quality = 0.85, watermark, onProgress, isCancelled = () => false } = {}) {
  const images = [];
  for (let i = 0; i < pages.length; i++) {
    if (isCancelled()) throw new Error('Opération annulée.');
    onProgress?.(i + 1, pages.length);
    const page = await pdf.getPage(pages[i]);
    const natural = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.floor(viewport.width));
    canvas.height = Math.max(1, Math.floor(viewport.height));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport }).promise;
    if (watermark) {
      ctx.save();
      ctx.translate(canvas.width / 2, canvas.height / 2);
      ctx.rotate(-Math.PI / 4);
      ctx.globalAlpha = 0.3;
      ctx.fillStyle = '#555';
      ctx.font = `bold ${Math.round(Math.min(canvas.width, canvas.height) / 14)}px sans-serif`;
      ctx.textAlign = 'center';
      ctx.fillText(watermark, 0, 0);
      ctx.restore();
    }
    const blob = await new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new RangeError('Mémoire insuffisante pour le rendu de la page.'))), 'image/jpeg', quality));
    images.push({ bytes: await blob.arrayBuffer(), width: natural.width, height: natural.height });
    canvas.width = 0;
    canvas.height = 0;
  }
  return runPdfJob({ type: 'images', images }, images.map((i) => i.bytes));
}
