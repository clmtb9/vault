// Statistiques calculées depuis l'index (aucun accès au stockage distant).

export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} Go`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} Mo`;
  if (n >= 1024) return `${Math.round(n / 1024)} Ko`;
  return `${n} o`;
}

// Taille d'un élément : fichier = sa taille ; fiche = somme des pièces jointes
export function itemBytes(item) {
  if (item.kind === 'note') {
    return (Array.isArray(item.attachments) ? item.attachments : []).reduce((sum, a) => sum + (Number(a.size) || 0), 0);
  }
  return Number(item.size) || 0;
}

export function storageBreakdown(files, typeOf, { biggestCount = 5 } = {}) {
  const byType = new Map();
  let total = 0;
  const sized = [];
  for (const item of files) {
    const bytes = itemBytes(item);
    total += bytes;
    const typeId = typeOf(item);
    const entry = byType.get(typeId) || { typeId, bytes: 0, count: 0 };
    entry.bytes += bytes;
    entry.count += 1;
    byType.set(typeId, entry);
    if (bytes > 0) sized.push({ id: item.id, name: item.name, size: bytes });
  }
  return {
    total,
    byType: [...byType.values()].sort((a, b) => b.bytes - a.bytes),
    biggest: sized.sort((a, b) => b.size - a.size).slice(0, biggestCount)
  };
}

// Indexation OCR : indexés, partiels (« 5/42 pages »), jamais indexés
export function ocrSummary(files, isEligible) {
  const eligible = files.filter(isEligible);
  const indexed = eligible.filter((f) => typeof f.ocrText === 'string');
  const partial = indexed
    .filter((f) => f.ocrPages && Number(f.ocrPages.done) < Number(f.ocrPages.total))
    .map((f) => ({ id: f.id, name: f.name, done: Number(f.ocrPages.done), total: Number(f.ocrPages.total) }));
  const never = eligible.filter((f) => typeof f.ocrText !== 'string');
  return { eligible: eligible.length, indexed: indexed.length, partial, never };
}

// Export de l'index sans secret : ni valeurs des champs, ni texte OCR, ni notes
export function exportableIndex(vaultData, now = new Date()) {
  const strip = (item) => {
    const { secrets, content, ocrText, attachments, ...safe } = item;
    return {
      ...safe,
      ...(Array.isArray(secrets) ? { secretLabels: secrets.map((s) => s.label || '') } : {}),
      ...(Array.isArray(attachments) ? { attachments: attachments.map((a) => ({ id: a.id, name: a.name, size: a.size, type: a.type })) } : {})
    };
  };
  return {
    exportVersion: 1,
    exportedAt: now.toISOString(),
    folders: vaultData.folders || [],
    people: vaultData.people || [],
    files: (vaultData.files || []).map(strip),
    links: vaultData.links || []
  };
}
