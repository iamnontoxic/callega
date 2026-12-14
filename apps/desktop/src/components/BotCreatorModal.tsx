import { useEffect, useMemo, useRef, useState } from 'react';
import { Plus, Shuffle, Sparkles, X } from 'lucide-react';
import { CallegaApiError } from '../api/client';
import type {
  BotMode,
  BotProfile,
  BotProfileItem,
  VoicePresetDescriptor,
  VoicePresetId,
} from '../api/types';
import {
  BOT_AVATAR_SHAPES,
  avatarShapeMeta,
  generateRandomAvatarSeed,
  pickRandomAvatarShape,
  setBotAvatarOverride,
  type BotAvatarShape,
} from '../utils/botAvatar';
import {
  buildVoiceConfigFromPreset,
  formatConflictError,
  presetLabel,
  validateVoiceConfig,
} from '../utils/voicePresets';
import { BotAvatar } from './BotAvatar';

type ArchetypeId = 'secretary' | 'techlead' | 'product' | 'hermes_mcp' | 'custom';

interface BotArchetypePreset {
  id: ArchetypeId;
  label: string;
  shortDesc: string;
  mode: BotMode;
  voicePreset: Exclude<VoicePresetId, 'custom'>;
  defaultShape: BotAvatarShape;
  variants: Array<{
    displayName: string;
    slug: string;
    instructions: string;
    wakePhrases: string[];
  }>;
}

const BOT_ARCHETYPES: BotArchetypePreset[] = [
  {
    id: 'secretary',
    label: 'Секретарь созвонов',
    shortDesc: 'Молча фиксирует итоги, решения и ответственных',
    mode: 'callega_built_in',
    voicePreset: 'quiet_secretary',
    defaultShape: 'orb',
    variants: [
      {
        displayName: 'Протоколист',
        slug: 'protokolist',
        instructions:
          'Внимательно слушай созвон и фиксируй решения, дедлайны и ответственных. Отвечай голосом только по прямой команде.',
        wakePhrases: ['Протоколист', 'Секретарь'],
      },
      {
        displayName: 'Секретарь встречи',
        slug: 'sekretar-vstrechi',
        instructions:
          'Собирай структурированное резюме встречи без воды: договорённости, открытые вопросы и следующие шаги.',
        wakePhrases: ['Секретарь', 'Запиши итог'],
      },
      {
        displayName: 'Заметчик',
        slug: 'zametchik',
        instructions:
          'Веди чистый конспект обсуждения, выделяй конкретные имена и даты. Не перебивай участников.',
        wakePhrases: ['Заметчик', 'Конспект'],
      },
    ],
  },
  {
    id: 'techlead',
    label: 'Техлид',
    shortDesc: 'Подсказывает по архитектуре, рискам и коду по имени',
    mode: 'callega_built_in',
    voicePreset: 'on_call',
    defaultShape: 'prism',
    variants: [
      {
        displayName: 'Техлид',
        slug: 'tehlid',
        instructions:
          'Отвечай как прагматичный техлид: кратко (1–2 фразы), подсвечивай узкие места, риски миграций и контракты API.',
        wakePhrases: ['Техлид', 'Архитектор'],
      },
      {
        displayName: 'Архитектор',
        slug: 'arhitektor',
        instructions:
          'Оценивай технические решения на простоту, отказоустойчивость и стоимость поддержки. Говори ёмко и без markdown.',
        wakePhrases: ['Архитектор', 'Система'],
      },
      {
        displayName: 'Ревьюер',
        slug: 'revyuer',
        instructions:
          'Отслеживай регрессии, несогласованные интерфейсы и незакрытые edge-cases во время инженерных синкапов.',
        wakePhrases: ['Ревьюер', 'Техлид'],
      },
    ],
  },
  {
    id: 'product',
    label: 'Продакт-аналитик',
    shortDesc: 'Следит за метриками, скоупом и гипотезами',
    mode: 'callega_built_in',
    voicePreset: 'on_call',
    defaultShape: 'pulse-grid',
    variants: [
      {
        displayName: 'Продакт',
        slug: 'prodakt',
        instructions:
          'Фиксируй пользовательскую ценность, критерии приёмки и метрики успеха. Уточняй скоуп короткими вопросами.',
        wakePhrases: ['Продакт', 'Аналитик'],
      },
      {
        displayName: 'Скоуп-лид',
        slug: 'skoup-lid',
        instructions:
          'Отделяй MVP от идей на будущее, фиксируй гипотезы и критерии релиза в 1–2 устных фразах.',
        wakePhrases: ['Продакт', 'Скоуп'],
      },
    ],
  },
  {
    id: 'hermes_mcp',
    label: 'Hermes MCP-агент',
    shortDesc: 'Передаёт транскрипт и слайды во внешний Hermes',
    mode: 'hermes_connected',
    voicePreset: 'quiet_secretary',
    defaultShape: 'constellation',
    variants: [
      {
        displayName: 'Hermes MCP',
        slug: 'hermes-mcp',
        instructions:
          'Передавай чистый транскрипт и кадры демонстрации экрана агенту Hermes через MCP. Озвучивай только подтверждённые команды.',
        wakePhrases: ['Гермес', 'Hermes'],
      },
      {
        displayName: 'Hermes Наблюдатель',
        slug: 'hermes-nablyudatel',
        instructions:
          'Синхронизируй живой контекст встречи и ключевые слайды с локальным агентом Hermes в режиме реального времени.',
        wakePhrases: ['Гермес', 'Наблюдатель'],
      },
    ],
  },
  {
    id: 'custom',
    label: 'Свой бот',
    shortDesc: 'Чистый профиль с индивидуальным образом',
    mode: 'callega_built_in',
    voicePreset: 'on_call',
    defaultShape: 'halo',
    variants: [
      {
        displayName: 'Переводчик',
        slug: 'perevodchik',
        instructions:
          'Отвечай кратко (1–2 предложения) естественной устной речью без списков и markdown. Помогай команде держать фокус.',
        wakePhrases: ['Переводчик', 'Аналитик'],
      },
      {
        displayName: 'Аналитик',
        slug: 'analitik',
        instructions:
          'Слушай обсуждение, отвечай по делу на прямые обращения и фиксируй ключевые выводы.',
        wakePhrases: ['Аналитик', 'Эксперт'],
      },
    ],
  },
];

