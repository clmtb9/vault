import { describe, it, expect, vi } from 'vitest';
import { writeClipboard, scheduleClipboardClear, normalizeOtpCode, otpClearDelayMs } from '../../clipboard.js';

function fakeNav({ content = '', readFails = false, writeFails = false } = {}) {
  const state = { content, writes: [] };
  return {
    state,
    clipboard: {
      readText: async () => { if (readFails) throw new Error('denied'); return state.content; },
      writeText: async (t) => { if (writeFails) throw new Error('nofocus'); state.content = t; state.writes.push(t); }
    }
  };
}

describe('writeClipboard', () => {
  it("utilise l'API asynchrone", async () => {
    const nav = fakeNav();
    expect(await writeClipboard('123456', { nav })).toBe('api');
    expect(nav.state.content).toBe('123456');
  });

  it('se replie sur execCommand si l’API échoue', async () => {
    const area = { setAttribute() {}, select() {}, setSelectionRange() {}, remove: vi.fn(), style: {} };
    const doc = { createElement: () => area, body: { appendChild: vi.fn() }, execCommand: vi.fn(() => true) };
    expect(await writeClipboard('123456', { nav: fakeNav({ writeFails: true }), doc })).toBe('exec');
    expect(doc.execCommand).toHaveBeenCalledWith('copy');
    expect(area.remove).toHaveBeenCalled();
  });

  it('renvoie false si tout échoue', async () => {
    const doc = { createElement: () => { throw new Error('x'); }, body: {} };
    expect(await writeClipboard('1', { nav: fakeNav({ writeFails: true }), doc })).toBe(false);
  });
});

describe('scheduleClipboardClear', () => {
  const timers = () => {
    let fn = null;
    return { set: (f) => { fn = f; return 1; }, clear: () => { fn = null; }, fire: () => fn?.() };
  };

  it('efface si le presse-papiers contient toujours le code', async () => {
    const nav = fakeNav({ content: '123456' });
    const t = timers();
    const onDone = vi.fn();
    scheduleClipboardClear('123456', 30_000, { nav, win: null, setTimeoutFn: t.set, clearTimeoutFn: t.clear, onDone });
    await t.fire();
    expect(nav.state.content).toBe('');
    expect(onDone).toHaveBeenCalledWith('cleared');
  });

  it('n’efface pas un contenu étranger', async () => {
    const nav = fakeNav({ content: 'autre chose' });
    const t = timers();
    const onDone = vi.fn();
    scheduleClipboardClear('123456', 30_000, { nav, win: null, setTimeoutFn: t.set, clearTimeoutFn: t.clear, onDone });
    await t.fire();
    expect(nav.state.writes).toEqual([]);
    expect(onDone).toHaveBeenCalledWith('changed');
  });

  it('efface quand même si la lecture est refusée', async () => {
    const nav = fakeNav({ content: '123456', readFails: true });
    const t = timers();
    scheduleClipboardClear('123456', 30_000, { nav, win: null, setTimeoutFn: t.set, clearTimeoutFn: t.clear });
    await t.fire();
    expect(nav.state.content).toBe('');
  });

  it('réessaie au prochain focus si l’écriture échoue, et flush efface tout de suite', async () => {
    const nav = fakeNav({ content: '123456', writeFails: true });
    const listeners = [];
    const win = { addEventListener: (_, fn) => listeners.push(fn), removeEventListener: vi.fn() };
    const t = timers();
    const job = scheduleClipboardClear('123456', 30_000, { nav, win, setTimeoutFn: t.set, clearTimeoutFn: t.clear });
    expect(await job.flush()).toBe('pending');
    expect(listeners).toHaveLength(1);
    const writeOk = fakeNav({ content: '123456' });
    nav.clipboard.writeText = writeOk.clipboard.writeText;
    nav.clipboard.readText = writeOk.clipboard.readText;
    await listeners[0]();
    expect(writeOk.state.content).toBe('');
  });
});

describe('code OTP', () => {
  it('retire les espaces', () => {
    expect(normalizeOtpCode('123 456')).toBe('123456');
  });

  it('délai d’effacement = min(réglage, expiration)', () => {
    expect(otpClearDelayMs(30_000, undefined, 0)).toBe(30_000);
    expect(otpClearDelayMs(30_000, 12_000, 0)).toBe(12_000);
    expect(otpClearDelayMs(30_000, 90_000, 0)).toBe(30_000);
    expect(otpClearDelayMs(30_000, -5_000, 0)).toBe(1_000);
  });
});
