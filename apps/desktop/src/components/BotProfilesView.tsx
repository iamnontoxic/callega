import { useEffect, useMemo, useState } from 'react';
import {
  Check,
  Copy,
  Plus,
  Settings,
  Shuffle,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { CallegaApiError } from '../api/client';
import type {
  BotMode,
  BotProfile,
  BotProfileItem,
  ConnectionMode,
  CreateHermesBindingRequest,
  HermesBinding,
  HermesStatusResponse,
  VoiceDefaultsV1,
  VoicePresetDescriptor,
  VoicePresetId,
} from '../api/types';
import {
  BOT_AVATAR_SHAPES,
  avatarShapeMeta,
  generateRandomAvatarSeed,
  getBotAvatarOverride,
  pickRandomAvatarShape,
  setBotAvatarOverride,
  type BotAvatarPhase,
  type BotAvatarShape,
} from '../utils/botAvatar';
import {
  buildVoiceConfigFromPreset,
  detectVoicePresetId,
  formatConflictError,
  presetLabel,
} from '../utils/voicePresets';
import { BotAvatar } from './BotAvatar';
import { BotSettingsModal } from './BotSettingsModal';

interface BotProfilesViewProps {
  profiles: BotProfileItem[];
  voicePresets: VoicePresetDescriptor[];
  voiceDefaults: VoiceDefaultsV1;
  hermesStatus: HermesStatusResponse;
  connectionMode: ConnectionMode;
  isOfflineDemo: boolean;
  onSaveProfile: (
    profile: BotProfile,
    isNew: boolean,
    ifMatch?: number | string | null,
  ) => Promise<void>;
  onDeleteProfile: (botId: string) => Promise<void>;
  onSaveVoiceDefaults: (presetId: VoicePresetId) => Promise<void>;
  onRefreshHermesStatus: () => Promise<void>;
  onReconnect: () => void;
  onCreateHermesBinding: (req: CreateHermesBindingRequest) => Promise<HermesBinding>;
  onRevokeHermesBinding: (bindingId: string) => Promise<void>;
}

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
        displayName: 'Секретарь Callega',
        slug: 'meeting-secretary',
        instructions:
          'Внимательно слушай созвон и фиксируй решения, дедлайны и ответственных. Отвечай голосом только по прямой команде.',
        wakePhrases: ['секретарь', 'коллега'],
      },
      {
        displayName: 'Протоколист',
        slug: 'minutes-keeper',
        instructions:
          'Собирай структурированное резюме встречи без воды: договорённости, открытые вопросы и следующие шаги.',
        wakePhrases: ['протоколист', 'запиши итог'],
      },
      {
        displayName: 'Заметчик',
        slug: 'call-notetaker',
        instructions:
          'Веди чистый конспект обсуждения, выделяй конкретные имена и даты. Не перебивай участников.',
        wakePhrases: ['заметчик', 'callega'],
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
        displayName: 'Техлид Ассистент',
        slug: 'techlead-assistant',
        instructions:
          'Отвечай как прагматичный техлид: кратко (1–2 фразы), подсвечивай узкие места, риски миграций и контракты API.',
        wakePhrases: ['техлид', 'архитектор'],
      },
      {
        displayName: 'Архитектор',
        slug: 'systems-architect',
        instructions:
          'Оценивай технические решения на простоту, отказоустойчивость и стоимость поддержки. Говори ёмко и без markdown.',
        wakePhrases: ['архитектор', 'система'],
      },
      {
        displayName: 'Ревьюер',
        slug: 'code-reviewer',
        instructions:
          'Отслеживай регрессии, несогласованные интерфейсы и незакрытые edge-cases во время инженерных синкапов.',
        wakePhrases: ['ревьюер', 'техлид'],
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
        displayName: 'Продакт Аналитик',
        slug: 'product-analyst',
        instructions:
          'Фиксируй пользовательскую ценность, критерии приёмки и метрики успеха. Уточняй скоуп короткими вопросами.',
        wakePhrases: ['аналитик', 'продакт'],
      },
      {
        displayName: 'Скоуп-лид',
        slug: 'scope-lead',
        instructions:
          'Отделяй MVP от идей на будущее, фиксируй гипотезы и критерии релиза в 1–2 устных фразах.',
        wakePhrases: ['продакт', 'скоуп'],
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
        slug: 'hermes-mcp-agent',
        instructions:
          'Передавай чистый транскрипт и кадры демонстрации экрана агенту Hermes через MCP. Озвучивай только подтверждённые команды.',
        wakePhrases: ['гермес', 'hermes'],
      },
      {
        displayName: 'Hermes Наблюдатель',
        slug: 'hermes-observer',
        instructions:
          'Синхронизируй живой контекст встречи и ключевые слайды с локальным агентом Hermes в режиме реального времени.',
        wakePhrases: ['hermes', 'агент'],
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
        displayName: 'Callega Коллега',
        slug: 'callega-custom',
        instructions:
          'Отвечай кратко (1–2 предложения) естественной устной речью без списков и markdown. Помогай команде держать фокус.',
        wakePhrases: ['коллега', 'callega'],
      },
      {
        displayName: 'Ассистент Встречи',
        slug: 'meeting-copilot',
        instructions:
          'Слушай обсуждение, отвечай по делу на прямые обращения и фиксируй ключевые выводы.',
        wakePhrases: ['ассистент', 'коллега'],
      },
    ],
  },
];

