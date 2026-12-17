import { useCallback, useEffect, useId, useMemo, useRef, useState, type RefObject } from 'react';
import { Plus, Shuffle, Sparkles, Video, X } from 'lucide-react';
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
import { useFocusTrap } from '../utils/useFocusTrap';
import {
  buildVoiceConfigFromPreset,
  collapseWhitespace,
  formatConflictError,
  normalizeWakePhrase,
  presetLabel,
  suggestWakePhrase,
  validateSingleWakePhrase,
  validateVoiceConfig,
} from '../utils/voicePresets';
import { BotAvatar } from './BotAvatar';

type ArchetypeId = 'secretary' | 'techlead' | 'product' | 'hermes_mcp' | 'custom';

type CreatedBotProfile = BotProfile & {
  virtual_camera_avatar?: boolean;
};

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
          'Внимательно слушай созвон и фиксируй решения, дедлайны и ответственных. Отвечай голосом только по прямому обращению.',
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
          'Оценивай технические решения на простоту, отказоустойчивость и стоимость поддержки. Говори ёмко и естественной устной речью.',
        wakePhrases: ['Архитектор', 'Система'],
      },
      {
        displayName: 'Ревьюер',
        slug: 'revyuer',
        instructions:
          'Отслеживай регрессии, несогласованные интерфейсы и пограничные сценарии во время технических обсуждений.',
        wakePhrases: ['Ревьюер', 'Техлид'],
      },
    ],
  },
  {
    id: 'product',
    label: 'Продакт-аналитик',
    shortDesc: 'Следит за метриками, объёмом задач и гипотезами',
    mode: 'callega_built_in',
    voicePreset: 'on_call',
    defaultShape: 'pulse-grid',
    variants: [
      {
        displayName: 'Продакт',
        slug: 'prodakt',
        instructions:
          'Фиксируй пользовательскую ценность, критерии приёмки и метрики успеха. Уточняй границы задач короткими вопросами.',
        wakePhrases: ['Продакт', 'Аналитик'],
      },
      {
        displayName: 'Аналитик продукта',
        slug: 'analitik-produkta',
        instructions:
          'Отделяй текущие задачи релиза от идей на будущее, фиксируй гипотезы и критерии готовности в 1–2 устных фразах.',
        wakePhrases: ['Продакт', 'Аналитик продукта'],
      },
    ],
  },
  {
    id: 'hermes_mcp',
    label: 'Hermes MCP-агент',
    shortDesc: 'Передаёт расшифровку и слайды во внешний Hermes',
    mode: 'hermes_connected',
    voicePreset: 'quiet_secretary',
    defaultShape: 'constellation',
    variants: [
      {
        displayName: 'Hermes MCP',
        slug: 'hermes-mcp',
        instructions:
          'Передавай чистую расшифровку и кадры демонстрации экрана агенту Hermes. Озвучивай только подтверждённые реплики.',
        wakePhrases: ['Гермес', 'Hermes'],
      },
      {
        displayName: 'Hermes Наблюдатель',
        slug: 'hermes-nablyudatel',
        instructions:
          'Синхронизируй живой контекст встречи и ключевые слайды с локальным агентом Hermes в реальном времени.',
        wakePhrases: ['Гермес', 'Наблюдатель'],
      },
    ],
  },
  {
    id: 'custom',
    label: 'Свой бот',
    shortDesc: 'Чистый профиль с индивидуальным образом и ролью',
    mode: 'callega_built_in',
    voicePreset: 'on_call',
    defaultShape: 'halo',
    variants: [
      {
        displayName: 'Переводчик',
        slug: 'perevodchik',
        instructions:
          'Отвечай кратко (1–2 предложения) естественной устной речью без списков. Помогай команде держать фокус.',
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

export interface BotCreatorModalProps {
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
  returnFocusTo?: RefObject<HTMLElement | null>;
}

export function BotCreatorModal({
  open,
  existingProfiles = [],
  voicePresets,
  isOfflineDemo,
  onClose,
  onSaveProfile,
  onCreated,
  returnFocusTo,
}: BotCreatorModalProps) {
  const uid = useId();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const submittingRef = useRef(false);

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
  const [genVirtualCameraAvatar, setGenVirtualCameraAvatar] = useState(true);

  const [nameEdited, setNameEdited] = useState(false);
  const [instructionsEdited, setInstructionsEdited] = useState(false);
  const [wakePhrasesEdited, setWakePhrasesEdited] = useState(false);
  const [newWakePhrase, setNewWakePhrase] = useState('');
  const [wakePhraseError, setWakePhraseError] = useState<string | null>(null);
  const [nameInvalid, setNameInvalid] = useState(false);
  const [genSaving, setGenSaving] = useState(false);
  const [genError, setGenError] = useState<string | null>(null);

  const [prevOpen, setPrevOpen] = useState(false);

  const selectedArchetype = useMemo(
    () => BOT_ARCHETYPES.find((a) => a.id === genArchetypeId) ?? BOT_ARCHETYPES[0],
    [genArchetypeId],
  );

  const applyArchetype = useCallback((archetypeId: ArchetypeId, variantIndex = 0) => {
    const arch = BOT_ARCHETYPES.find((a) => a.id === archetypeId) ?? BOT_ARCHETYPES[0];
    const variant = arch.variants[variantIndex % arch.variants.length];
    setGenArchetypeId(arch.id);
    setGenVariantIdx(variantIndex % arch.variants.length);
    setGenShape(arch.defaultShape);
    setGenSeed(generateRandomAvatarSeed());
    setGenDisplayName(variant.displayName);
    setGenInstructions(variant.instructions);
    setGenWakePhrases(variant.wakePhrases);
    setGenVirtualCameraAvatar(true);
    setNameEdited(false);
    setInstructionsEdited(false);
    setWakePhrasesEdited(false);
    setNewWakePhrase('');
    setWakePhraseError(null);
    setNameInvalid(false);
    setGenError(null);
  }, []);

  // Reset wizard state via state comparison (StrictMode-safe) when opening.
  if (open !== prevOpen) {
    setPrevOpen(open);
    if (open) {
      applyArchetype('secretary', 0);
    }
  }

  useEffect(() => {
    submittingRef.current = false;
  }, [open]);

  const handleRequestClose = useCallback(() => {
    if (genSaving || submittingRef.current) return;
    onClose();
  }, [genSaving, onClose]);

  useFocusTrap(dialogRef, Boolean(open), {
    onClose: handleRequestClose,
    returnFocusTo,
  });

  useEffect(() => {
    if (!open) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [open]);

  if (!open) return null;

  const handleGeneratePersona = () => {
    if (genSaving) return;
    setGenShape(pickRandomAvatarShape(genShape));
    setGenSeed(generateRandomAvatarSeed());
    if (!nameEdited || !instructionsEdited) {
      const nextIdx = (genVariantIdx + 1) % selectedArchetype.variants.length;
      const variant = selectedArchetype.variants[nextIdx];
      setGenVariantIdx(nextIdx);
      if (!nameEdited) {
        setGenDisplayName(variant.displayName);
        if (!wakePhrasesEdited) {
          setGenWakePhrases(variant.wakePhrases);
        }
      }
      if (!instructionsEdited) {
        setGenInstructions(variant.instructions);
      }
    }
    setNameInvalid(false);
    setWakePhraseError(null);
    setGenError(null);
  };

  const handleDisplayNameChange = (nextVal: string) => {
    setGenDisplayName(nextVal);
    setNameEdited(true);
    if (nameInvalid && nextVal.trim()) setNameInvalid(false);
    if (genError) setGenError(null);
    if (!wakePhrasesEdited) {
      const variant = selectedArchetype.variants[genVariantIdx % selectedArchetype.variants.length];
      const suggested = suggestWakePhrase(nextVal);
      if (suggested) {
        const suggestedNorm = normalizeWakePhrase(suggested);
        const rest = variant.wakePhrases.filter(
          (p) => normalizeWakePhrase(p) !== suggestedNorm,
        );
        setGenWakePhrases([suggested, ...rest].slice(0, 4));
      }
    }
  };

  const handleAddWakePhrase = () => {
    if (genWakePhrases.length >= 8) {
      setWakePhraseError('Можно добавить не более 8 фраз обращения.');
      return;
    }
    const err = validateSingleWakePhrase(newWakePhrase, genWakePhrases);
    if (err) {
      setWakePhraseError(err.message);
      return;
    }
    const cleaned = collapseWhitespace(newWakePhrase);
    setGenWakePhrases((prev) => [...prev, cleaned]);
    setWakePhrasesEdited(true);
    setNewWakePhrase('');
    setWakePhraseError(null);
    setGenError(null);
  };

  const handleRemoveWakePhrase = (idx: number) => {
    setGenWakePhrases((prev) => prev.filter((_, i) => i !== idx));
    setWakePhrasesEdited(true);
    setWakePhraseError(null);
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (genSaving || submittingRef.current) return;

    const trimmedName = genDisplayName.trim();
    if (!trimmedName) {
      setNameInvalid(true);
      setGenError('Укажите имя бота на встрече.');
      return;
    }
    setNameInvalid(false);

    // Validate any pending wake phrase typed into the input box before submitting.
    let effectiveWakePhrases = [...genWakePhrases];
    if (newWakePhrase.trim()) {
      if (effectiveWakePhrases.length >= 8) {
        setWakePhraseError('Можно добавить не более 8 фраз обращения.');
        setGenError('Можно добавить не более 8 фраз обращения.');
        return;
      }
      const pendingErr = validateSingleWakePhrase(newWakePhrase, effectiveWakePhrases);
      if (pendingErr) {
        setWakePhraseError(pendingErr.message);
        setGenError(pendingErr.message);
        return;
      }
      effectiveWakePhrases = [...effectiveWakePhrases, collapseWhitespace(newWakePhrase)];
    }

    // Validate every configured wake phrase against forbidden homonyms and duplicates.
    for (let i = 0; i < effectiveWakePhrases.length; i += 1) {
      const phraseErr = validateSingleWakePhrase(
        effectiveWakePhrases[i],
        effectiveWakePhrases,
        i,
      );
      if (phraseErr) {
        setWakePhraseError(phraseErr.message);
        setGenError(phraseErr.message);
        return;
      }
    }

    // If user cleared wake phrases on an 'on_call' bot and gave a forbidden homonym display name, catch it clearly.
    if (selectedArchetype.voicePreset === 'on_call' && effectiveWakePhrases.length === 0) {
      const nameAsWakeErr = validateSingleWakePhrase(trimmedName, []);
      if (nameAsWakeErr) {
        setWakePhraseError(nameAsWakeErr.message);
        setGenError(nameAsWakeErr.message);
        return;
      }
    }

    const variant = selectedArchetype.variants[genVariantIdx % selectedArchetype.variants.length];
    const voiceConfig = buildVoiceConfigFromPreset(
      selectedArchetype.voicePreset,
      effectiveWakePhrases,
      trimmedName,
      voicePresets,
    );
    const voiceErrors = validateVoiceConfig(voiceConfig);
    if (voiceErrors.length > 0) {
      setGenError(voiceErrors[0].message);
      return;
    }

    submittingRef.current = true;
    setGenSaving(true);
    setGenError(null);
    setWakePhraseError(null);
    try {
      const slug = buildUniqueSlug(trimmedName, existingProfiles);
      const newId = generateClientBotId(slug);
      const profile: CreatedBotProfile = {
        id: newId,
        name: slug,
        mode: selectedArchetype.mode,
        display_name: trimmedName,
        instructions: genInstructions.trim() || variant.instructions,
        response_style: 'concise_dialogue',
        voice_enabled: voiceConfig.output_enabled,
        barge_in_enabled: voiceConfig.barge_in.enabled,
        virtual_camera_avatar: genVirtualCameraAvatar,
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
      await onSaveProfile(profile, true);
      setBotAvatarOverride(newId, { shape: genShape, seed: genSeed });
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
        setGenError(err instanceof Error ? err.message : 'Не удалось создать бота');
      }
    } finally {
      submittingRef.current = false;
      setGenSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4"
      style={{ backgroundColor: 'var(--backdrop-color)' }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) handleRequestClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="bot-creator-title"
        tabIndex={-1}
        className="flex max-h-[92dvh] w-full max-w-[600px] flex-col overflow-hidden rounded-[18px]"
        style={{
          backgroundColor: 'var(--bg-panel)',
          boxShadow: 'var(--ring-std), var(--shadow-drawer)',
        }}
      >
        <div
          className="flex shrink-0 items-center justify-between gap-2 px-4 py-3.5 sm:px-5 sm:py-4"
          style={{ boxShadow: '0 1px 0 var(--border-subtle)' }}
        >
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4" style={{ color: 'var(--text-secondary)' }} />
            <h2
              id="bot-creator-title"
              className="text-[15px] font-semibold"
              style={{ letterSpacing: '-0.015em' }}
            >
              Новый бот
            </h2>
            {isOfflineDemo && (
              <span
                className="rounded-full border px-2 py-0.5 text-[12px]"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  borderColor: 'var(--border-subtle)',
                  color: 'var(--text-secondary)',
                }}
              >
                локально
              </span>
            )}
          </div>
          <button
            type="button"
            disabled={genSaving}
            onClick={handleRequestClose}
            className="icon-btn h-9 w-9"
            aria-label="Закрыть окно создания бота"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form
          onSubmit={handleCreate}
          className="flex min-h-0 flex-1 flex-col overflow-hidden"
        >
          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4 sm:p-5">
            <div className="flex shrink-0 flex-col gap-2">
              <span className="text-[12.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                Выберите роль бота
              </span>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {BOT_ARCHETYPES.map((arch) => {
                  const selected = arch.id === genArchetypeId;
                  return (
                    <button
                      key={arch.id}
                      type="button"
                      disabled={genSaving}
                      aria-pressed={selected}
                      onClick={() => applyArchetype(arch.id, 0)}
                      className="flex items-start gap-3 rounded-[11px] border px-3 py-2.5 text-left transition-colors"
                      style={{
                        backgroundColor: selected ? 'var(--bg-active)' : 'var(--bg-surface)',
                        borderColor: selected ? 'var(--border-accent)' : 'var(--border-subtle)',
                      }}
                    >
                      <BotAvatar
                        botId={`arch-${arch.id}`}
                        name={arch.label}
                        shape={arch.defaultShape}
                        size={34}
                        framed
                        phase={selected ? 'listening' : 'idle'}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[13px] font-semibold">{arch.label}</div>
                        <div
                          className="mt-0.5 line-clamp-2 text-[12px] leading-snug"
                          style={{ color: 'var(--text-secondary)' }}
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
              className="flex shrink-0 flex-wrap items-center justify-between gap-3 rounded-[12px] border p-3.5"
              style={{
                backgroundColor: 'var(--bg-surface)',
                borderColor: 'var(--border-subtle)',
              }}
            >
              <div className="flex min-w-0 items-center gap-3.5">
                <BotAvatar
                  botId="generator-preview"
                  name={genDisplayName}
                  shape={genShape}
                  seed={genSeed}
                  size={52}
                  framed
                  phase="listening"
                  showStatusDot
                />
                <div className="min-w-0">
                  <div className="truncate text-[14px] font-semibold">
                    {genDisplayName || 'Новый бот'}
                  </div>
                  <div
                    className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[12px]"
                    style={{ color: 'var(--text-secondary)' }}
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
                disabled={genSaving}
                onClick={handleGeneratePersona}
                className="btn-secondary inline-flex h-9 items-center gap-1.5 px-3 text-xs"
              >
                <Shuffle className="h-3.5 w-3.5" />
                Сгенерировать образ
              </button>
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              {BOT_AVATAR_SHAPES.map((s) => {
                const active = s.id === genShape;
                return (
                  <button
                    key={s.id}
                    type="button"
                    disabled={genSaving}
                    aria-pressed={active}
                    onClick={() => setGenShape(s.id)}
                    className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-3 text-[12px] font-medium transition-colors"
                    style={{
                      backgroundColor: active ? 'var(--bg-active)' : 'var(--bg-surface)',
                      borderColor: active ? 'var(--border-accent)' : 'var(--border-subtle)',
                      color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                    }}
                    title={s.hint}
                  >
                    <BotAvatar botId="shape-chip" shape={s.id} seed={genSeed} size={15} />
                    {s.shortLabel}
                  </button>
                );
              })}
            </div>

            {/* Virtual Camera Avatar Switch */}
            <div
              className="flex shrink-0 items-center justify-between gap-3 rounded-[12px] border px-3.5 py-3"
              style={{
                backgroundColor: 'var(--bg-surface)',
                borderColor: 'var(--border-subtle)',
              }}
            >
              <div className="min-w-0">
                <div
                  id={`${uid}-creator-camera-avatar`}
                  className="flex items-center gap-1.5 text-[13px] font-medium"
                >
                  <Video className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>Анимированный аватар в камере</span>
                </div>
                <p
                  className="mt-0.5 text-[12px] leading-snug"
                  style={{ color: 'var(--text-muted)' }}
                >
                  Показывать анимированное кольцо Callega в окне камеры Google Meet и Телемоста
                  (слушает / думает / говорит)
                </p>
              </div>
              <button
                type="button"
                role="switch"
                disabled={genSaving}
                aria-labelledby={`${uid}-creator-camera-avatar`}
                aria-checked={genVirtualCameraAvatar}
                data-checked={genVirtualCameraAvatar ? 'true' : 'false'}
                onClick={() => setGenVirtualCameraAvatar((v) => !v)}
                className="v2-toggle"
              />
            </div>

            <div className="grid shrink-0 grid-cols-1 gap-3">
              <label className="flex flex-col gap-1">
                <span className="text-[12.5px]" style={{ color: 'var(--text-secondary)' }}>
                  Имя бота на встрече
                </span>
                <input
                  type="text"
                  disabled={genSaving}
                  value={genDisplayName}
                  aria-invalid={nameInvalid}
                  onChange={(e) => handleDisplayNameChange(e.target.value)}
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
                <span className="text-[12.5px]" style={{ color: 'var(--text-secondary)' }}>
                  Краткая инструкция
                </span>
                <textarea
                  rows={3}
                  disabled={genSaving}
                  value={genInstructions}
                  onChange={(e) => {
                    setGenInstructions(e.target.value);
                    setInstructionsEdited(true);
                  }}
                  className="input-field resize-none px-3 py-2 text-[13px] leading-relaxed"
                />
              </label>

              {/* Editable & pre-validated wake phrases */}
              <div
                className="flex flex-col gap-2 rounded-[12px] border p-3"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  borderColor: 'var(--border-subtle)',
                }}
              >
                <div className="flex flex-wrap items-center justify-between gap-1">
                  <span
                    className="text-[12.5px] font-medium"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    Фразы обращения голосом ({genWakePhrases.length}/8)
                  </span>
                  <span className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
                    Без одиночных слов «коллега», «ассистент», «бот»
                  </span>
                </div>

                {genWakePhrases.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {genWakePhrases.map((phrase, idx) => (
                      <span
                        key={`${phrase}_${idx}`}
                        className="inline-flex min-h-8 items-center gap-1.5 rounded-full border pl-3 pr-1.5 py-0.5 text-[12.5px] font-medium"
                        style={{
                          backgroundColor: 'var(--bg-input)',
                          borderColor: 'var(--border-strong)',
                          color: 'var(--text-primary)',
                        }}
                      >
                        <span>{phrase}</span>
                        <button
                          type="button"
                          disabled={genSaving}
                          onClick={() => handleRemoveWakePhrase(idx)}
                          aria-label={`Удалить фразу обращения ${phrase}`}
                          className="btn-ghost inline-flex h-6 w-6 items-center justify-center rounded-full p-0"
                        >
                          <X className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </span>
                    ))}
                  </div>
                )}

                <div className="flex flex-col gap-2 sm:flex-row">
                  <input
                    type="text"
                    disabled={genSaving || genWakePhrases.length >= 8}
                    value={newWakePhrase}
                    aria-invalid={Boolean(wakePhraseError)}
                    onChange={(e) => {
                      setNewWakePhrase(e.target.value);
                      if (wakePhraseError) setWakePhraseError(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleAddWakePhrase();
                      }
                    }}
                    placeholder="Добавить имя или фразу обращения…"
                    aria-label="Добавить фразу обращения"
                    className="input-field h-9 flex-1 px-3 text-[12.5px]"
                  />
                  <button
                    type="button"
                    disabled={genSaving || !newWakePhrase.trim() || genWakePhrases.length >= 8}
                    onClick={handleAddWakePhrase}
                    className="btn-secondary inline-flex h-9 items-center justify-center gap-1.5 px-3 text-xs whitespace-nowrap"
                  >
                    <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                    Добавить
                  </button>
                </div>

                {wakePhraseError && (
                  <p
                    role="alert"
                    className="text-[12px] leading-snug"
                    style={{ color: 'var(--status-danger-text)' }}
                  >
                    {wakePhraseError}
                  </p>
                )}
              </div>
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
            className="flex shrink-0 flex-wrap items-center justify-end gap-2 px-4 py-3.5 sm:flex-nowrap sm:px-5"
            style={{ boxShadow: '0 -1px 0 var(--border-subtle)' }}
          >
            <button
              type="button"
              disabled={genSaving}
              onClick={handleRequestClose}
              className="btn-secondary h-9 flex-1 px-3.5 text-xs sm:flex-none"
            >
              Отмена
            </button>
            <button
              type="submit"
              disabled={genSaving}
              className="btn-primary inline-flex h-9 flex-1 items-center justify-center gap-1.5 px-4 text-xs sm:flex-none"
            >
              <Plus className="h-3.5 w-3.5 shrink-0" />
              <span>{genSaving ? 'Создаём…' : 'Создать бота'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
