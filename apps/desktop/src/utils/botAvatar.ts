export type BotAvatarShape =
  | 'orb'
  | 'wave-ring'
  | 'prism'
  | 'constellation'
  | 'pulse-grid'
  | 'halo';

export type BotAvatarPhase = 'idle' | 'listening' | 'speaking' | 'thinking' | 'error';

export interface BotAvatarShapeMeta {
  id: BotAvatarShape;
  label: string;
  shortLabel: string;
  hint: string;
}

export const BOT_AVATAR_SHAPES: BotAvatarShapeMeta[] = [
  { id: 'orb', label: 'Сфера', shortLabel: 'Сфера', hint: 'Мягкая сфера с линзой' },
  { id: 'wave-ring', label: 'Волна', shortLabel: 'Волна', hint: 'Концентрические волны' },
  { id: 'prism', label: 'Призма', shortLabel: 'Призма', hint: 'Геометрический кристалл' },
  { id: 'constellation', label: 'Граф', shortLabel: 'Граф', hint: 'Узлы и связи' },
  { id: 'pulse-grid', label: 'Пульс', shortLabel: 'Пульс', hint: 'Монохромный эквалайзер' },
  { id: 'halo', label: 'Ореол', shortLabel: 'Ореол', hint: 'Двойная орбита с ядром' },
];

export const BOT_AVATAR_STORAGE_KEY = 'callega.botAvatarPrefs.v1';
export const BOT_AVATAR_CHANGE_EVENT = 'callega:bot-avatar-prefs-changed';

export interface BotAvatarOverride {
  shape?: BotAvatarShape;
  seed?: string;
}

export type BotAvatarPrefsMap = Record<string, BotAvatarOverride>;

export interface ResolvedBotAvatarSpec {
  shape: BotAvatarShape;
  hash: number;
  rotationDeg: number;
  density: number;
  strokeWidth: number;
  asymmetry: number;
  seedUsed: string;
}

/**
 * 32-bit FNV-1a hash (deterministic across runtimes).
 */
export function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function isValidShape(value: unknown): value is BotAvatarShape {
  return (
    value === 'orb' ||
    value === 'wave-ring' ||
    value === 'prism' ||
    value === 'constellation' ||
    value === 'pulse-grid' ||
    value === 'halo'
  );
}

export function loadBotAvatarPrefs(): BotAvatarPrefsMap {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(BOT_AVATAR_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return {};
    const result: BotAvatarPrefsMap = {};
    for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
      if (!val || typeof val !== 'object') continue;
      const obj = val as Record<string, unknown>;
      const entry: BotAvatarOverride = {};
      if (isValidShape(obj.shape)) entry.shape = obj.shape;
      if (typeof obj.seed === 'string' && obj.seed.trim()) entry.seed = obj.seed.trim();
      if (entry.shape || entry.seed) {
        result[key] = entry;
      }
    }
    return result;
  } catch {
    return {};
  }
}

function persistBotAvatarPrefs(map: BotAvatarPrefsMap): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(BOT_AVATAR_STORAGE_KEY, JSON.stringify(map));
    window.dispatchEvent(new CustomEvent(BOT_AVATAR_CHANGE_EVENT));
  } catch {
    // ignore storage quota errors
  }
}

export function getBotAvatarOverride(botKey?: string | null): BotAvatarOverride | null {
  const key = (botKey ?? '').trim();
  if (!key) return null;
  const map = loadBotAvatarPrefs();
  return map[key] ?? null;
}

export function setBotAvatarOverride(botKey: string, override: BotAvatarOverride | null): void {
  const key = botKey.trim();
  if (!key) return;
  const map = loadBotAvatarPrefs();
  if (!override || (!override.shape && !override.seed)) {
    delete map[key];
  } else {
    map[key] = {
      ...(override.shape ? { shape: override.shape } : {}),
      ...(override.seed && override.seed.trim() ? { seed: override.seed.trim() } : {}),
    };
  }
  persistBotAvatarPrefs(map);
}

export function generateRandomAvatarSeed(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const buf = new Uint32Array(2);
    crypto.getRandomValues(buf);
    return `${buf[0].toString(36)}-${buf[1].toString(36)}`;
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function pickRandomAvatarShape(exclude?: BotAvatarShape): BotAvatarShape {
  const pool = exclude
    ? BOT_AVATAR_SHAPES.filter((s) => s.id !== exclude)
    : BOT_AVATAR_SHAPES;
  const idx = Math.floor(Math.random() * pool.length);
  return pool[idx]?.id ?? 'orb';
}

export function resolveBotAvatarSpec(
  botId?: string | null,
  name?: string | null,
  explicitOverride?: BotAvatarOverride | null,
): ResolvedBotAvatarSpec {
  const lookupKey = (botId && botId.trim()) || (name && name.trim()) || 'callega-bot';
  const stored = getBotAvatarOverride(lookupKey);
  const effectiveOverride = explicitOverride ?? stored;

  const seedUsed = (effectiveOverride?.seed || lookupKey).trim().toLowerCase();
  const hash = fnv1a32(seedUsed);

  const shape: BotAvatarShape =
    effectiveOverride?.shape ?? BOT_AVATAR_SHAPES[hash % BOT_AVATAR_SHAPES.length].id;

  const rotationDeg = ((hash >>> 4) % 12) * 30;
  const density = 3 + ((hash >>> 8) % 5); // 3..7
  const strokeWidths = [1.35, 1.55, 1.8];
  const strokeWidth = strokeWidths[(hash >>> 11) % strokeWidths.length];
  const asymmetry = (hash >>> 13) % 4; // 0..3

  return {
    shape,
    hash,
    rotationDeg,
    density,
    strokeWidth,
    asymmetry,
    seedUsed,
  };
}

export function avatarShapeMeta(shape: BotAvatarShape): BotAvatarShapeMeta {
  return BOT_AVATAR_SHAPES.find((s) => s.id === shape) ?? BOT_AVATAR_SHAPES[0];
}
