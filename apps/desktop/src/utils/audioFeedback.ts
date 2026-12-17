const CHIMES_STORAGE_KEY = 'callega_dictation_chimes_v1';

let sharedAudioCtx: AudioContext | null = null;

function getSharedAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  if (sharedAudioCtx && sharedAudioCtx.state !== 'closed') {
    return sharedAudioCtx;
  }
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return null;
  try {
    sharedAudioCtx = new AudioCtx();
    return sharedAudioCtx;
  } catch {
    return null;
  }
}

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

function scheduleNotes(
  ctx: AudioContext,
  notes: Array<{ freq: number; delayMs: number; durationMs: number; gain: number }>,
): void {
  try {
    const now = ctx.currentTime;
    for (const note of notes) {
      const osc = ctx.createOscillator();
      const amp = ctx.createGain();
      const start = now + note.delayMs / 1000;
      const end = start + note.durationMs / 1000;

      osc.type = 'sine';
      osc.frequency.setValueAtTime(note.freq, start);

      amp.gain.setValueAtTime(0.0001, start);
      amp.gain.exponentialRampToValueAtTime(note.gain, start + 0.012);
      amp.gain.exponentialRampToValueAtTime(0.0001, end);

      osc.connect(amp);
      amp.connect(ctx.destination);
      osc.onended = () => {
        try {
          osc.disconnect();
          amp.disconnect();
        } catch {
          // ignore disconnect errors
        }
      };
      osc.start(start);
      osc.stop(end + 0.02);
    }
  } catch {
    // Ignore autoplay/device restrictions
  }
}

function playToneSequence(
  notes: Array<{ freq: number; delayMs: number; durationMs: number; gain: number }>,
): void {
  const ctx = getSharedAudioContext();
  if (!ctx) return;
  if (ctx.state === 'suspended') {
    void ctx
      .resume()
      .then(() => scheduleNotes(ctx, notes))
      .catch(() => {});
    return;
  }
  scheduleNotes(ctx, notes);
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