const CYRILLIC_TRANSLIT: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z',
  и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r',
  с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sch',
  ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
};

function slugify(input: string): string {
  const transliterated = input
    .trim()
    .toLowerCase()
    .split('')
    .map((ch) => (ch in CYRILLIC_TRANSLIT ? CYRILLIC_TRANSLIT[ch] : ch))
    .join('');
  const normalized = transliterated
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return normalized.slice(0, 28) || 'bot';
}

function buildUniqueSlug(displayName: string, existingProfiles: BotProfileItem[]): string {
  const existing = new Set(
    existingProfiles.map((p) => p.profile.name.trim().toLowerCase()),
  );
  const base = slugify(displayName);
  if (!existing.has(base)) return base;
  let suffix = 2;
  while (existing.has(`${base}-${suffix}`)) {
    suffix += 1;
  }
  return `${base}-${suffix}`;
}

function generateClientBotId(slug: string): string {
  const safe = slug.replace(/[^a-z0-9_-]/gi, '').slice(0, 18) || 'bot';
  const rand = Math.random().toString(36).slice(2, 6);
  return `bot_${safe}_${Date.now().toString(36).slice(-4)}${rand}`;
}

interface BotCreatorModalProps {
  open: boolean;
  existingProfiles?: BotProfileItem[];
  voicePresets: VoicePresetDescriptor[];
  isOfflineDemo: boolean;
  onClose: () => void;
  onSaveProfile: (
    profile: BotProfile,
    isNew: boolean,
    ifMatch?: number | string | null,
  ) => Promise<void>;
  onCreated?: (profile: BotProfile) => void;
}

