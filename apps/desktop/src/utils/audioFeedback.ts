const CHIMES_STORAGE_KEY = 'callega_dictation_chimes_v1';

export function getDictationChimesEnabled(): boolean {
  try {
    const saved = localStorage.getItem(CHIMES_STORAGE_KEY);
    if (saved === 'false') return false;
    return true;
  } catch {
    return true;
  }
}

export function setDictationChimesEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(CHIMES_STORAGE_KEY, enabled ? 'true' : 'false');
  } catch {
    // ignore storage errors
  }
}

function playToneSequence(notes: Array<{ freq: number; delayMs: number; durationMs: number; gain: number }>): void {
  if (typeof window === 'undefined') return;
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return;

  try {
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    let maxEnd = 0;

    for (const note of notes) {
      const osc = ctx.createOscillator();
      const amp = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(note.freq, now + note.delayMs / 1000);

      const start = now + note.delayMs / 1000;
      const end = start + note.durationMs / 1000;
      maxEnd = Math.max(maxEnd, end);

      amp.gain.setValueAtTime(0.0001, start);
      amp.gain.exponentialRampToValueAtTime(note.gain, start + 0.012);
      amp.gain.exponentialRampToValueAtTime(0.0001, end);

      osc.connect(amp);
      amp.connect(ctx.destination);
      osc.start(start);
      osc.stop(end + 0.02);
    }

    window.setTimeout(() => {
      void ctx.close().catch(() => {});
    }, Math.ceil((maxEnd - now) * 1000) + 120);
  } catch {
    // Ignore autoplay/device restrictions
  }
}

/** Мягкий восходящий сигнал начала диктовки. */
export function playDictationStartChime(): void {
  if (!getDictationChimesEnabled()) return;
  playToneSequence([
    { freq: 523.25, delayMs: 0, durationMs: 75, gain: 0.045 },
    { freq: 659.25, delayMs: 65, durationMs: 95, gain: 0.04 },
  ]);
}

/** Мягкий нисходящий сигнал завершения диктовки. */
export function playDictationStopChime(): void {
  if (!getDictationChimesEnabled()) return;
  playToneSequence([
    { freq: 587.33, delayMs: 0, durationMs: 70, gain: 0.04 },
    { freq: 440.0, delayMs: 60, durationMs: 110, gain: 0.035 },
  ]);
}
