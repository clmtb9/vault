import { describe, it, expect } from 'vitest';
import {
  normalizeLinks, buildLinkIndex, addLink, removeLink, removeLinksForItem, countLinks, findOrphanLinks, removeOrphanLinks,
  mergeLinks, unlinkedCandidates, suggestLinkTargets, otherEnd, pairKey
} from '../../links.js';

describe('liens', () => {
  it('migration : un index sans links donne un tableau vide', () => {
    expect(normalizeLinks(undefined)).toEqual([]);
    expect(normalizeLinks('oups')).toEqual([]);
    expect(normalizeLinks([null, { a: 'x' }, { a: 'x', b: 'x', id: '1' }])).toEqual([]);
  });

  it('ajout, A-B équivaut à B-A, doublons refusés', () => {
    let { links, added } = addLink([], 'a', 'b', 'proofFor', { now: 1, id: 'l1' });
    expect(added).toBe(true);
    const dup = addLink(links, 'b', 'a', 'relatedTo');
    expect(dup.added).toBe(false);
    expect(dup.reason).toBe('duplicate');
    expect(dup.links).toBe(links);
    expect(addLink(links, 'a', 'a').added).toBe(false);
    expect(pairKey('a', 'b')).toBe(pairKey('b', 'a'));
    links = addLink(links, 'a', 'c', 'inconnu', { id: 'l2' }).links;
    expect(links.find((l) => l.id === 'l2').kind).toBe('relatedTo');
  });

  it('Map d’arêtes par élément et élément opposé', () => {
    const links = normalizeLinks([{ id: '1', a: 'a', b: 'b' }, { id: '2', a: 'c', b: 'a' }]);
    const index = buildLinkIndex(links);
    expect(index.get('a')).toHaveLength(2);
    expect(index.get('b')).toHaveLength(1);
    expect(otherEnd(links[1], 'a')).toBe('c');
  });

  it('suppression d’un lien, d’un élément lié, et outil d’intégrité des orphelins', () => {
    const links = normalizeLinks([{ id: '1', a: 'a', b: 'b' }, { id: '2', a: 'a', b: 'c' }, { id: '3', a: 'd', b: 'e' }]);
    expect(removeLink(links, '1').map((l) => l.id)).toEqual(['2', '3']);
    expect(countLinks(links, 'a')).toBe(2);
    expect(removeLinksForItem(links, 'a').map((l) => l.id)).toEqual(['3']);
    expect(findOrphanLinks(links, ['a', 'b', 'c']).map((l) => l.id)).toEqual(['3']);
    expect(removeOrphanLinks(links, new Set(['a', 'b', 'c'])).map((l) => l.id)).toEqual(['1', '2']);
  });

  it('fusion par union d’id sans doublon de paire', () => {
    const local = [{ id: '1', a: 'a', b: 'b', createdAt: 5 }, { id: '2', a: 'a', b: 'c', createdAt: 6 }];
    const remote = [{ id: '1', a: 'a', b: 'b', createdAt: 5 }, { id: '3', a: 'c', b: 'a', createdAt: 9 }, { id: '4', a: 'x', b: 'y', createdAt: 7 }];
    const merged = mergeLinks(local, remote);
    expect(merged.map((l) => l.id).sort()).toEqual(['1', '2', '4']);
  });

  it('candidats et suggestions manuelles', () => {
    const items = [{ id: 'a', name: 'Contrat MAIF' }, { id: 'b', name: 'Facture EDF' }, { id: 'c', name: 'Attestation maif 2025' }];
    const norm = (s) => s.toLowerCase();
    expect(unlinkedCandidates(items, 'a', [{ id: 'l', a: 'a', b: 'b' }]).map((i) => i.id)).toEqual(['c']);
    expect(suggestLinkTargets('MAIF', items, norm, { excludeId: 'a' }).map((i) => i.id)).toEqual(['c']);
    expect(suggestLinkTargets('ab', items, norm)).toEqual([]);
  });
});
