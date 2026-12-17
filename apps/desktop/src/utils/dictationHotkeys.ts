/** Утилиты для записи сочетания клавиш быстрой диктовки и локального WAV-кодирования (web fallback). */

const MODIFIER_KEYS = new Set(['Control', 'Alt', 'Shift', 'Meta', 'OS']);

function normalizeEventKey(event: KeyboardEvent): string | null {
  const code = event.code || '';
  if (/^Key([A-Z])$/.test(code)) {
    return code.slice(3);
  }
  if (/^Digit([0-9])$/.test(code)) {
    return code.slice(5);
  }
  if (/^F([1-9]|1[0-2])$/.test(code)) {
    return code;
  }
  switch (code) {
    case 'Space':
      return 'Space';
    case 'Tab':
      return 'Tab';
    case 'Enter':
      return 'Enter';
    case 'Backspace':
      return 'Backspace';
    case 'Insert':
      return 'Insert';
    case 'Delete':
      return 'Delete';
    case 'Home':
      return 'Home';
    case 'End':
      return 'End';
    case 'PageUp':
      return 'PageUp';
    case 'PageDown':
      return 'PageDown';
    case 'ArrowUp':
      return 'Up';
    case 'ArrowDown':
      return 'Down';
    case 'ArrowLeft':
      return 'Left';
    case 'ArrowRight':
      return 'Right';
    case 'Minus':
      return 'Minus';
    case 'Equal':
      return 'Equal';
    case 'Backquote':
      return 'Backquote';
    case 'Comma':
      return 'Comma';
    case 'Period':
      return 'Period';
    case 'Slash':
      return 'Slash';
    case 'Backslash':
      return 'Backslash';
    case 'Semicolon':
      return 'Semicolon';
    case 'Quote':
      return 'Quote';
    case 'BracketLeft':
      return 'BracketLeft';
    case 'BracketRight':
      return 'BracketRight';
    default:
      break;
  }

  const k = event.key;
  if (k && k.length === 1 && /^[a-zA-Z0-9]$/.test(k)) {
    return k.toUpperCase();
  }
  return null;
}

export interface CapturedShortcut {
  accelerator?: string;
  error?: string;
  pendingModifierOnly?: boolean;
}

/** Преобразует KeyboardEvent в каноническое сочетание клавиш (`Ctrl+Alt+D`). */
export function captureShortcutFromKeyboardEvent(event: KeyboardEvent): CapturedShortcut {
  if (MODIFIER_KEYS.has(event.key)) {
    return { pendingModifierOnly: true };
  }
  const mainKey = normalizeEventKey(event);
  if (!mainKey) {
    return { error: 'Эта клавиша не поддерживается — выберите букву, цифру, F1–F12 или Space.' };
  }
  const mods: string[] = [];
  if (event.ctrlKey) mods.push('Ctrl');
  if (event.altKey) mods.push('Alt');
  if (event.shiftKey) mods.push('Shift');
  if (event.metaKey) mods.push('Super');

  if (mods.length === 0) {
    return { error: 'Нужен модификатор (Ctrl, Alt или Win/Cmd) вместе с клавишей.' };
  }
  const isFunctionKey = /^F([1-9]|1[0-2])$/.test(mainKey);
  const hasPrimaryModifier = event.ctrlKey || event.altKey || event.metaKey;
  if (!hasPrimaryModifier && !isFunctionKey) {
    return {
      error:
        'Одиночный Shift разрешён только с F1–F12 — добавьте Ctrl, Alt или Win/Cmd для букв и цифр.',
    };
  }
  return { accelerator: [...mods, mainKey].join('+') };
}

export function formatDictationElapsed(elapsedMs: number): string {
  const totalSec = Math.max(0, Math.floor(elapsedMs / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

/** Кодирует моно Float32 PCM (произвольной частоты) в WAV PCM16 LE 16 кГц в памяти. */
export function encodeFloat32ToWav16k(chunks: Float32Array[], srcSampleRate: number): Blob | null {
  let totalLen = 0;
  for (const c of chunks) totalLen += c.length;
  if (totalLen === 0 || srcSampleRate <= 0) return null;

  const merged = new Float32Array(totalLen);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.length;
  }

  const dstRate = 16_000;
  const ratio = srcSampleRate / dstRate;
  const outLen = Math.max(1, Math.round(merged.length / ratio));
  const pcm = new Int16Array(outLen);
  let peak = 0;
  let sumSq = 0;

  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = merged[idx] ?? 0;
    const s1 = merged[idx + 1] ?? s0;
    const v = Math.max(-1, Math.min(1, s0 + (s1 - s0) * frac));
    const sample = Math.round(v * 32767);
    pcm[i] = sample;
    const abs = Math.abs(sample);
    if (abs > peak) peak = abs;
    sumSq += sample * sample;
  }

  // Тишина или короткий тап < 250мс — не отправляем в STT
  const rms = Math.sqrt(sumSq / outLen);
  if (outLen < 4000 || (peak < 320 && rms < 110)) {
    return null;
  }

  const dataSize = pcm.length * 2;
  const buf = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buf);
  const writeStr = (off: number, str: string) => {
    for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, dstRate, true);
  view.setUint32(28, dstRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);
  for (let i = 0; i < pcm.length; i++) {
    view.setInt16(44 + i * 2, pcm[i], true);
  }
  return new Blob([buf], { type: 'audio/wav' });
}
