import { useMemo, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Lock,
  Mic,
  MicOff,
  Plus,
  RotateCcw,
  Sparkles,
  Volume2,
  X,
} from 'lucide-react';
import type {
  BackchannelPolicy,
  BargeInSensitivity,
  EotMode,
  ResponseStyle,
  ThinkingPolicy,
  VoiceActivationMode,
  VoiceModeConfig,
  VoicePresetDescriptor,
  VoicePresetId,
} from '../api/types';
import {
  CANONICAL_VOICE_PRESETS,
  bargeInSensitivityLabel,
  buildVoiceConfigFromPreset,
  collapseWhitespace,
  detectVoicePresetId,
  presetLabel,
  suggestWakePhrase,
  testWakePhraseMatch,
  validateVoiceConfig,
} from '../utils/voicePresets';

interface VoiceModeEditorProps {
  value: VoiceModeConfig;
  onChange: (next: VoiceModeConfig) => void;
  displayName?: string;
  presetsCatalog?: VoicePresetDescriptor[];
  disabled?: boolean;
  compact?: boolean;
}

const PRESET_EXAMPLES: Record<Exclude<VoicePresetId, 'custom'>, string> = {
  quiet_secretary: 'Молчит сам, записывает всё; произносит только явные команды say.',
  on_call: '«Коллега Ассистент, какая дата?» → отвечает; «Угу» → молчит; окно 10 с.',
  open_dialogue: 'Отвечает на законченные вопросы без имени; один открытый бот на комнату.',
};

