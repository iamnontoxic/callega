import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Mic,
  MicOff,
  Plus,
  RotateCcw,
  ShieldCheck,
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
  validateSingleWakePhrase,
  validateVoiceConfig,
} from '../utils/voicePresets';

export interface VoiceModeEditorProps {
  value: VoiceModeConfig;
  onChange: (next: VoiceModeConfig) => void;
  displayName?: string;
  presetsCatalog?: VoicePresetDescriptor[];
  disabled?: boolean;
  compact?: boolean;
}

const CLEAN_PRESET_COPY: Record<
  Exclude<VoicePresetId, 'custom'>,
  { label: string; description: string; example: string }
> = {
  quiet_secretary: {
    label: 'Тихий секретарь',
    description:
      'Только запись и заметки: бот внимательно слушает и ведёт конспект в полной тишине.',
    example: 'Микрофон бота всегда выключен — только чистая расшифровка и итоги.',
  },
  on_call: {
    label: 'По вызову',
    description:
      'Отвечает, когда к нему обращаются по имени, и поддерживает беседу с собеседником ещё 10 секунд.',
    example: '«Протоколист, какие сроки?» — ответит; на «угу» и общий разговор промолчит.',
  },
  open_dialogue: {
    label: 'Свободный диалог',
    description:
      'Отвечает на законченные вопросы без обращения по имени, игнорируя короткие «угу» и «понятно».',
    example: 'Живой собеседник на встрече (в комнате может быть только один такой бот).',
  },
};

const OPTION_STYLE = {
  backgroundColor: 'var(--bg-panel)',
  color: 'var(--text-primary)',
} as const;

interface BufferedNumberInputProps {
  value: number;
  min: number;
  max: number;
  step?: number;
  disabled?: boolean;
  ariaLabel?: string;
  className?: string;
  onCommit: (clampedValue: number) => void;
}

function BufferedNumberInput({
  value,
  min,
  max,
  step = 1,
  disabled = false,
  ariaLabel,
  className = 'input-field font-mono-tabular h-9 px-2.5 text-xs',
  onCommit,
}: BufferedNumberInputProps) {
  const [rawText, setRawText] = useState(() => String(value));
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    if (!focused) {
      setRawText(String(value));
    }
  }, [value, focused]);

  const commitClamped = (input: string) => {
    const trimmed = input.trim();
    const parsed = Number(trimmed);
    if (!trimmed || !Number.isFinite(parsed)) {
      const fallback = Math.min(max, Math.max(min, Math.round(value)));
      setRawText(String(fallback));
      if (fallback !== value) onCommit(fallback);
      return;
    }
    const clamped = Math.min(max, Math.max(min, Math.round(parsed)));
    setRawText(String(clamped));
    if (clamped !== value) {
      onCommit(clamped);
    }
  };

  return (
    <input
      type="number"
      inputMode="numeric"
      min={min}
      max={max}
      step={step}
      disabled={disabled}
      aria-label={ariaLabel}
      value={rawText}
      onFocus={() => setFocused(true)}
      onChange={(e) => {
        const next = e.target.value;
        setRawText(next);
        const trimmed = next.trim();
        if (!trimmed) return;
        const parsed = Number(trimmed);
        if (Number.isFinite(parsed) && parsed >= min && parsed <= max) {
          const rounded = Math.round(parsed);
          if (rounded !== value) {
            onCommit(rounded);
          }
        }
      }}
      onBlur={(e) => {
        setFocused(false);
        commitClamped(e.target.value);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          commitClamped((e.currentTarget as HTMLInputElement).value);
        }
      }}
      className={className}
    />
  );
}