export function BotCreatorModal({
  open,
  existingProfiles = [],
  voicePresets,
  isOfflineDemo,
  onClose,
  onSaveProfile,
  onCreated,
}: BotCreatorModalProps) {
  const [genArchetypeId, setGenArchetypeId] = useState<ArchetypeId>('secretary');
  const [genVariantIdx, setGenVariantIdx] = useState(0);
  const [genShape, setGenShape] = useState<BotAvatarShape>('orb');
  const [genSeed, setGenSeed] = useState<string>(() => generateRandomAvatarSeed());
  const [genDisplayName, setGenDisplayName] = useState(BOT_ARCHETYPES[0].variants[0].displayName);
  const [genInstructions, setGenInstructions] = useState(
    BOT_ARCHETYPES[0].variants[0].instructions,
  );
  const [genWakePhrases, setGenWakePhrases] = useState<string[]>(
    BOT_ARCHETYPES[0].variants[0].wakePhrases,
  );
  const [nameEdited, setNameEdited] = useState(false);
  const [instructionsEdited, setInstructionsEdited] = useState(false);
  const [nameInvalid, setNameInvalid] = useState(false);
  const [genSaving, setGenSaving] = useState(false);
  const [genError, setGenError] = useState<string | null>(null);

  const prevOpenRef = useRef(false);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  const selectedArchetype = useMemo(
    () => BOT_ARCHETYPES.find((a) => a.id === genArchetypeId) ?? BOT_ARCHETYPES[0],
    [genArchetypeId],
  );

  const applyArchetype = (archetypeId: ArchetypeId, variantIndex = 0) => {
    const arch = BOT_ARCHETYPES.find((a) => a.id === archetypeId) ?? BOT_ARCHETYPES[0];
    const variant = arch.variants[variantIndex % arch.variants.length];
    setGenArchetypeId(arch.id);
    setGenVariantIdx(variantIndex % arch.variants.length);
    setGenShape(arch.defaultShape);
    setGenSeed(generateRandomAvatarSeed());
    setGenDisplayName(variant.displayName);
    setGenInstructions(variant.instructions);
    setGenWakePhrases(variant.wakePhrases);
    setNameEdited(false);
    setInstructionsEdited(false);
    setNameInvalid(false);
    setGenError(null);
  };

  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (!open) return;
    if (!wasOpen) {
      applyArchetype('secretary', 0);
    }
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCloseRef.current();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = prevOverflow;
    };
  }, [open]);

  if (!open) return null;

  const handleGeneratePersona = () => {
    setGenShape(pickRandomAvatarShape(genShape));
    setGenSeed(generateRandomAvatarSeed());
    if (!nameEdited || !instructionsEdited) {
      const nextIdx = (genVariantIdx + 1) % selectedArchetype.variants.length;
      const variant = selectedArchetype.variants[nextIdx];
      setGenVariantIdx(nextIdx);
      if (!nameEdited) {
        setGenDisplayName(variant.displayName);
        setGenWakePhrases(variant.wakePhrases);
      }
      if (!instructionsEdited) {
        setGenInstructions(variant.instructions);
      }
    }
    setNameInvalid(false);
    setGenError(null);
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = genDisplayName.trim();
    if (!trimmedName) {
      setNameInvalid(true);
      setGenError('Укажите имя бота.');
      return;
    }
    setNameInvalid(false);
    const variant = selectedArchetype.variants[genVariantIdx % selectedArchetype.variants.length];
    const voiceConfig = buildVoiceConfigFromPreset(
      selectedArchetype.voicePreset,
      genWakePhrases,
      trimmedName,
      voicePresets,
    );
    const voiceErrors = validateVoiceConfig(voiceConfig);
    if (voiceErrors.length > 0) {
      setGenError(voiceErrors[0].message);
      return;
    }
    setGenSaving(true);
    setGenError(null);
    try {
      const slug = buildUniqueSlug(trimmedName, existingProfiles);
      const newId = generateClientBotId(slug);
      const profile: BotProfile = {
        id: newId,
        name: slug,
        mode: selectedArchetype.mode,
        display_name: trimmedName,
        instructions: genInstructions.trim() || variant.instructions,
        response_style: 'concise_dialogue',
        voice_enabled: voiceConfig.output_enabled,
        barge_in_enabled: voiceConfig.barge_in.enabled,
        sandbox: {
          isolated_to_config_dir: true,
          allowed_tools: ['meeting_read', 'meeting_say', 'screen_read', 'summary_create'],
          allow_host_fs: false,
          allow_shell: false,
        },
        llm_endpoint:
          selectedArchetype.mode === 'callega_built_in' ? 'http://127.0.0.1:8000/v1' : null,
        tts_voice: 'ru_m5',
        voice_config: voiceConfig,
        profile_revision: 1,
      };
      setBotAvatarOverride(newId, { shape: genShape, seed: genSeed });
      await onSaveProfile(profile, true);
      onCreated?.(profile);
      onClose();
    } catch (err) {
      if (err instanceof CallegaApiError) {
        const fieldErr = err.fieldErrors?.[0];
        setGenError(
          fieldErr
            ? formatConflictError(fieldErr.code, fieldErr.message)
            : formatConflictError(err.code, err.message),
        );
      } else {
        setGenError(
          err instanceof Error ? err.message : 'Не удалось создать бота',
        );
      }
    } finally {
      setGenSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4"
      style={{ backgroundColor: 'var(--backdrop-color)' }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="bot-creator-title"
        className="flex max-h-[92vh] w-full max-w-[600px] flex-col overflow-hidden rounded-[18px]"
        style={{
          backgroundColor: 'var(--bg-panel)',
          boxShadow: 'var(--ring-std), var(--shadow-drawer)',
        }}
      >
        <div
          className="flex items-center justify-between gap-2 px-5 py-4"
          style={{ boxShadow: '0 1px 0 var(--border-subtle)' }}
        >
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4" style={{ color: 'var(--text-secondary)' }} />
            <h2
              id="bot-creator-title"
              className="text-[14.5px] font-semibold"
              style={{ letterSpacing: '-0.015em' }}
            >
              Новый бот
            </h2>
            {isOfflineDemo && (
              <span
                className="rounded-full px-2 py-0.5 text-[10.5px]"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  color: 'var(--text-muted)',
                  boxShadow: 'var(--ring-subtle)',
                }}
              >
                локально
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="icon-btn h-7 w-7"
            aria-label="Закрыть генератор"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>

        <form
          onSubmit={handleCreate}
          className="flex min-h-0 flex-1 flex-col overflow-hidden"
        >
          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4 sm:p-5">
            <div className="flex shrink-0 flex-col gap-2">
              <span className="text-[11.5px] font-medium" style={{ color: 'var(--text-muted)' }}>
                Выберите роль бота
              </span>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {BOT_ARCHETYPES.map((arch) => {
                  const selected = arch.id === genArchetypeId;
                  return (
                    <button
                      key={arch.id}
                      type="button"
                      onClick={() => applyArchetype(arch.id, 0)}
                      className="flex items-center gap-3 rounded-[11px] px-3 py-2.5 text-left transition-colors"
                      style={{
                        backgroundColor: selected ? 'var(--bg-elevated)' : 'var(--bg-surface)',
                        boxShadow: selected ? 'var(--ring-strong)' : 'var(--ring-subtle)',
                      }}
                    >
                      <BotAvatar
                        botId={`arch-${arch.id}`}
                        name={arch.label}
                        shape={arch.defaultShape}
                        size={32}
                        framed
                        phase={selected ? 'listening' : 'idle'}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[12.5px] font-medium">{arch.label}</div>
                        <div
                          className="truncate text-[11px]"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          {arch.shortDesc}
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            <div
              className="flex shrink-0 flex-wrap items-center justify-between gap-3 rounded-[12px] p-3.5"
              style={{
                backgroundColor: 'var(--bg-surface)',
                boxShadow: 'var(--ring-subtle), var(--inset-top)',
              }}
            >
              <div className="flex items-center gap-3.5">
                <BotAvatar
                  botId="generator-preview"
                  name={genDisplayName}
                  shape={genShape}
                  seed={genSeed}
                  size={54}
                  framed
                  phase="listening"
                  showStatusDot
                />
                <div>
                  <div className="text-[13.5px] font-semibold">
                    {genDisplayName || 'Новый бот'}
                  </div>
                  <div
                    className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px]"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    <span>{avatarShapeMeta(genShape).label}</span>
                    <span>·</span>
                    <span>
                      {selectedArchetype.mode === 'hermes_connected' ? 'Hermes MCP' : 'Встроенный'}
                    </span>
                    <span>·</span>
                    <span>{presetLabel(selectedArchetype.voicePreset)}</span>
                  </div>
                </div>
              </div>

              <button
                type="button"
                onClick={handleGeneratePersona}
                className="btn-secondary inline-flex h-8 items-center gap-1.5 px-3 text-[12px]"
              >
                <Shuffle className="h-3.5 w-3.5" />
                Сгенерировать образ
              </button>
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-1.5 py-0.5">
              {BOT_AVATAR_SHAPES.map((s) => {
                const active = s.id === genShape;
                return (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => setGenShape(s.id)}
                    className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-[11px] transition-colors"
                    style={{
                      backgroundColor: active ? 'var(--bg-elevated)' : 'var(--bg-surface)',
                      color: active ? 'var(--text-primary)' : 'var(--text-muted)',
                      boxShadow: active ? 'var(--ring-strong)' : 'var(--ring-subtle)',
                    }}
                    title={s.hint}
                  >
                    <BotAvatar
                      botId="shape-chip"
                      shape={s.id}
                      seed={genSeed}
                      size={15}
                    />
                    {s.shortLabel}
                  </button>
                );
              })}
            </div>

            <div className="grid shrink-0 grid-cols-1 gap-3">
              <label className="flex flex-col gap-1">
                <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                  Имя бота на встрече
                </span>
                <input
                  type="text"
                  value={genDisplayName}
                  aria-invalid={nameInvalid}
                  onChange={(e) => {
                    setGenDisplayName(e.target.value);
                    setNameEdited(true);
                    if (nameInvalid && e.target.value.trim()) setNameInvalid(false);
                  }}
                  placeholder="Протоколист"
                  className="input-field h-9 px-3 text-[13px]"
                  style={
                    nameInvalid
                      ? {
                          borderColor: 'var(--status-danger-border)',
                          boxShadow: '0 0 0 1px var(--status-danger-border)',
                        }
                      : undefined
                  }
                />
              </label>

              <label className="flex flex-col gap-1">
                <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                  Краткая инструкция
                </span>
                <textarea
                  rows={3}
                  value={genInstructions}
                  onChange={(e) => {
                    setGenInstructions(e.target.value);
                    setInstructionsEdited(true);
                  }}
                  className="input-field resize-none px-3 py-2 text-[12.5px] leading-relaxed"
                />
              </label>

              {genWakePhrases.length > 0 && (
                <div
                  className="flex flex-wrap items-center gap-1.5 text-[11px]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  <span>Фразы вызова:</span>
                  {genWakePhrases.map((phrase) => (
                    <span
                      key={phrase}
                      className="rounded-full px-2 py-0.5"
                      style={{
                        backgroundColor: 'var(--bg-surface)',
                        color: 'var(--text-secondary)',
                        boxShadow: 'var(--ring-subtle)',
                      }}
                    >
                      {phrase}
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>

          {genError && (
            <div
              role="alert"
              className="mx-4 mb-2 shrink-0 rounded-[8px] px-3 py-2 text-xs sm:mx-5"
              style={{
                backgroundColor: 'var(--status-danger-bg)',
                color: 'var(--status-danger-text)',
                boxShadow: '0 0 0 1px var(--status-danger-border)',
              }}
            >
              {genError}
            </div>
          )}

          <div
            className="flex shrink-0 items-center justify-end gap-2 px-5 py-3.5"
            style={{ boxShadow: '0 -1px 0 var(--border-subtle)' }}
          >
            <button
              type="button"
              onClick={onClose}
              className="btn-secondary h-8 px-3 text-xs"
            >
              Отмена
            </button>
            <button
              type="submit"
              disabled={genSaving}
              className="btn-primary inline-flex h-8 items-center gap-1.5 px-4 text-xs"
            >
              <Plus className="h-3.5 w-3.5" />
              {genSaving ? 'Создаём…' : 'Создать бота'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
