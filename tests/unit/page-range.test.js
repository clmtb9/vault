import { describe, it, expect } from 'vitest';
import { parsePageRange, formatPageRange, sharedFileName, watermarkText } from '../../page-range.js';

describe('saisie des pages', () => {
  it('analyse plages, pages isolées, doublons et ordre du document', () => {
    expect(parsePageRange('1-3, 5, 8', 10)).toEqual({ pages: [1, 2, 3, 5, 8], error: null });
    expect(parsePageRange('8 5;3-1x', 10).error).toBeTruthy();
    expect(parsePageRange('5, 1-3, 2', 10).pages).toEqual([1, 2, 3, 5]);
    expect(parsePageRange('', 10)).toEqual({ pages: [], error: null });
  });

  it('refuse hors limites, plages inversées et saisies invalides', () => {
    expect(parsePageRange('0', 5).error).toContain('1 à 5');
    expect(parsePageRange('6', 5).error).toContain('1 à 5');
    expect(parsePageRange('4-2', 5).error).toContain('inversée');
    expect(parsePageRange('a-b', 5).error).toContain('« a-b »');
  });

  it('formate et nomme le fichier', () => {
    expect(formatPageRange([8, 1, 2, 3, 5])).toBe('1-3, 5, 8');
    expect(sharedFileName('Contrat.pdf', [3, 4, 5])).toBe('Contrat_p3-5.pdf');
    expect(sharedFileName('Bail 2026.PDF', [1, 2, 3, 5, 8])).toBe('Bail 2026_p1-3+5+8.pdf');
    expect(sharedFileName('a/b:c.pdf', [1])).toBe('a_b_c_p1.pdf');
  });

  it('filigrane limité au Latin-1', () => {
    expect(watermarkText('Élodie', new Date('2026-03-01T12:00:00Z'))).toBe('Copie pour Élodie, 01/03/2026');
    expect(watermarkText('', new Date('2026-03-01T12:00:00Z'))).toBe('Copie, 01/03/2026');
    expect(watermarkText('日本', new Date('2026-03-01T12:00:00Z'))).toContain('??');
  });
});
