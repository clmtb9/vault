import { describe, it, expect } from 'vitest';
import { formatBytes, itemBytes, storageBreakdown, ocrSummary, exportableIndex } from '../../stats.js';

const files = [
  { id: 'a', name: 'Gros.pdf', size: 5_000_000, type: 'application/pdf', ocrText: 'x', ocrPages: { done: 5, total: 42 } },
  { id: 'b', name: 'Petit.png', size: 2_000, type: 'image/png' },
  { id: 'n', kind: 'note', name: 'Fiche', attachments: [{ id: 'p1', name: 'rib.pdf', size: 1000 }, { id: 'p2', name: 'cni.jpg', size: 500 }], secrets: [{ label: 'PIN', value: 'SECRET' }], content: 'privé' },
  { id: 'c', name: 'Entier.pdf', size: 800, type: 'application/pdf', ocrText: 'y', ocrPages: { done: 3, total: 3 } }
];

describe('stats', () => {
  it('formate les tailles', () => {
    expect(formatBytes(512)).toBe('512 o');
    expect(formatBytes(2048)).toBe('2 Ko');
    expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 Mo');
  });

  it('calcule taille, répartition et plus gros fichiers', () => {
    expect(itemBytes(files[2])).toBe(1500);
    const stats = storageBreakdown(files, (f) => (f.kind === 'note' ? 'notes' : f.type.startsWith('image') ? 'images' : 'docs'));
    expect(stats.total).toBe(5_004_300);
    expect(stats.byType[0]).toEqual({ typeId: 'docs', bytes: 5_000_800, count: 2 });
    expect(stats.biggest.map((b) => b.id)).toEqual(['a', 'b', 'n', 'c']);
  });

  it('résume l’OCR : indexés, partiels, jamais indexés', () => {
    const s = ocrSummary(files, (f) => f.kind !== 'note');
    expect(s).toMatchObject({ eligible: 3, indexed: 2 });
    expect(s.partial).toEqual([{ id: 'a', name: 'Gros.pdf', done: 5, total: 42 }]);
    expect(s.never.map((f) => f.id)).toEqual(['b']);
  });

  it('exporte l’index sans secret, sans OCR ni contenu de note', () => {
    const out = exportableIndex({ folders: [], people: [], files }, new Date('2026-01-01T00:00:00Z'));
    const json = JSON.stringify(out);
    expect(json).not.toContain('SECRET');
    expect(json).not.toContain('privé');
    expect(out.files.find((f) => f.id === 'n').secretLabels).toEqual(['PIN']);
    expect(out.exportedAt).toBe('2026-01-01T00:00:00.000Z');
  });
});
