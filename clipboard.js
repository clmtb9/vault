// Copie dans le presse-papiers avec repli, et effacement différé qui ne touche pas à un contenu étranger.

// Renvoie 'api', 'exec' ou false. Repli : textarea sélectionnée + execCommand('copy').
export async function writeClipboard(text, { nav = globalThis.navigator, doc = globalThis.document } = {}) {
  try {
    if (nav.clipboard?.writeText) {
      await nav.clipboard.writeText(text);
      return 'api';
    }
  } catch (_) { /* repli ci-dessous */ }
  let area = null;
  try {
    area = doc.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.setAttribute('aria-hidden', 'true');
    area.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none';
    doc.body.appendChild(area);
    area.select();
    area.setSelectionRange(0, text.length);
    return doc.execCommand('copy') ? 'exec' : false;
  } catch (_) {
    return false;
  } finally {
    area?.remove();
  }
}

// Programme l'effacement. Si la lecture est possible et que le contenu a changé, on n'efface pas ;
// si la lecture échoue, on efface quand même (tentative). Sans focus, nouvelle tentative au prochain focus.
export function scheduleClipboardClear(text, delayMs, {
  nav = globalThis.navigator,
  win = globalThis.window ?? null,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  onDone = () => {}
} = {}) {
  let timer = null;
  let finished = false;
  let focusListener = null;

  const finish = (result) => {
    if (finished) return result;
    finished = true;
    if (focusListener) win?.removeEventListener('focus', focusListener);
    onDone(result);
    return result;
  };

  async function run() {
    timer = null;
    if (finished) return 'cancelled';
    try {
      const current = await nav.clipboard.readText();
      if (current !== text) return finish('changed');
    } catch (_) { /* lecture refusée : on efface quand même */ }
    try {
      await nav.clipboard.writeText('');
      return finish('cleared');
    } catch (_) {
      if (win && !finished && !focusListener) {
        focusListener = () => { focusListener = null; run(); };
        win.addEventListener('focus', focusListener, { once: true });
      }
      return 'pending';
    }
  }

  timer = setTimeoutFn(run, delayMs);
  return {
    // Efface immédiatement (verrouillage)
    flush() {
      if (timer !== null) clearTimeoutFn(timer);
      return run();
    },
    cancel() {
      if (timer !== null) clearTimeoutFn(timer);
      timer = null;
      if (focusListener) win?.removeEventListener('focus', focusListener);
      finished = true;
    }
  };
}

export const normalizeOtpCode = (code) => String(code || '').replace(/\s+/g, '');

// Durée avant effacement : le plus court entre le délai réglé et l'expiration du code (si connue)
export function otpClearDelayMs(settingMs, expiresAt, now = Date.now()) {
  if (!Number.isFinite(expiresAt)) return settingMs;
  return Math.min(settingMs, Math.max(1000, expiresAt - now));
}