export function VoiceModeEditor({
  value,
  onChange,
  displayName = '',
  presetsCatalog,
  disabled = false,
  compact = false,
}: VoiceModeEditorProps) {
  const [newPhrase, setNewPhrase] = useState('');
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [sampleUtterance, setSampleUtterance] = useState('');

  const presets = useMemo(
    () => (presetsCatalog && presetsCatalog.length > 0 ? presetsCatalog : CANONICAL_VOICE_PRESETS),
    [presetsCatalog],
  );

  const detectedPreset = useMemo(() => detectVoicePresetId(value), [value]);
  const validationErrors = useMemo(() => validateVoiceConfig(value), [value]);
  const suggestedName = useMemo(() => suggestWakePhrase(displayName), [displayName]);

  const sampleResult = useMemo(() => {
    if (!sampleUtterance.trim()) return null;
    return testWakePhraseMatch(sampleUtterance, value.wake_phrases);
  }, [sampleUtterance, value.wake_phrases]);

  const updateConfig = (updater: (prev: VoiceModeConfig) => VoiceModeConfig) => {
    const updated = updater(value);
    const preset_id = detectVoicePresetId(updated);
    onChange({ ...updated, preset_id });
  };

  const handleSelectPreset = (presetId: Exclude<VoicePresetId, 'custom'>) => {
    const next = buildVoiceConfigFromPreset(
      presetId,
      value.wake_phrases,
      displayName,
      presets,
    );
    onChange(next);
  };

  const handleRestorePreset = () => {
    const fallbackPreset: Exclude<VoicePresetId, 'custom'> =
      value.activation === 'open'
        ? 'open_dialogue'
        : value.activation === 'wake_phrase'
          ? 'on_call'
          : 'quiet_secretary';
    handleSelectPreset(fallbackPreset);
  };

  const handleAddPhrase = () => {
    const cleaned = collapseWhitespace(newPhrase);
    if (!cleaned) return;
    updateConfig((prev) => ({
      ...prev,
      wake_phrases: [...prev.wake_phrases, cleaned],
    }));
    setNewPhrase('');
  };

  const handleRemovePhrase = (idx: number) => {
    updateConfig((prev) => ({
      ...prev,
      wake_phrases: prev.wake_phrases.filter((_, i) => i !== idx),
    }));
  };

  const handleAddSuggested = () => {
    if (!suggestedName) return;
    if (value.wake_phrases.some((p) => p.toLowerCase() === suggestedName.toLowerCase())) return;
    updateConfig((prev) => ({
      ...prev,
      wake_phrases: [...prev.wake_phrases, suggestedName],
    }));
  };

  const handleToggleOutput = (enabled: boolean) => {
    updateConfig((prev) => ({
      ...prev,
      output_enabled: enabled,
      activation: enabled ? prev.activation : 'off',
      active_window_ms: enabled ? prev.active_window_ms : 0,
    }));
  };

  const handleActivationChange = (activation: VoiceActivationMode) => {
    updateConfig((prev) => {
      let wake_phrases = prev.wake_phrases;
      if (activation === 'wake_phrase' && wake_phrases.length === 0 && suggestedName) {
        wake_phrases = [suggestedName];
      }
      return {
        ...prev,
        output_enabled: activation === 'off' ? prev.output_enabled : true,
        activation,
        wake_phrases,
        active_window_ms:
          activation === 'wake_phrase'
            ? prev.active_window_ms >= 5_000
              ? prev.active_window_ms
              : 10_000
            : 0,
        speech:
          activation !== 'off'
            ? { ...prev.speech, style: 'concise_dialogue' }
            : prev.speech,
      };
    });
  };

  const windowSeconds = Math.round(value.active_window_ms / 1000);

  return (
    <div className="flex flex-col gap-3.5">
      {/* Заголовок и бейдж текущего пресета */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Volume2 className="h-4 w-4" aria-hidden="true" />
          <span className="text-sm font-semibold">Голосовой режим (Voice Mode v1)</span>
          <span
            className="rounded-full border px-2 py-0.5 text-[11px] font-medium"
            style={{
              borderColor: 'var(--border-strong)',
              backgroundColor: 'var(--bg-elevated)',
              color: 'var(--text-secondary)',
            }}
          >
            {presetLabel(detectedPreset)}
          </span>
        </div>
        {detectedPreset === 'custom' && (
          <button
            type="button"
            disabled={disabled}
            onClick={handleRestorePreset}
            className="btn-ghost inline-flex items-center gap-1 px-2 py-1 text-xs"
            title="Сбросить тонкие настройки к базовому пресету (триггер-фразы сохранятся)"
          >
            <RotateCcw className="h-3 w-3" aria-hidden="true" />
            Восстановить пресет
          </button>
        )}
      </div>

      {/* 3 карточки пресетов */}
      <div
        role="radiogroup"
        aria-label="Пресет голосового режима"
        className={`grid grid-cols-1 gap-2 ${compact ? '' : 'sm:grid-cols-3'}`}
      >
        {presets
          .filter((p): p is VoicePresetDescriptor & { id: Exclude<VoicePresetId, 'custom'> } => p.id !== 'custom')
          .map((preset) => {
            const selected = detectedPreset === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={disabled}
                onClick={() => handleSelectPreset(preset.id)}
                className="flex flex-col justify-between rounded-[12px] border p-3 text-left transition-colors"
                style={{
                  backgroundColor: selected ? 'var(--bg-active)' : 'var(--bg-elevated)',
                  borderColor: selected ? 'var(--border-accent)' : 'var(--border-subtle)',
                }}
              >
                <div>
                  <div className="flex items-center justify-between gap-1.5 text-xs font-semibold">
                    <span>{preset.label}</span>
                    {selected && <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
                  </div>
                  <p className="mt-1 text-[11px] leading-snug" style={{ color: 'var(--text-secondary)' }}>
                    {preset.description}
                  </p>
                </div>
                <p
                  className="mt-2 border-t pt-1.5 text-[10px] leading-snug"
                  style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
                >
                  {PRESET_EXAMPLES[preset.id]}
                </p>
              </button>
            );
          })}
      </div>

      {/* Базовый верхний уровень для новичков: только триггер-слово (при По вызову) */}
      {(value.activation === 'wake_phrase' || value.wake_phrases.length > 0) && (
        <div
          className="surface-elevated flex flex-col gap-2.5 p-3"
          aria-label="Триггер-фразы обращения"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-xs font-semibold">
                Триггер-слово / фраза обращения ({value.wake_phrases.length}/8)
              </div>
              <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                Как обращаться к боту в звонке (4–64 символа, 1–5 слов; без общих «коллега/бот»).
              </p>
            </div>
            {suggestedName && (
              <button
                type="button"
                disabled={disabled || value.wake_phrases.length >= 8}
                onClick={handleAddSuggested}
                className="btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-[11px]"
              >
                <Sparkles className="h-3 w-3" aria-hidden="true" />
                Подставить «{suggestedName}»
              </button>
            )}
          </div>

          {value.wake_phrases.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {value.wake_phrases.map((phrase, idx) => (
                <span
                  key={`${phrase}_${idx}`}
                  className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium"
                  style={{
                    backgroundColor: 'var(--bg-surface-solid)',
                    borderColor: 'var(--border-strong)',
                  }}
                >
                  <span>{phrase}</span>
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => handleRemovePhrase(idx)}
                    aria-label={`Удалить триггер-фразу ${phrase}`}
                    className="btn-ghost inline-flex h-4 w-4 items-center justify-center rounded-full p-0"
                  >
                    <X className="h-3 w-3" aria-hidden="true" />
                  </button>
                </span>
              ))}
            </div>
          ) : (
            <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
              Добавьте хотя бы одну уникальную фразу обращения для режима «По вызову».
            </p>
          )}

          <div className="flex flex-col gap-2 sm:flex-row">
            <input
              type="text"
              disabled={disabled || value.wake_phrases.length >= 8}
              value={newPhrase}
              onChange={(e) => setNewPhrase(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  handleAddPhrase();
                }
              }}
              placeholder="Например: Коллега Ассистент, Гермес, Джарвис…"
              aria-label="Новая триггер-фраза"
              className="input-field flex-1 px-3 py-1.5 text-xs"
            />
            <button
              type="button"
              disabled={disabled || !newPhrase.trim() || value.wake_phrases.length >= 8}
              onClick={handleAddPhrase}
              className="btn-secondary inline-flex items-center justify-center gap-1 px-3 py-1.5 text-xs whitespace-nowrap"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              Добавить
            </button>
          </div>
        </div>
      )}

      {/* Ошибки софт-валидации */}
      {validationErrors.length > 0 && (
        <div
          role="alert"
          className="flex flex-col gap-1 rounded-[10px] border px-3 py-2 text-xs"
          style={{
            backgroundColor: 'var(--status-danger-bg)',
            borderColor: 'var(--status-danger-border)',
            color: 'var(--status-danger-text)',
          }}
        >
          <div className="flex items-center gap-1.5 font-semibold">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            Проверьте настройки голосового режима:
          </div>
          <ul className="list-disc pl-5 text-[11px]">
            {validationErrors.map((err, i) => (
              <li key={`${err.path}_${i}`}>{err.message}</li>
            ))}
          </ul>
        </div>
      )}

      {/* Свёрнутый по умолчанию аккордеон «Расширенные настройки (для профи)» */}
      <div className="rounded-[12px] border" style={{ borderColor: 'var(--border-subtle)' }}>
        <button
          type="button"
          onClick={() => setAdvancedOpen((v) => !v)}
          aria-expanded={advancedOpen}
          className="flex w-full items-center justify-between px-3 py-2.5 text-left text-xs font-semibold"
          style={{ color: 'var(--text-secondary)' }}
        >
          <span>Расширенные настройки (для профи)</span>
          {advancedOpen ? (
            <ChevronDown className="h-4 w-4 shrink-0" aria-hidden="true" />
          ) : (
            <ChevronRight className="h-4 w-4 shrink-0" aria-hidden="true" />
          )}
        </button>

        {advancedOpen && (
          <div
            className="flex flex-col gap-4 border-t p-3"
            style={{ borderColor: 'var(--border-subtle)' }}
          >
            {/* 0. Вывод речи, режим активации, окно диалога и тест фразы */}
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <label className="surface-elevated flex cursor-pointer items-center justify-between gap-3 px-3 py-2.5">
                <div>
                  <div className="flex items-center gap-1.5 text-xs font-medium">
                    {value.output_enabled ? (
                      <Mic className="h-3.5 w-3.5" aria-hidden="true" />
                    ) : (
                      <MicOff className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    Разрешить речь (включая say)
                  </div>
                  <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    {value.output_enabled
                      ? 'Озвучка проходит через floor control'
                      : 'Полная тишина — запрещён даже ручной say'}
                  </div>
                </div>
                <input
                  type="checkbox"
                  disabled={disabled}
                  checked={value.output_enabled}
                  onChange={(e) => handleToggleOutput(e.target.checked)}
                  className="h-4 w-4 accent-current"
                />
              </label>

              <label className="surface-elevated flex flex-col justify-center gap-1 px-3 py-2 text-xs">
                <span style={{ color: 'var(--text-secondary)' }}>Режим активации автоответов</span>
                <select
                  disabled={disabled || !value.output_enabled}
                  value={value.activation}
                  onChange={(e) => handleActivationChange(e.target.value as VoiceActivationMode)}
                  className="input-field px-2.5 py-1.5 text-xs"
                >
                  <option value="off">Выключен — только запись и ручной say</option>
                  <option value="wake_phrase">По триггер-фразе (wake_phrase)</option>
                  <option value="open">Свободный диалог (open, 1 бот на комнату)</option>
                </select>
              </label>
            </div>

            {value.activation === 'wake_phrase' && (
              <div className="surface-elevated flex flex-col gap-2 p-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex flex-col gap-0.5">
                  <span className="text-xs font-medium">
                    Скользящее окно диалога:{' '}
                    <strong className="font-mono-tabular">
                      {windowSeconds === 0 ? '0 с (каждый раз звать)' : `${windowSeconds} с`}
                    </strong>
                  </span>
                  <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    По умолчанию 10 с — тот же участник продолжает диалог без повтора имени.
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs">
                    <input
                      type="checkbox"
                      disabled={disabled}
                      checked={value.active_window_ms === 0}
                      onChange={(e) =>
                        updateConfig((prev) => ({
                          ...prev,
                          active_window_ms: e.target.checked ? 0 : 10_000,
                        }))
                      }
                      className="h-3.5 w-3.5 accent-current"
                    />
                    Каждый раз звать
                  </label>
                  {value.active_window_ms > 0 && (
                    <div className="flex items-center gap-1.5">
                      <input
                        type="number"
                        min={5}
                        max={120}
                        step={1}
                        disabled={disabled}
                        value={windowSeconds}
                        onChange={(e) => {
                          const sec = Number(e.target.value);
                          if (!Number.isFinite(sec)) return;
                          updateConfig((prev) => ({
                            ...prev,
                            active_window_ms: Math.round(sec * 1000),
                          }));
                        }}
                        aria-label="Длительность окна диалога в секундах"
                        className="input-field font-mono-tabular w-20 px-2 py-1 text-xs"
                      />
                      <span className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                        сек
                      </span>
                    </div>
                  )}
                </div>
              </div>
            )}

            {value.wake_phrases.length > 0 && (
              <div className="surface-elevated flex flex-col gap-1.5 p-3">
                <span className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
                  Локальная проверка триггер-фразы (без LLM и звонка)
                </span>
                <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center">
                  <input
                    type="text"
                    value={sampleUtterance}
                    onChange={(e) => setSampleUtterance(e.target.value)}
                    placeholder="Например: «Привет, Гермес, какая дата?»"
                    aria-label="Проверка срабатывания триггер-фразы"
                    className="input-field flex-1 px-2.5 py-1 text-xs"
                  />
                  {sampleResult && (
                    <span
                      className="inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium"
                      style={{
                        backgroundColor: sampleResult.matched
                          ? 'var(--status-live-bg)'
                          : 'var(--bg-surface-solid)',
                        borderColor: sampleResult.matched
                          ? 'var(--status-live-border)'
                          : 'var(--border-subtle)',
                        color: sampleResult.matched
                          ? 'var(--status-live-text)'
                          : 'var(--text-muted)',
                      }}
                    >
                      {sampleResult.matched
                        ? `Сработало: «${sampleResult.matchedPhrase}»`
                        : 'Не активируется (тишина)'}
                    </span>
                  )}
                </div>
              </div>
            )}
            {/* 1. Barge-in + Backchannel */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="surface-elevated flex flex-col gap-2 p-3">
                <label className="flex cursor-pointer items-center justify-between gap-2 text-xs font-semibold">
                  <span>Barge-in (перебивание человеком)</span>
                  <input
                    type="checkbox"
                    disabled={disabled}
                    checked={value.barge_in.enabled}
                    onChange={(e) =>
                      updateConfig((prev) => ({
                        ...prev,
                        barge_in: { ...prev.barge_in, enabled: e.target.checked },
                      }))
                    }
                    className="h-4 w-4 accent-current"
                  />
                </label>
                <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  Гасит звук только на подтверждённую речь человека (эхо и соседний бот игнорируются).
                </p>
                <div role="radiogroup" aria-label="Чувствительность barge-in" className="flex flex-col gap-1">
                  {(['low', 'balanced', 'high'] as BargeInSensitivity[]).map((sens) => (
                    <label
                      key={sens}
                      className="flex cursor-pointer items-center gap-2 text-xs"
                      style={{ opacity: value.barge_in.enabled ? 1 : 0.5 }}
                    >
                      <input
                        type="radio"
                        name="barge-in-sensitivity"
                        disabled={disabled || !value.barge_in.enabled}
                        checked={value.barge_in.sensitivity === sens}
                        onChange={() =>
                          updateConfig((prev) => ({
                            ...prev,
                            barge_in: { ...prev.barge_in, sensitivity: sens },
                          }))
                        }
                        className="h-3.5 w-3.5 accent-current"
                      />
                      <span>{bargeInSensitivityLabel(sens)}</span>
                    </label>
                  ))}
                </div>
              </div>

              <div className="surface-elevated flex flex-col gap-2 p-3">
                <label className="flex flex-col gap-1 text-xs">
                  <span className="font-semibold">Фильтр коротких подтверждений (Backchannel)</span>
                  <select
                    disabled={disabled}
                    value={value.backchannel}
                    onChange={(e) =>
                      updateConfig((prev) => ({
                        ...prev,
                        backchannel: e.target.value as BackchannelPolicy,
                      }))
                    }
                    className="input-field px-2.5 py-1.5 text-xs"
                  >
                    <option value="balanced">Сбалансированный (до 600 мс / ≤2 слов)</option>
                    <option value="strong">Усиленный (до 950 мс / ≤3 слов)</option>
                    <option value="off">Выключен (только VAD/EOT)</option>
                  </select>
                </label>
                <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  Подавляет «угу», «ага», «понятно» без вопроса. Не отбрасывает «да, а какой срок?».
                </p>
                <div
                  className="mt-auto flex items-center gap-1.5 rounded-[8px] border px-2.5 py-1.5 text-[11px]"
                  style={{
                    borderColor: 'var(--border-subtle)',
                    backgroundColor: 'var(--bg-surface-solid)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  <Lock className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <span>Cross-talk между ботами: strict (read-only в v1)</span>
                </div>
              </div>
            </div>

            {/* 2. Краткость и стиль речи (SpeechConfig) */}
            <div className="surface-elevated flex flex-col gap-2.5 p-3">
              <div className="text-xs font-semibold">Краткость и стиль речи (Speech)</div>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                <label className="flex flex-col gap-1 text-xs">
                  <span style={{ color: 'var(--text-secondary)' }}>Стиль ответа</span>
                  <select
                    disabled={disabled}
                    value={value.speech.style}
                    onChange={(e) =>
                      updateConfig((prev) => ({
                        ...prev,
                        speech: { ...prev.speech, style: e.target.value as ResponseStyle },
                      }))
                    }
                    className="input-field px-2.5 py-1.5 text-xs"
                  >
                    <option value="concise_dialogue">Краткий диалог (для голоса)</option>
                    <option value="structured_notes" disabled={value.activation !== 'off'}>
                      Структурированные заметки (только текст)
                    </option>
                    <option value="detailed" disabled={value.activation !== 'off'}>
                      Детальный (только текст)
                    </option>
                  </select>
                </label>

                <label className="flex flex-col gap-1 text-xs">
                  <span style={{ color: 'var(--text-secondary)' }}>Макс. предложений (1–2)</span>
                  <input
                    type="number"
                    min={1}
                    max={2}
                    disabled={disabled}
                    value={value.speech.max_sentences}
                    onChange={(e) =>
                      updateConfig((prev) => ({
                        ...prev,
                        speech: { ...prev.speech, max_sentences: Number(e.target.value) || 1 },
                      }))
                    }
                    className="input-field font-mono-tabular px-2.5 py-1.5 text-xs"
                  />
                </label>

                <label className="flex flex-col gap-1 text-xs">
                  <span style={{ color: 'var(--text-secondary)' }}>Макс. слов (8–25)</span>
                  <input
                    type="number"
                    min={8}
                    max={25}
                    disabled={disabled}
                    value={value.speech.max_words}
                    onChange={(e) =>
                      updateConfig((prev) => ({
                        ...prev,
                        speech: { ...prev.speech, max_words: Number(e.target.value) || 8 },
                      }))
                    }
                    className="input-field font-mono-tabular px-2.5 py-1.5 text-xs"
                  />
                </label>
              </div>

              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <label className="flex flex-col gap-1 text-xs">
                  <span style={{ color: 'var(--text-secondary)' }}>Режим reasoning (thinking)</span>
                  <select
                    disabled={disabled}
                    value={value.speech.thinking}
                    onChange={(e) =>
                      updateConfig((prev) => ({
                        ...prev,
                        speech: { ...prev.speech, thinking: e.target.value as ThinkingPolicy },
                      }))
                    }
                    className="input-field px-2.5 py-1.5 text-xs"
                  >
                    <option value="off">Выключен (быстрый ответ, рекомендуется)</option>
                    <option value="provider_default">По умолчанию провайдера</option>
                  </select>
                </label>

                <label className="flex cursor-pointer items-center justify-between gap-2 rounded-[10px] border px-3 py-2 text-xs" style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-surface-solid)' }}>
                  <span>Потоковый TTS (stream_tts)</span>
                  <input
                    type="checkbox"
                    disabled={disabled}
                    checked={value.speech.stream_tts}
                    onChange={(e) =>
                      updateConfig((prev) => ({
                        ...prev,
                        speech: { ...prev.speech, stream_tts: e.target.checked },
                      }))
                    }
                    className="h-4 w-4 accent-current"
                  />
                </label>
              </div>
            </div>

            {/* 3. End-of-Turn (EOT) */}
            <div className="surface-elevated flex flex-col gap-2.5 p-3">
              <div className="text-xs font-semibold">Детектор конца реплики (End-of-Turn)</div>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-4">
                <label className="flex flex-col gap-1 text-xs">
                  <span style={{ color: 'var(--text-secondary)' }}>Режим EOT</span>
                  <select
                    disabled={disabled}
                    value={value.eot.mode}
                    onChange={(e) =>
                      updateConfig((prev) => ({
                        ...prev,
                        eot: { ...prev.eot, mode: e.target.value as EotMode },
                      }))
                    }
                    className="input-field px-2.5 py-1.5 text-xs"
                  >
                    <option value="semantic">semantic</option>
                    <option value="silence">silence</option>
                  </select>
                </label>

                <label className="flex flex-col gap-1 text-xs">
                  <span style={{ color: 'var(--text-secondary)' }}>Короткая пауза (мс)</span>
                  <input
                    type="number"
                    min={300}
                    max={900}
                    step={20}
                    disabled={disabled}
                    value={value.eot.short_silence_ms}
                    onChange={(e) =>
                      updateConfig((prev) => ({
                        ...prev,
                        eot: { ...prev.eot, short_silence_ms: Number(e.target.value) || 300 },
                      }))
                    }
                    className="input-field font-mono-tabular px-2.5 py-1.5 text-xs"
                  />
                </label>

                <label className="flex flex-col gap-1 text-xs">
                  <span style={{ color: 'var(--text-secondary)' }}>Длинная пауза (мс)</span>
                  <input
                    type="number"
                    min={900}
                    max={2000}
                    step={50}
                    disabled={disabled}
                    value={value.eot.long_silence_ms}
                    onChange={(e) =>
                      updateConfig((prev) => ({
                        ...prev,
                        eot: { ...prev.eot, long_silence_ms: Number(e.target.value) || 900 },
                      }))
                    }
                    className="input-field font-mono-tabular px-2.5 py-1.5 text-xs"
                  />
                </label>

                <label className="flex flex-col gap-1 text-xs">
                  <span style={{ color: 'var(--text-secondary)' }}>Макс. ход (сек)</span>
                  <input
                    type="number"
                    min={5}
                    max={25}
                    step={1}
                    disabled={disabled}
                    value={Math.round(value.eot.max_turn_ms / 1000)}
                    onChange={(e) =>
                      updateConfig((prev) => ({
                        ...prev,
                        eot: { ...prev.eot, max_turn_ms: (Number(e.target.value) || 5) * 1000 },
                      }))
                    }
                    className="input-field font-mono-tabular px-2.5 py-1.5 text-xs"
                  />
                </label>
              </div>
            </div>

            {/* 4. Политика болтливости (TalkativenessPolicy) */}
            <div className="surface-elevated flex flex-col gap-2.5 p-3">
              <div className="text-xs font-semibold">Политика болтливости (анти-спам)</div>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                <label className="flex flex-col gap-1 text-xs">
                  <span style={{ color: 'var(--text-secondary)' }}>Потолок диалога (сек)</span>
                  <input
                    type="number"
                    min={15}
                    max={300}
                    step={5}
                    disabled={disabled}
                    value={Math.round(value.talkativeness.dialogue_max_ms / 1000)}
                    onChange={(e) =>
                      updateConfig((prev) => ({
                        ...prev,
                        talkativeness: {
                          ...prev.talkativeness,
                          dialogue_max_ms: (Number(e.target.value) || 15) * 1000,
                        },
                      }))
                    }
                    className="input-field font-mono-tabular px-2.5 py-1.5 text-xs"
                  />
                </label>

                <label className="flex flex-col gap-1 text-xs">
                  <span style={{ color: 'var(--text-secondary)' }}>Токен-ведро (1–10)</span>
                  <input
                    type="number"
                    min={1}
                    max={10}
                    step={1}
                    disabled={disabled}
                    value={value.talkativeness.reply_budget_tokens}
                    onChange={(e) =>
                      updateConfig((prev) => ({
                        ...prev,
                        talkativeness: {
                          ...prev.talkativeness,
                          reply_budget_tokens: Number(e.target.value) || 1,
                        },
                      }))
                    }
                    className="input-field font-mono-tabular px-2.5 py-1.5 text-xs"
                  />
                </label>

                <label className="flex flex-col gap-1 text-xs">
                  <span style={{ color: 'var(--text-secondary)' }}>Пополнение токена (сек)</span>
                  <input
                    type="number"
                    min={1}
                    max={120}
                    step={1}
                    disabled={disabled}
                    value={Math.round(value.talkativeness.reply_budget_refill_ms / 1000)}
                    onChange={(e) =>
                      updateConfig((prev) => ({
                        ...prev,
                        talkativeness: {
                          ...prev.talkativeness,
                          reply_budget_refill_ms: (Number(e.target.value) || 1) * 1000,
                        },
                      }))
                    }
                    className="input-field font-mono-tabular px-2.5 py-1.5 text-xs"
                  />
                </label>

                <label className="flex flex-col gap-1 text-xs">
                  <span style={{ color: 'var(--text-secondary)' }}>Мин. пауза ответов (мс)</span>
                  <input
                    type="number"
                    min={0}
                    max={10000}
                    step={250}
                    disabled={disabled}
                    value={value.talkativeness.min_reply_gap_ms}
                    onChange={(e) =>
                      updateConfig((prev) => ({
                        ...prev,
                        talkativeness: {
                          ...prev.talkativeness,
                          min_reply_gap_ms: Math.max(0, Number(e.target.value) || 0),
                        },
                      }))
                    }
                    className="input-field font-mono-tabular px-2.5 py-1.5 text-xs"
                  />
                </label>

                <label className="flex flex-col gap-1 text-xs">
                  <span style={{ color: 'var(--text-secondary)' }}>Макс. доля речи (%)</span>
                  <input
                    type="number"
                    min={5}
                    max={80}
                    step={5}
                    disabled={disabled}
                    value={Math.round(value.talkativeness.max_talk_ratio * 100)}
                    onChange={(e) =>
                      updateConfig((prev) => ({
                        ...prev,
                        talkativeness: {
                          ...prev.talkativeness,
                          max_talk_ratio: Math.min(0.8, Math.max(0.05, (Number(e.target.value) || 5) / 100)),
                        },
                      }))
                    }
                    className="input-field font-mono-tabular px-2.5 py-1.5 text-xs"
                  />
                </label>

                <label className="flex flex-col gap-1 text-xs">
                  <span style={{ color: 'var(--text-secondary)' }}>Тишина после входа (сек)</span>
                  <input
                    type="number"
                    min={0}
                    max={15}
                    step={1}
                    disabled={disabled}
                    value={Math.round(value.talkativeness.entry_quiet_ms / 1000)}
                    onChange={(e) =>
                      updateConfig((prev) => ({
                        ...prev,
                        talkativeness: {
                          ...prev.talkativeness,
                          entry_quiet_ms: Math.max(0, Number(e.target.value) || 0) * 1000,
                        },
                      }))
                    }
                    className="input-field font-mono-tabular px-2.5 py-1.5 text-xs"
                  />
                </label>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