export function VoiceModeEditor({
  value,
  onChange,
  displayName = '',
  presetsCatalog,
  disabled = false,
  compact = false,
}: VoiceModeEditorProps) {
  const instanceId = useId();
  const [newPhrase, setNewPhrase] = useState('');
  const [phraseError, setPhraseError] = useState<string | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [sampleUtterance, setSampleUtterance] = useState('');
  const presetButtonRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const presets = useMemo(
    () => (presetsCatalog && presetsCatalog.length > 0 ? presetsCatalog : CANONICAL_VOICE_PRESETS),
    [presetsCatalog],
  );

  const visiblePresets = useMemo(
    () =>
      presets.filter(
        (p): p is VoicePresetDescriptor & { id: Exclude<VoicePresetId, 'custom'> } =>
          p.id !== 'custom',
      ),
    [presets],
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
    setPhraseError(null);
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
    if (value.wake_phrases.length >= 8) {
      setPhraseError('Можно добавить не более 8 фраз обращения.');
      return;
    }
    const check = validateSingleWakePhrase(newPhrase, value.wake_phrases);
    if (check) {
      setPhraseError(check.message);
      return;
    }
    const cleaned = collapseWhitespace(newPhrase);
    updateConfig((prev) => ({
      ...prev,
      wake_phrases: [...prev.wake_phrases, cleaned],
    }));
    setNewPhrase('');
    setPhraseError(null);
  };

  const handleRemovePhrase = (idx: number) => {
    setPhraseError(null);
    updateConfig((prev) => ({
      ...prev,
      wake_phrases: prev.wake_phrases.filter((_, i) => i !== idx),
    }));
  };

  const handleAddSuggested = () => {
    if (!suggestedName) return;
    const check = validateSingleWakePhrase(suggestedName, value.wake_phrases);
    if (check) {
      setPhraseError(check.message);
      return;
    }
    setPhraseError(null);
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

  const handlePresetRadioKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (disabled || visiblePresets.length === 0) return;
    let targetIndex: number | null = null;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      targetIndex = (index + 1) % visiblePresets.length;
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      targetIndex = (index - 1 + visiblePresets.length) % visiblePresets.length;
    } else if (e.key === 'Home') {
      targetIndex = 0;
    } else if (e.key === 'End') {
      targetIndex = visiblePresets.length - 1;
    }
    if (targetIndex !== null) {
      e.preventDefault();
      const nextPreset = visiblePresets[targetIndex];
      if (nextPreset) {
        handleSelectPreset(nextPreset.id);
        presetButtonRefs.current[targetIndex]?.focus();
      }
    }
  };

  const windowSeconds = Math.round(value.active_window_ms / 1000);
  const refillSeconds = Math.max(1, Math.round(value.talkativeness.reply_budget_refill_ms / 1000));
  const approxRepliesPerMinute = Math.max(1, Math.round(60 / refillSeconds));

  const activeRadioIdx = useMemo(() => {
    const idx = visiblePresets.findIndex((p) => p.id === detectedPreset);
    return idx >= 0 ? idx : 0;
  }, [visiblePresets, detectedPreset]);

  return (
    <div className="flex flex-col gap-3.5">
      {/* Заголовок и бейдж текущего режима */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Volume2 className="h-4 w-4" aria-hidden="true" />
          <span className="text-sm font-semibold">Голосовой режим</span>
          <span
            className="rounded-full border px-2.5 py-0.5 text-xs font-medium"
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
            className="btn-ghost inline-flex h-8 items-center gap-1.5 px-2.5 text-xs"
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
            Вернуть стандартный режим
          </button>
        )}
      </div>

      {/* 3 карточки режимов с полной стрелочной навигацией */}
      <div
        role="radiogroup"
        aria-label="Выбор голосового режима"
        className={`grid grid-cols-1 gap-2 ${compact ? '' : 'sm:grid-cols-3'}`}
      >
        {visiblePresets.map((preset, idx) => {
          const selected = detectedPreset === preset.id;
          const copy = CLEAN_PRESET_COPY[preset.id];
          const label = copy?.label ?? preset.label;
          const description = copy?.description ?? preset.description;
          const example = copy?.example ?? '';
          return (
            <button
              key={preset.id}
              ref={(el) => {
                presetButtonRefs.current[idx] = el;
              }}
              type="button"
              role="radio"
              aria-checked={selected}
              tabIndex={idx === activeRadioIdx ? 0 : -1}
              disabled={disabled}
              onClick={() => handleSelectPreset(preset.id)}
              onKeyDown={(e) => handlePresetRadioKeyDown(e, idx)}
              className="flex flex-col justify-between rounded-[12px] border p-3 text-left transition-colors"
              style={{
                backgroundColor: selected ? 'var(--bg-active)' : 'var(--bg-elevated)',
                borderColor: selected ? 'var(--border-accent)' : 'var(--border-subtle)',
              }}
            >
              <div>
                <div className="flex items-center justify-between gap-1.5 text-[13px] font-semibold">
                  <span>{label}</span>
                  {selected && (
                    <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                  )}
                </div>
                <p
                  className="mt-1 text-[12.5px] leading-snug"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {description}
                </p>
              </div>
              {example && (
                <p
                  className="mt-2.5 border-t pt-2 text-[12px] leading-snug"
                  style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
                >
                  {example}
                </p>
              )}
            </button>
          );
        })}
      </div>

      {/* Фразы обращения (По вызову) */}
      {(value.activation === 'wake_phrase' || value.wake_phrases.length > 0) && (
        <div
          className="surface-elevated flex flex-col gap-2.5 p-3.5"
          aria-label="Фразы обращения к боту"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="flex flex-col gap-0.5">
              <div className="text-[13px] font-semibold">
                Как обращаться к боту ({value.wake_phrases.length}/8)
              </div>
              <p className="text-[12px] leading-snug" style={{ color: 'var(--text-muted)' }}>
                Имя или короткая фраза для голосового отклика (4–64 символа, 1–5 слов, без общих
                слов «коллега» и «бот»).
              </p>
            </div>
            {suggestedName &&
              !value.wake_phrases.some(
                (p) => p.toLowerCase() === suggestedName.toLowerCase(),
              ) && (
                <button
                  type="button"
                  disabled={disabled || value.wake_phrases.length >= 8}
                  onClick={handleAddSuggested}
                  className="btn-secondary inline-flex h-8 items-center gap-1.5 px-3 text-xs"
                >
                  <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                  Добавить «{suggestedName}»
                </button>
              )}
          </div>

          {value.wake_phrases.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {value.wake_phrases.map((phrase, idx) => (
                <span
                  key={`${phrase}_${idx}`}
                  className="inline-flex min-h-8 items-center gap-1.5 rounded-full border pl-3 pr-1.5 py-0.5 text-[12.5px] font-medium"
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
                    aria-label={`Удалить фразу обращения ${phrase}`}
                    className="btn-ghost inline-flex h-6 w-6 items-center justify-center rounded-full p-0"
                  >
                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </span>
              ))}
            </div>
          ) : (
            <p className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
              Добавьте хотя бы одну уникальную фразу обращения для режима «По вызову».
            </p>
          )}

          <div className="flex flex-col gap-2 sm:flex-row">
            <input
              type="text"
              disabled={disabled || value.wake_phrases.length >= 8}
              value={newPhrase}
              aria-invalid={Boolean(phraseError)}
              onChange={(e) => {
                setNewPhrase(e.target.value);
                if (phraseError) setPhraseError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  handleAddPhrase();
                }
              }}
              placeholder="Например: Протоколист, Гермес, Коллега Макс…"
              aria-label="Новая фраза обращения"
              className="input-field h-9 flex-1 px-3 text-[13px]"
            />
            <button
              type="button"
              disabled={disabled || !newPhrase.trim() || value.wake_phrases.length >= 8}
              onClick={handleAddPhrase}
              className="btn-secondary inline-flex h-9 items-center justify-center gap-1.5 px-3.5 text-xs whitespace-nowrap"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              Добавить
            </button>
          </div>

          {phraseError && (
            <p
              role="alert"
              className="text-[12px] leading-snug"
              style={{ color: 'var(--status-danger-text)' }}
            >
              {phraseError}
            </p>
          )}
        </div>
      )}

      {/* Ошибки проверки конфигурации */}
      {validationErrors.length > 0 && (
        <div
          role="alert"
          className="flex flex-col gap-1 rounded-[10px] border px-3.5 py-2.5 text-xs"
          style={{
            backgroundColor: 'var(--status-danger-bg)',
            borderColor: 'var(--status-danger-border)',
            color: 'var(--status-danger-text)',
          }}
        >
          <div className="flex items-center gap-1.5 text-[12.5px] font-semibold">
            <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
            Проверьте настройки голосового режима:
          </div>
          <ul className="list-disc pl-5 text-[12px] leading-relaxed">
            {validationErrors.map((err, i) => (
              <li key={`${err.path}_${i}`}>{err.message}</li>
            ))}
          </ul>
        </div>
      )}

      {/* Аккордеон тонких настроек голоса */}
      <div className="rounded-[12px] border" style={{ borderColor: 'var(--border-subtle)' }}>
        <button
          type="button"
          onClick={() => setAdvancedOpen((v) => !v)}
          aria-expanded={advancedOpen}
          className="flex min-h-10 w-full items-center justify-between px-3.5 py-2.5 text-left text-[12.5px] font-semibold"
          style={{ color: 'var(--text-secondary)' }}
        >
          <span>Тонкая настройка голоса и пауз</span>
          {advancedOpen ? (
            <ChevronDown className="h-4 w-4 shrink-0" aria-hidden="true" />
          ) : (
            <ChevronRight className="h-4 w-4 shrink-0" aria-hidden="true" />
          )}
        </button>

        {advancedOpen && (
          <div
            className="flex flex-col gap-4 border-t p-3.5"
            style={{ borderColor: 'var(--border-subtle)' }}
          >
            {/* 0. Голосовые ответы и способ включения */}
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <div className="surface-elevated flex items-center justify-between gap-3 px-3.5 py-3">
                <div className="min-w-0">
                  <div
                    id={`${instanceId}-output-label`}
                    className="flex items-center gap-1.5 text-[12.5px] font-medium"
                  >
                    {value.output_enabled ? (
                      <Mic className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    ) : (
                      <MicOff className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    )}
                    <span>Голосовые ответы в звонке</span>
                  </div>
                  <p
                    className="mt-0.5 text-[12px] leading-snug"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    {value.output_enabled
                      ? 'Бот может говорить, когда никто из участников не держит слово'
                      : 'Полная тишина — микрофон бота отключён'}
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-labelledby={`${instanceId}-output-label`}
                  aria-checked={value.output_enabled}
                  data-checked={value.output_enabled ? 'true' : 'false'}
                  disabled={disabled}
                  onClick={() => handleToggleOutput(!value.output_enabled)}
                  className="v2-toggle"
                />
              </div>

              <label className="surface-elevated flex flex-col justify-center gap-1.5 px-3.5 py-2.5 text-[12.5px]">
                <span style={{ color: 'var(--text-secondary)' }}>
                  Когда бот вступает в разговор
                </span>
                <select
                  disabled={disabled || !value.output_enabled}
                  value={value.activation}
                  onChange={(e) => handleActivationChange(e.target.value as VoiceActivationMode)}
                  className="input-field h-9 px-2.5 text-xs"
                >
                  <option value="off" style={OPTION_STYLE}>
                    Только по ручной отправке текста
                  </option>
                  <option value="wake_phrase" style={OPTION_STYLE}>
                    Когда позвали по имени
                  </option>
                  <option value="open" style={OPTION_STYLE}>
                    Свободный диалог (один такой бот на встречу)
                  </option>
                </select>
              </label>
            </div>

            {value.activation === 'wake_phrase' && (
              <div className="surface-elevated flex flex-col gap-3 p-3.5 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex flex-col gap-0.5">
                  <span className="text-[12.5px] font-medium">
                    Окно продолжения беседы:{' '}
                    <strong className="font-mono-tabular">
                      {windowSeconds === 0 ? 'всегда звать по имени' : `${windowSeconds} сек`}
                    </strong>
                  </span>
                  <span className="text-[12px] leading-snug" style={{ color: 'var(--text-muted)' }}>
                    По умолчанию 10 сек — тот же собеседник продолжает разговор без повтора имени.
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-3">
                  <div className="inline-flex items-center gap-2 text-xs">
                    <button
                      type="button"
                      role="switch"
                      id={`${instanceId}-always-wake`}
                      aria-label="Звать по имени перед каждым вопросом"
                      aria-checked={value.active_window_ms === 0}
                      data-checked={value.active_window_ms === 0 ? 'true' : 'false'}
                      disabled={disabled}
                      onClick={() =>
                        updateConfig((prev) => ({
                          ...prev,
                          active_window_ms: prev.active_window_ms === 0 ? 10_000 : 0,
                        }))
                      }
                      className="v2-toggle"
                    />
                    <span
                      onClick={() => {
                        if (disabled) return;
                        updateConfig((prev) => ({
                          ...prev,
                          active_window_ms: prev.active_window_ms === 0 ? 10_000 : 0,
                        }));
                      }}
                      className="cursor-pointer select-none text-[12px]"
                    >
                      Звать каждый раз
                    </span>
                  </div>
                  {value.active_window_ms > 0 && (
                    <div className="flex items-center gap-1.5">
                      <BufferedNumberInput
                        min={5}
                        max={120}
                        step={1}
                        disabled={disabled}
                        value={windowSeconds}
                        ariaLabel="Длительность окна продолжения беседы в секундах"
                        className="input-field font-mono-tabular h-9 w-20 px-2.5 text-xs"
                        onCommit={(sec) =>
                          updateConfig((prev) => ({
                            ...prev,
                            active_window_ms: sec * 1000,
                          }))
                        }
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
              <div className="surface-elevated flex flex-col gap-2 p-3.5">
                <span className="text-[12.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                  Проверить реакцию на реплику
                </span>
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                  <input
                    type="text"
                    value={sampleUtterance}
                    onChange={(e) => setSampleUtterance(e.target.value)}
                    placeholder="Например: «Привет, Гермес, какие итоги?»"
                    aria-label="Пробная реплика для проверки фразы обращения"
                    className="input-field h-9 flex-1 px-3 text-xs"
                  />
                  {sampleResult && (
                    <span
                      className="inline-flex shrink-0 items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium"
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
                        ? `Откликнется на «${sampleResult.matchedPhrase}»`
                        : 'Промолчит'}
                    </span>
                  )}
                </div>
              </div>
            )}

            {/* 1. Перебивание речью и фильтр коротких поддакиваний */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="surface-elevated flex flex-col gap-2.5 p-3.5">
                <div className="flex items-center justify-between gap-2">
                  <span
                    id={`${instanceId}-barge-label`}
                    className="text-[12.5px] font-semibold"
                  >
                    Перебивание речью
                  </span>
                  <button
                    type="button"
                    role="switch"
                    aria-labelledby={`${instanceId}-barge-label`}
                    aria-checked={value.barge_in.enabled}
                    data-checked={value.barge_in.enabled ? 'true' : 'false'}
                    disabled={disabled}
                    onClick={() =>
                      updateConfig((prev) => ({
                        ...prev,
                        barge_in: { ...prev.barge_in, enabled: !prev.barge_in.enabled },
                      }))
                    }
                    className="v2-toggle"
                  />
                </div>
                <p className="text-[12px] leading-snug" style={{ color: 'var(--text-muted)' }}>
                  Бот мгновенно умолкает, когда начинает говорить человек (эхо и соседние боты
                  игнорируются).
                </p>
                <div
                  role="radiogroup"
                  aria-label="Чувствительность к перебиванию речью"
                  className="flex flex-col gap-1.5 pt-0.5"
                >
                  {(['low', 'balanced', 'high'] as BargeInSensitivity[]).map((sens) => (
                    <label
                      key={sens}
                      className="flex cursor-pointer items-center gap-2 text-[12px]"
                      style={{ opacity: value.barge_in.enabled ? 1 : 0.5 }}
                    >
                      <input
                        type="radio"
                        name={`${instanceId}-interruption-sensitivity`}
                        disabled={disabled || !value.barge_in.enabled}
                        checked={value.barge_in.sensitivity === sens}
                        onChange={() =>
                          updateConfig((prev) => ({
                            ...prev,
                            barge_in: { ...prev.barge_in, sensitivity: sens },
                          }))
                        }
                        className="h-4 w-4 accent-current"
                      />
                      <span>{bargeInSensitivityLabel(sens)}</span>
                    </label>
                  ))}
                </div>
              </div>

              <div className="surface-elevated flex flex-col gap-2.5 p-3.5">
                <label className="flex flex-col gap-1.5 text-[12.5px]">
                  <span className="font-semibold">Игнорировать короткие «угу / ага»</span>
                  <select
                    disabled={disabled}
                    value={value.backchannel}
                    onChange={(e) =>
                      updateConfig((prev) => ({
                        ...prev,
                        backchannel: e.target.value as BackchannelPolicy,
                      }))
                    }
                    className="input-field h-9 px-2.5 text-xs"
                  >
                    <option value="balanced" style={OPTION_STYLE}>
                      Обычный фильтр (короткие реплики до 2 слов)
                    </option>
                    <option value="strong" style={OPTION_STYLE}>
                      Усиленный фильтр (реплики до 3 слов без вопроса)
                    </option>
                    <option value="off" style={OPTION_STYLE}>
                      Не фильтровать короткие реплики
                    </option>
                  </select>
                </label>
                <p className="text-[12px] leading-snug" style={{ color: 'var(--text-muted)' }}>
                  Пропускает «угу», «ага» и «понятно» без вопроса, но сохраняет реакции вроде «да,
                  а какой срок?».
                </p>
                <div
                  className="mt-auto flex items-center gap-2 rounded-[8px] border px-2.5 py-2 text-[12px]"
                  style={{
                    borderColor: 'var(--border-subtle)',
                    backgroundColor: 'var(--bg-surface-solid)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  <ShieldCheck className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>Защита от споров между ботами включена постоянно</span>
                </div>
              </div>
            </div>

            {/* 2. Длина и подача устных ответов */}
            <div className="surface-elevated flex flex-col gap-3 p-3.5">
              <div className="text-[12.5px] font-semibold">Длина и подача устных ответов</div>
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
                    className="input-field h-9 px-2.5 text-xs"
                  >
                    <option value="concise_dialogue" style={OPTION_STYLE}>
                      Краткий устный ответ
                    </option>
                    <option
                      value="structured_notes"
                      disabled={value.activation !== 'off'}
                      style={OPTION_STYLE}
                    >
                      Структурированные заметки (только текст)
                    </option>
                    <option
                      value="detailed"
                      disabled={value.activation !== 'off'}
                      style={OPTION_STYLE}
                    >
                      Подробный разбор (только текст)
                    </option>
                  </select>
                </label>

                <label className="flex flex-col gap-1 text-xs">
                  <span style={{ color: 'var(--text-secondary)' }}>Макс. предложений (1–2)</span>
                  <BufferedNumberInput
                    min={1}
                    max={2}
                    disabled={disabled}
                    value={value.speech.max_sentences}
                    onCommit={(max_sentences) =>
                      updateConfig((prev) => ({
                        ...prev,
                        speech: { ...prev.speech, max_sentences },
                      }))
                    }
                  />
                </label>

                <label className="flex flex-col gap-1 text-xs">
                  <span style={{ color: 'var(--text-secondary)' }}>Макс. слов в ответе (8–25)</span>
                  <BufferedNumberInput
                    min={8}
                    max={25}
                    disabled={disabled}
                    value={value.speech.max_words}
                    onCommit={(max_words) =>
                      updateConfig((prev) => ({
                        ...prev,
                        speech: { ...prev.speech, max_words },
                      }))
                    }
                  />
                </label>
              </div>

              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <label className="flex flex-col gap-1 text-xs">
                  <span style={{ color: 'var(--text-secondary)' }}>
                    Глубокое размышление перед ответом
                  </span>
                  <select
                    disabled={disabled}
                    value={value.speech.thinking}
                    onChange={(e) =>
                      updateConfig((prev) => ({
                        ...prev,
                        speech: { ...prev.speech, thinking: e.target.value as ThinkingPolicy },
                      }))
                    }
                    className="input-field h-9 px-2.5 text-xs"
                  >
                    <option value="off" style={OPTION_STYLE}>
                      Выключено — отвечать сразу (рекомендуется)
                    </option>
                    <option value="provider_default" style={OPTION_STYLE}>
                      По настройкам языковой модели
                    </option>
                  </select>
                </label>

                <div
                  className="flex items-center justify-between gap-3 rounded-[10px] border px-3 py-2.5 text-xs"
                  style={{
                    borderColor: 'var(--border-subtle)',
                    backgroundColor: 'var(--bg-surface-solid)',
                  }}
                >
                  <span id={`${instanceId}-stream-tts`} className="text-[12px] leading-snug">
                    Начинать озвучку по мере генерации фразы
                  </span>
                  <button
                    type="button"
                    role="switch"
                    aria-labelledby={`${instanceId}-stream-tts`}
                    aria-checked={value.speech.stream_tts}
                    data-checked={value.speech.stream_tts ? 'true' : 'false'}
                    disabled={disabled}
                    onClick={() =>
                      updateConfig((prev) => ({
                        ...prev,
                        speech: { ...prev.speech, stream_tts: !prev.speech.stream_tts },
                      }))
                    }
                    className="v2-toggle"
                  />
                </div>
              </div>
            </div>

            {/* 3. Пауза конца фразы */}
            <div className="surface-elevated flex flex-col gap-3 p-3.5">
              <div className="text-[12.5px] font-semibold">Пауза конца фразы</div>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-4">
                <label className="flex flex-col gap-1 text-xs">
                  <span style={{ color: 'var(--text-secondary)' }}>Определение конца мысли</span>
                  <select
                    disabled={disabled}
                    value={value.eot.mode}
                    onChange={(e) =>
                      updateConfig((prev) => ({
                        ...prev,
                        eot: { ...prev.eot, mode: e.target.value as EotMode },
                      }))
                    }
                    className="input-field h-9 px-2.5 text-xs"
                  >
                    <option value="semantic" style={OPTION_STYLE}>
                      По смыслу и паузе
                    </option>
                    <option value="silence" style={OPTION_STYLE}>
                      Только по тишине
                    </option>
                  </select>
                </label>

                <label className="flex flex-col gap-1 text-xs">
                  <span style={{ color: 'var(--text-secondary)' }}>Короткая пауза (мс)</span>
                  <BufferedNumberInput
                    min={300}
                    max={900}
                    step={20}
                    disabled={disabled}
                    value={value.eot.short_silence_ms}
                    onCommit={(short_silence_ms) =>
                      updateConfig((prev) => ({
                        ...prev,
                        eot: {
                          ...prev.eot,
                          short_silence_ms,
                          long_silence_ms: Math.max(
                            prev.eot.long_silence_ms,
                            Math.min(2000, short_silence_ms + 200),
                          ),
                        },
                      }))
                    }
                  />
                </label>

                <label className="flex flex-col gap-1 text-xs">
                  <span style={{ color: 'var(--text-secondary)' }}>Пауза на раздумье (мс)</span>
                  <BufferedNumberInput
                    min={900}
                    max={2000}
                    step={50}
                    disabled={disabled}
                    value={value.eot.long_silence_ms}
                    onCommit={(long_silence_ms) =>
                      updateConfig((prev) => ({
                        ...prev,
                        eot: {
                          ...prev.eot,
                          long_silence_ms: Math.max(
                            Math.min(2000, prev.eot.short_silence_ms + 200),
                            long_silence_ms,
                          ),
                        },
                      }))
                    }
                  />
                </label>

                <label className="flex flex-col gap-1 text-xs">
                  <span style={{ color: 'var(--text-secondary)' }}>Макс. реплика (сек)</span>
                  <BufferedNumberInput
                    min={5}
                    max={25}
                    step={1}
                    disabled={disabled}
                    value={Math.round(value.eot.max_turn_ms / 1000)}
                    onCommit={(sec) =>
                      updateConfig((prev) => ({
                        ...prev,
                        eot: { ...prev.eot, max_turn_ms: sec * 1000 },
                      }))
                    }
                  />
                </label>
              </div>
            </div>

            {/* 4. Лимит ответов в минуту и паузы */}
            <div className="surface-elevated flex flex-col gap-3 p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[12.5px] font-semibold">Лимит ответов в минуту и паузы</span>
                <span
                  className="rounded-full px-2.5 py-0.5 text-[12px]"
                  style={{
                    backgroundColor: 'var(--bg-surface-solid)',
                    color: 'var(--text-muted)',
                    boxShadow: 'var(--ring-subtle)',
                  }}
                >
                  ≈ {approxRepliesPerMinute} отв./мин
                </span>
              </div>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                <label className="flex flex-col gap-1 text-xs">
                  <span style={{ color: 'var(--text-secondary)' }}>Макс. серия диалога (сек)</span>
                  <BufferedNumberInput
                    min={15}
                    max={300}
                    step={5}
                    disabled={disabled}
                    value={Math.round(value.talkativeness.dialogue_max_ms / 1000)}
                    onCommit={(sec) =>
                      updateConfig((prev) => ({
                        ...prev,
                        talkativeness: {
                          ...prev.talkativeness,
                          dialogue_max_ms: sec * 1000,
                        },
                      }))
                    }
                  />
                </label>

                <label className="flex flex-col gap-1 text-xs">
                  <span style={{ color: 'var(--text-secondary)' }}>
                    Ответов подряд без паузы (1–10)
                  </span>
                  <BufferedNumberInput
                    min={1}
                    max={10}
                    step={1}
                    disabled={disabled}
                    value={value.talkativeness.reply_budget_tokens}
                    onCommit={(reply_budget_tokens) =>
                      updateConfig((prev) => ({
                        ...prev,
                        talkativeness: {
                          ...prev.talkativeness,
                          reply_budget_tokens,
                        },
                      }))
                    }
                  />
                </label>

                <label className="flex flex-col gap-1 text-xs">
                  <span style={{ color: 'var(--text-secondary)' }}>
                    Восстановление 1 ответа (сек)
                  </span>
                  <BufferedNumberInput
                    min={1}
                    max={120}
                    step={1}
                    disabled={disabled}
                    value={Math.round(value.talkativeness.reply_budget_refill_ms / 1000)}
                    onCommit={(sec) =>
                      updateConfig((prev) => ({
                        ...prev,
                        talkativeness: {
                          ...prev.talkativeness,
                          reply_budget_refill_ms: sec * 1000,
                        },
                      }))
                    }
                  />
                </label>

                <label className="flex flex-col gap-1 text-xs">
                  <span style={{ color: 'var(--text-secondary)' }}>Мин. пауза ответов (мс)</span>
                  <BufferedNumberInput
                    min={0}
                    max={10000}
                    step={250}
                    disabled={disabled}
                    value={value.talkativeness.min_reply_gap_ms}
                    onCommit={(min_reply_gap_ms) =>
                      updateConfig((prev) => ({
                        ...prev,
                        talkativeness: {
                          ...prev.talkativeness,
                          min_reply_gap_ms,
                        },
                      }))
                    }
                  />
                </label>

                <label className="flex flex-col gap-1 text-xs">
                  <span style={{ color: 'var(--text-secondary)' }}>Макс. доля речи (%)</span>
                  <BufferedNumberInput
                    min={5}
                    max={80}
                    step={5}
                    disabled={disabled}
                    value={Math.round(value.talkativeness.max_talk_ratio * 100)}
                    onCommit={(pct) =>
                      updateConfig((prev) => ({
                        ...prev,
                        talkativeness: {
                          ...prev.talkativeness,
                          max_talk_ratio: pct / 100,
                        },
                      }))
                    }
                  />
                </label>

                <label className="flex flex-col gap-1 text-xs">
                  <span style={{ color: 'var(--text-secondary)' }}>
                    Тишина после входа (сек)
                  </span>
                  <BufferedNumberInput
                    min={0}
                    max={15}
                    step={1}
                    disabled={disabled}
                    value={Math.round(value.talkativeness.entry_quiet_ms / 1000)}
                    onCommit={(sec) =>
                      updateConfig((prev) => ({
                        ...prev,
                        talkativeness: {
                          ...prev.talkativeness,
                          entry_quiet_ms: sec * 1000,
                        },
                      }))
                    }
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
