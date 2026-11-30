// Sélection de pages d'un PDF : analyse de la saisie (« 1-3, 5, 8 ») et nom du fichier partagé.

// Renvoie les pages (1-indexées) triées dans l'ordre du document et sans doublon, ou une erreur lisible
export function parsePageRange(input, total) {
  const text = String(input ?? '').trim();
  if (!text) return { pages: [], error: null };
  const pages = new Set();
  for (const part of text.split(/[,;\s]+/).filter(Boolean)) {
    const match = part.match(/^(\d+)(?:-(\d+))?$/);
    if (!match) return { pages: [], error: `« ${part} » n’est pas une page ou une plage valide (ex. 1-3, 5, 8).` };
    const from = Number(match[1]);
    const to = match[2] === undefined ? from : Number(match[2]);
    if (from < 1 || to < 1 || from > total || to > total) return { pages: [], error: `Les pages vont de 1 à ${total}.` };
    if (to < from) return { pages: [], error: `La plage ${part} est inversée.` };
    for (let p = from; p <= to; p++) pages.add(p);
  }
  return { pages: [...pages].sort((a, b) => a - b), error: null };
}

// [1,2,3,5,8] -> « 1-3, 5, 8 »
export function formatPageRange(pages) {
  const sorted = [...new Set(pages)].sort((a, b) => a - b);
  const parts = [];
  for (let i = 0; i < sorted.length; i++) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j++;
    parts.push(j > i ? `${sorted[i]}-${sorted[j]}` : String(sorted[i]));
    i = j;
  }
  return parts.join(', ');
}

// NomOriginal_p3-5.pdf ; pages non contiguës : NomOriginal_p1-3+5+8.pdf
export function sharedFileName(originalName, pages) {
  const base = String(originalName || 'document').replace(/\.pdf$/i, '').replace(/[\\/:*?"<>|]+/g, '_').trim() || 'document';
  return `${base}_p${formatPageRange(pages).replace(/, /g, '+')}.pdf`;
}

// Texte du filigrane : restreint au Latin-1 (polices PDF standard)
export function watermarkText(recipient, date = new Date()) {
  const day = date.toLocaleDateString('fr-FR');
  const who = String(recipient || '').trim();
  return `${who ? `Copie pour ${who}` : 'Copie'}, ${day}`.replace(/[^\u0020-\u007e\u00a0-\u00ff]/g, '?');
}