function slugify(input: string): string {
  const normalized = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9а-яё]+/gi, '-')
    .replace(/^-+|-+$/g, '');
  return normalized.slice(0, 32) || 'callega-bot';
}

function generateClientBotId(slug: string): string {
  const safe = slug.replace(/[^a-z0-9_-]/gi, '').slice(0, 18) || 'bot';
  const rand = Math.random().toString(36).slice(2, 6);
  return `bot_${safe}_${Date.now().toString(36).slice(-4)}${rand}`;
}

export function BotProfilesView({
  profiles,
  voicePresets,
  voiceDefaults: _voiceDefaults,
  hermesStatus,
  connectionMode: _connectionMode,
  isOfflineDemo,
  onSaveProfile,
  onDeleteProfile,
  onSaveVoiceDefaults: _onSaveVoiceDefaults,
  onRefreshHermesStatus,
  onReconnect: _onReconnect,
  onCreateHermesBinding,
  onRevokeHermesBinding,
}: BotProfilesViewProps) {
  void _voiceDefaults;
  void _connectionMode;
  void _onSaveVoiceDefaults;
  void _onReconnect;

  const [editingBotId, setEditingBotId] = useState<string | null>(null);
  const [generatorOpen, setGeneratorOpen] = useState(false);
  const [busyCardId, setBusyCardId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [pageNotice, setPageNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  // Generator state
  const [genArchetypeId, setGenArchetypeId] = useState<ArchetypeId>('secretary');
  const [genVariantIdx, setGenVariantIdx] = useState(0);
  const [genShape, setGenShape] = useState<BotAvatarShape>('orb');
  const [genSeed, setGenSeed] = useState<string>(() => generateRandomAvatarSeed());
  const [genDisplayName, setGenDisplayName] = useState('Секретарь Callega');
  const [genInstructions, setGenInstructions] = useState(
    BOT_ARCHETYPES[0].variants[0].instructions,
  );
  const [genWakePhrases, setGenWakePhrases] = useState<string[]>(
    BOT_ARCHETYPES[0].variants[0].wakePhrases,
  );
  const [genSaving, setGenSaving] = useState(false);
  const [genError, setGenError] = useState<string | null>(null);

  const editingProfile = useMemo(
    () => profiles.find((item) => item.profile.id === editingBotId)?.profile ?? null,
    [profiles, editingBotId],
  );

  const activeBindingsByBot = useMemo(() => {
    const map = new Map<string, HermesBinding>();
    for (const binding of hermesStatus.bindings) {
      if (binding.status !== 'revoked' && !map.has(binding.callega_profile_id)) {
        map.set(binding.callega_profile_id, binding);
      }
    }
    return map;
  }, [hermesStatus.bindings]);

  const selectedArchetype = useMemo(
    () => BOT_ARCHETYPES.find((a) => a.id === genArchetypeId) ?? BOT_ARCHETYPES[0],
    [genArchetypeId],
  );

  useEffect(() => {
    if (!generatorOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setGeneratorOpen(false);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [generatorOpen]);

  const applyArchetypeToGenerator = (archetypeId: ArchetypeId, variantIndex = 0) => {
    const arch = BOT_ARCHETYPES.find((a) => a.id === archetypeId) ?? BOT_ARCHETYPES[0];
    const variant = arch.variants[variantIndex % arch.variants.length];
    setGenArchetypeId(arch.id);
    setGenVariantIdx(variantIndex % arch.variants.length);
    setGenShape(arch.defaultShape);
    setGenSeed(generateRandomAvatarSeed());
    setGenDisplayName(variant.displayName);
    setGenInstructions(variant.instructions);
    setGenWakePhrases(variant.wakePhrases);
    setGenError(null);
  };

  const handleOpenGenerator = () => {
    applyArchetypeToGenerator('secretary', 0);
    setGeneratorOpen(true);
  };

  const handleGeneratePersona = () => {
    const nextIdx = (genVariantIdx + 1) % selectedArchetype.variants.length;
    const variant = selectedArchetype.variants[nextIdx];
    setGenVariantIdx(nextIdx);
    setGenShape(pickRandomAvatarShape(genShape));
    setGenSeed(generateRandomAvatarSeed());
    setGenDisplayName(variant.displayName);
    setGenInstructions(variant.instructions);
    setGenWakePhrases(variant.wakePhrases);
    setGenError(null);
  };

  const handleCreateFromGenerator = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = genDisplayName.trim();
    if (!trimmedName) {
      setGenError('Укажите имя бота.');
      return;
    }
    setGenSaving(true);
    setGenError(null);
    try {
      const variant = selectedArchetype.variants[genVariantIdx % selectedArchetype.variants.length];
      const slug = slugify(variant.slug || trimmedName);
      const newId = generateClientBotId(slug);
      const voiceConfig = buildVoiceConfigFromPreset(
        selectedArchetype.voicePreset,
        genWakePhrases,
        trimmedName,
        voicePresets,
      );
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
      setGeneratorOpen(false);
      setPageNotice({
        kind: 'ok',
        text: `Бот «${trimmedName}» создан${isOfflineDemo ? ' (демо)' : ''}.`,
      });
    } catch (err) {
      setGenError(
        err instanceof CallegaApiError
          ? formatConflictError(err.code, err.message)
          : err instanceof Error
            ? err.message
            : 'Не удалось создать бота',
      );
    } finally {
      setGenSaving(false);
    }
  };

  const handleDuplicate = async (item: BotProfileItem) => {
    const src = item.profile;
    setBusyCardId(src.id);
    setPageNotice(null);
    try {
      const copyName = `${src.display_name || src.name} (копия)`;
      const newId = generateClientBotId(src.name);
      const existingOverride = getBotAvatarOverride(src.id);
      if (existingOverride) {
        setBotAvatarOverride(newId, {
          shape: existingOverride.shape,
          seed: generateRandomAvatarSeed(),
        });
      }
      await onSaveProfile(
        {
          ...src,
          id: newId,
          name: `${slugify(src.name)}-copy`,
          display_name: copyName,
          profile_revision: 1,
        },
        true,
      );
      setPageNotice({ kind: 'ok', text: `Создана копия «${copyName}».` });
    } catch (err) {
      setPageNotice({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Не удалось продублировать бота',
      });
    } finally {
      setBusyCardId(null);
    }
  };

  const handleQuickDelete = async (botId: string) => {
    setBusyCardId(botId);
    setPageNotice(null);
    try {
      await onDeleteProfile(botId);
      setBotAvatarOverride(botId, null);
      setConfirmDeleteId(null);
      setPageNotice({ kind: 'ok', text: 'Профиль удалён.' });
    } catch (err) {
      setPageNotice({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Не удалось удалить профиль',
      });
    } finally {
      setBusyCardId(null);
    }
  };

  return (
    <div className="mx-auto flex min-h-0 w-full max-w-[1060px] flex-1 flex-col gap-5 px-4 py-6 sm:px-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2.5">
            <h1
              className="text-[17px] font-semibold"
              style={{ letterSpacing: '-0.02em' }}
            >
              Боты и агенты
            </h1>
            <span
              className="font-mono-tabular rounded-full px-2 py-0.5 text-[11px]"
              style={{
                backgroundColor: 'var(--bg-surface)',
                color: 'var(--text-secondary)',
                boxShadow: 'var(--ring-subtle)',
              }}
            >
              {profiles.length}
            </span>
          </div>
          <p className="mt-0.5 text-[12.5px]" style={{ color: 'var(--text-muted)' }}>
            Генеративные образы, голосовой режим и подключение Hermes MCP
          </p>
        </div>

        <button
          type="button"
          onClick={handleOpenGenerator}
          className="btn-primary inline-flex h-9 items-center gap-1.5 px-3.5 text-[12.5px]"
        >
          <Plus className="h-4 w-4" />
          Создать бота
        </button>
      </div>

      {pageNotice && (
        <div
          role="status"
          className="flex items-center justify-between gap-2 rounded-[10px] px-3.5 py-2 text-xs"
          style={{
            backgroundColor:
              pageNotice.kind === 'ok' ? 'var(--status-live-bg)' : 'var(--status-danger-bg)',
            color:
              pageNotice.kind === 'ok' ? 'var(--status-live-text)' : 'var(--status-danger-text)',
          }}
        >
          <span>{pageNotice.text}</span>
          <button
            type="button"
            onClick={() => setPageNotice(null)}
            className="cursor-pointer border-0 bg-transparent p-0.5 opacity-70 hover:opacity-100"
            aria-label="Скрыть уведомление"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {profiles.length === 0 ? (
        <div
          className="v2-card flex flex-col items-center justify-center gap-3 px-6 py-14 text-center"
        >
          <BotAvatar botId="empty-bot" name="Callega" size={52} framed phase="idle" />
          <div className="text-[14px] font-medium">Пока нет ни одного бота</div>
          <p className="max-w-[360px] text-[12.5px]" style={{ color: 'var(--text-muted)' }}>
            Сгенерируйте готового секретаря, техлида или Hermes MCP-агента в два клика.
          </p>
          <button
            type="button"
            onClick={handleOpenGenerator}
            className="btn-primary mt-1 inline-flex h-9 items-center gap-1.5 px-4 text-[12.5px]"
          >
            <Plus className="h-4 w-4" />
            Создать бота
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {profiles.map((item) => {
            const p = item.profile;
            const preset = detectVoicePresetId(p.voice_config);
            const binding = activeBindingsByBot.get(p.id) ?? null;
            const isHermes = p.mode === 'hermes_connected';
            const phase: BotAvatarPhase =
              isHermes && binding?.status === 'connected'
                ? 'listening'
                : p.voice_config.activation === 'open'
                  ? 'listening'
                  : 'idle';
            const isBusy = busyCardId === p.id;
            const isConfirmingDel = confirmDeleteId === p.id;

            return (
              <article
                key={p.id}
                className="v2-card group relative flex flex-col justify-between gap-4 p-4 transition-colors"
              >
                <div
                  className="absolute top-3 right-3 flex items-center gap-1 opacity-100 transition-opacity sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100"
                >
                  {isConfirmingDel ? (
                    <div
                      className="flex items-center gap-1 rounded-[8px] px-1.5 py-1"
                      style={{
                        backgroundColor: 'var(--bg-elevated)',
                        boxShadow: 'var(--ring-std)',
                      }}
                    >
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleQuickDelete(p.id)}
                        className="danger-icon h-6 w-6"
                        title="Подтвердить удаление"
                        aria-label="Подтвердить удаление"
                      >
                        <Check className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(null)}
                        className="icon-btn h-6 w-6"
                        title="Отмена"
                        aria-label="Отмена удаления"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                  ) : (
                    <>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleDuplicate(item)}
                        className="icon-btn h-7 w-7"
                        title="Дублировать бота"
                        aria-label={`Дублировать ${p.display_name || p.name}`}
                      >
                        <Copy className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => setConfirmDeleteId(p.id)}
                        className="danger-icon h-7 w-7"
                        title="Удалить бота"
                        aria-label={`Удалить ${p.display_name || p.name}`}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </>
                  )}
                </div>

                <div className="flex items-start gap-3.5 pr-14">
                  <BotAvatar
                    botId={p.id}
                    name={p.display_name || p.name}
                    size={48}
                    framed
                    phase={phase}
                    showStatusDot
                  />
                  <div className="min-w-0 flex-1 pt-0.5">
                    <h2 className="truncate text-[14px] font-semibold">
                      {p.display_name || p.name}
                    </h2>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5">
                      <span
                        className="inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[10.5px] font-medium"
                        style={{
                          backgroundColor: 'var(--bg-surface)',
                          color: 'var(--text-secondary)',
                          boxShadow: 'var(--ring-subtle)',
                        }}
                      >
                        {isHermes && (
                          <span
                            className="v2-dot"
                            style={{
                              width: 5,
                              height: 5,
                              backgroundColor:
                                binding?.status === 'connected'
                                  ? 'var(--status-live-dot)'
                                  : 'var(--text-muted)',
                            }}
                          />
                        )}
                        {isHermes ? 'Hermes MCP' : 'Встроенный'}
                      </span>
                    </div>
                  </div>
                </div>

                <p
                  className="line-clamp-2 min-h-[36px] text-[12px] leading-[1.5]"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {p.instructions || 'Готов к подключению в Google Meet и Яндекс Телемост.'}
                </p>

                <div
                  className="flex items-center justify-between gap-2 border-t pt-3"
                  style={{ borderColor: 'var(--border-subtle)' }}
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span
                      className="truncate rounded-full px-2.5 py-1 text-[11px] font-medium"
                      style={{
                        backgroundColor: 'var(--bg-surface)',
                        color: 'var(--text-secondary)',
                        boxShadow: 'var(--ring-subtle)',
                      }}
                      title={`Голосовой режим: ${presetLabel(preset)}`}
                    >
                      {presetLabel(preset)}
                    </span>
                    {p.voice_config.wake_phrases.length > 0 &&
                      p.voice_config.activation === 'wake_phrase' && (
                        <span
                          className="font-mono-tabular hidden truncate text-[10.5px] sm:inline"
                          style={{ color: 'var(--text-muted)' }}
                          title={`Фразы вызова: ${p.voice_config.wake_phrases.join(', ')}`}
                        >
                          «{p.voice_config.wake_phrases[0]}»
                        </span>
                      )}
                  </div>

                  <button
                    type="button"
                    onClick={() => setEditingBotId(p.id)}
                    className="btn-secondary inline-flex h-8 shrink-0 items-center gap-1.5 px-2.5 text-[12px]"
                    title="Настроить образ, голос и параметры бота"
                    aria-label={`Настроить ${p.display_name || p.name}`}
                  >
                    <Settings className="h-3.5 w-3.5" />
                    Настроить
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {generatorOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4"
          style={{ backgroundColor: 'var(--backdrop-color)' }}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setGeneratorOpen(false);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="bot-generator-title"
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
                  id="bot-generator-title"
                  className="text-[14.5px] font-semibold"
                  style={{ letterSpacing: '-0.015em' }}
                >
                  Генератор бота
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setGeneratorOpen(false)}
                className="icon-btn h-7 w-7"
                aria-label="Закрыть генератор"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>

            <form
              onSubmit={handleCreateFromGenerator}
              className="flex min-h-0 flex-1 flex-col overflow-hidden"
            >
              <div className="flex flex-1 flex-col gap-4 overflow-y-auto p-5">
                <div className="flex flex-col gap-2">
                  <span className="text-[11.5px] font-medium" style={{ color: 'var(--text-muted)' }}>
                    Выберите архетип
                  </span>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {BOT_ARCHETYPES.map((arch) => {
                      const selected = arch.id === genArchetypeId;
                      return (
                        <button
                          key={arch.id}
                          type="button"
                          onClick={() => applyArchetypeToGenerator(arch.id, 0)}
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
                  className="flex flex-wrap items-center justify-between gap-3 rounded-[12px] p-3.5"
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
                      <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                        <span>{avatarShapeMeta(genShape).label}</span>
                        <span>·</span>
                        <span>{selectedArchetype.mode === 'hermes_connected' ? 'Hermes MCP' : 'Встроенный'}</span>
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

                <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
                  {BOT_AVATAR_SHAPES.map((s) => {
                    const active = s.id === genShape;
                    return (
                      <button
                        key={s.id}
                        type="button"
                        onClick={() => setGenShape(s.id)}
                        className="inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] transition-colors"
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

                <div className="grid grid-cols-1 gap-3">
                  <label className="flex flex-col gap-1">
                    <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                      Имя бота на встрече
                    </span>
                    <input
                      type="text"
                      value={genDisplayName}
                      onChange={(e) => setGenDisplayName(e.target.value)}
                      placeholder="Секретарь Callega"
                      className="input-field h-9 px-3 text-[13px]"
                    />
                  </label>

                  <label className="flex flex-col gap-1">
                    <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                      Краткая инструкция
                    </span>
                    <textarea
                      rows={3}
                      value={genInstructions}
                      onChange={(e) => setGenInstructions(e.target.value)}
                      className="input-field resize-none px-3 py-2 text-[12.5px] leading-relaxed"
                    />
                  </label>

                  {genWakePhrases.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px]" style={{ color: 'var(--text-muted)' }}>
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

                {genError && (
                  <div
                    role="alert"
                    className="rounded-[8px] px-3 py-2 text-xs"
                    style={{
                      backgroundColor: 'var(--status-danger-bg)',
                      color: 'var(--status-danger-text)',
                    }}
                  >
                    {genError}
                  </div>
                )}
              </div>

              <div
                className="flex items-center justify-end gap-2 px-5 py-3.5"
                style={{ boxShadow: '0 -1px 0 var(--border-subtle)' }}
              >
                <button
                  type="button"
                  onClick={() => setGeneratorOpen(false)}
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
      )}

      <BotSettingsModal
        profile={editingProfile}
        voicePresets={voicePresets}
        hermesStatus={hermesStatus}
        isOfflineDemo={isOfflineDemo}
        onClose={() => setEditingBotId(null)}
        onSaveProfile={onSaveProfile}
        onDeleteProfile={onDeleteProfile}
        onRefreshHermesStatus={onRefreshHermesStatus}
        onCreateHermesBinding={onCreateHermesBinding}
        onRevokeHermesBinding={onRevokeHermesBinding}
      />
    </div>
  );
}
