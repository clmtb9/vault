import { describe, it, expect } from 'vitest';
import { expiryStageFor, activeStages } from '../../expiry.js';

describe('paliers de rappel', () => {
  it('conserve le comportement historique par défaut', () => {
    expect(expiryStageFor(-3)).toBe(0);
    expect(expiryStageFor(0)).toBe(0);
    expect(expiryStageFor(1)).toBe(1);
    expect(expiryStageFor(5)).toBe(7);
    expect(expiryStageFor(20)).toBe(30);
    expect(expiryStageFor(31)).toBeNull();
  });

  it('ignore les paliers désactivés mais garde le jour même', () => {
    const stages = activeStages({ d7: false });
    expect(stages).toEqual([30, 1]);
    expect(expiryStageFor(5, stages)).toBe(30);
    expect(expiryStageFor(1, stages)).toBe(1);
    expect(expiryStageFor(0, [])).toBe(0);
    expect(expiryStageFor(10, [])).toBeNull();
  });

  it('champ absent ou invalide = tout activé', () => {
    expect(activeStages(undefined)).toEqual([30, 7, 1]);
    expect(activeStages({ d30: 'non' })).toEqual([30, 7, 1]);
  });
});
