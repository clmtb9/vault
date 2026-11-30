// Liens entre éléments (documents ↔ fiches) : table d'arêtes unique dans l'index chiffré (vaultData.links).
// Les liens sont non orientés : A-B et B-A sont équivalents ; au plus un lien par paire.

export const LINK_KINDS = {
  relatedTo: 'Lié à',
  proofFor: 'Justificatif',
  credentialsFor: 'Identifiants'
};
export const LINKS_VERSION = 1;

const isId = (v) => typeof v === 'string' && v.length > 0;

export const pairKey = (a, b) => (a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`);

function newLinkId(now) {
  const random = globalThis.crypto?.randomUUID?.() || Math.random().toString(36).slice(2);
  return `l-${now.toString(36)}-${random.slice(0, 8)}`;
}

// Index sans `links` (ou valeurs invalides) = tableau vide ; doublons de paire et auto-liens écartés
export function normalizeLinks(raw) {
  const out = [];
  const seenIds = new Set();
  const seenPairs = new Set();
  for (const link of Array.isArray(raw) ? raw : []) {
    if (!link || !isId(link.a) || !isId(link.b) || link.a === link.b) continue;
    const id = isId(link.id) ? link.id : `l-${pairKey(link.a, link.b)}`;
    const key = pairKey(link.a, link.b);
    if (seenIds.has(id) || seenPairs.has(key)) continue;
    seenIds.add(id);
    seenPairs.add(key);
    out.push({
      id,
      a: link.a,
      b: link.b,
      kind: Object.hasOwn(LINK_KINDS, link.kind) ? link.kind : 'relatedTo',
      createdAt: Number.isFinite(link.createdAt) ? link.createdAt : 0
    });
  }
  return out;
}

// Map<id d'élément, arêtes[]> construite au chargement
export function buildLinkIndex(links) {
  const map = new Map();
  for (const link of links) {
    for (const id of [link.a, link.b]) {
      if (!map.has(id)) map.set(id, []);
      map.get(id).push(link);
    }
  }
  return map;
}

export function otherEnd(link, id) {
  return link.a === id ? link.b : link.a;
}

export function addLink(links, a, b, kind = 'relatedTo', { now = Date.now(), id } = {}) {
  if (!isId(a) || !isId(b) || a === b) return { links, added: false, reason: 'invalid' };
  const existing = links.find((l) => pairKey(l.a, l.b) === pairKey(a, b));
  if (existing) return { links, added: false, reason: 'duplicate', link: existing };
  const link = {
    id: id || newLinkId(now),
    a,
    b,
    kind: Object.hasOwn(LINK_KINDS, kind) ? kind : 'relatedTo',
    createdAt: now
  };
  return { links: [...links, link], added: true, link };
}

export const removeLink = (links, id) => links.filter((l) => l.id !== id);

export const countLinks = (links, itemId) => links.filter((l) => l.a === itemId || l.b === itemId).length;

// Suppression d'un élément : ses arêtes sont supprimées
export const removeLinksForItem = (links, itemId) => links.filter((l) => l.a !== itemId && l.b !== itemId);

export const findOrphanLinks = (links, existingIds) => {
  const ids = existingIds instanceof Set ? existingIds : new Set(existingIds);
  return links.filter((l) => !ids.has(l.a) || !ids.has(l.b));
};

export const removeOrphanLinks = (links, existingIds) => {
  const ids = existingIds instanceof Set ? existingIds : new Set(existingIds);
  return links.filter((l) => ids.has(l.a) && ids.has(l.b));
};

// Fusion par union d'id (écritures concurrentes) ; à paire égale, l'arête la plus ancienne est conservée
export function mergeLinks(local, remote) {
  const byId = new Map();
  for (const link of normalizeLinks([...local, ...remote].sort((x, y) => (x.createdAt || 0) - (y.createdAt || 0)))) byId.set(link.id, link);
  return [...byId.values()];
}

export const unlinkedCandidates = (items, itemId, links) => {
  const linked = new Set(links.filter((l) => l.a === itemId || l.b === itemId).map((l) => otherEnd(l, itemId)));
  return items.filter((item) => item.id !== itemId && !linked.has(item.id));
};

// Suggestion à l'import : éléments dont le nom contient le nom d'institution détecté (jamais de lien automatique)
export function suggestLinkTargets(institution, items, norm, { excludeId, max = 3 } = {}) {
  const needle = norm(institution || '').trim();
  if (needle.length < 3) return [];
  return items
    .filter((item) => item.id !== excludeId && norm(item.name).includes(needle))
    .slice(0, max);
}
