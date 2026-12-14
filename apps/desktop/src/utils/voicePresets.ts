import type {
  BargeInSensitivity,
  FieldValidationError,
  FloorState,
  HermesBindingStatus,
  HermesScope,
  TalkativenessPolicy,
  VoiceActivationMode,
  VoiceModeConfig,
  VoicePresetDescriptor,
  VoicePresetId,
  VoiceReason,
  VoiceStage,
} from '../api/types';
import { VOICE_SCHEMA_VERSION } from '../api/types';

/** Запрещённые слишком общие одиночные wake-слова (зеркало crates/callega-protocol/src/voice.rs). */
export const FORBIDDEN_GENERIC_WAKE_WORDS = [
  'коллега',
  'каллега',
  'callega',
  'ассистент',
  'бот',
  'assistant',
  'bot',
] as const;

export const HERMES_SCOPE_CATALOG: Array<{
  id: HermesScope;
  label: string;
  title: string;
  desc: string;
  defaultChecked: boolean;
  sensitive?: boolean;
}> = [
  {
    id: 'read',
    label: 'read',
    title: 'Читать текст своих встреч',
    desc: 'Просмотр статуса и расшифровки встреч, запущенных этим профилем',
    defaultChecked: true,
  },
  {
    id: 'join',
    label: 'join',
    title: 'Подключать и выводить этого бота',
    desc: 'Запуск бота по ссылке и завершение звонка для этого профиля',
    defaultChecked: true,
  },
  {
    id: 'speak',
    label: 'speak',
    title: 'Озвучивать реплики в звонке',
    desc: 'Отправка голосовых фраз от имени бота (включается отдельно)',
    defaultChecked: false,
    sensitive: true,
  },
  {
    id: 'screen',
    label: 'screen',
    title: 'Просматривать кадры экрана',
    desc: 'Доступ к снимкам демонстрации экрана во время встречи',
    defaultChecked: false,
    sensitive: true,
  },
  {
    id: 'summary',
    label: 'summary',
    title: 'Создавать и читать итоги',
    desc: 'Формирование резюме и списка задач по встрече',
    defaultChecked: false,
  },
];

export function defaultTalkativeness(open = false): TalkativenessPolicy {
  return {
    dialogue_max_ms: 90_000,
    reply_budget_tokens: 2,
    reply_budget_refill_ms: 15_000,
    min_reply_gap_ms: 1_500,
    max_talk_ratio: open ? 0.5 : 0.2,
    entry_quiet_ms: 3_000,
  };
}

export function createQuietSecretaryConfig(wakePhrases: string[] = []): VoiceModeConfig {
  return {
    schema_version: VOICE_SCHEMA_VERSION,
    preset_id: 'quiet_secretary',
    output_enabled: true,
    activation: 'off',
    wake_phrases: [...wakePhrases],
    active_window_ms: 0,
    eot: {
      mode: 'semantic',
      short_silence_ms: 520,
      long_silence_ms: 1250,
      max_turn_ms: 20_000,
    },
    backchannel: 'balanced',
    barge_in: {
      enabled: false,
      sensitivity: 'balanced',
    },
    cross_talk: 'strict',
    speech: {
      style: 'concise_dialogue',
      max_sentences: 2,
      max_words: 25,
      thinking: 'off',
      stream_tts: true,
    },
    talkativeness: defaultTalkativeness(false),
  };
}

export function createOnCallConfig(wakePhrases: string[] = []): VoiceModeConfig {
  return {
    schema_version: VOICE_SCHEMA_VERSION,
    preset_id: 'on_call',
    output_enabled: true,
    activation: 'wake_phrase',
    wake_phrases: [...wakePhrases],
    active_window_ms: 10_000,
    eot: {
      mode: 'semantic',
      short_silence_ms: 520,
      long_silence_ms: 1250,
      max_turn_ms: 20_000,
    },
    backchannel: 'balanced',
    barge_in: {
      enabled: true,
      sensitivity: 'balanced',
    },
    cross_talk: 'strict',
    speech: {
      style: 'concise_dialogue',
      max_sentences: 2,
      max_words: 25,
      thinking: 'off',
      stream_tts: true,
    },
    talkativeness: defaultTalkativeness(false),
  };
}

export function createOpenDialogueConfig(wakePhrases: string[] = []): VoiceModeConfig {
  return {
    schema_version: VOICE_SCHEMA_VERSION,
    preset_id: 'open_dialogue',
    output_enabled: true,
    activation: 'open',
    wake_phrases: [...wakePhrases],
    active_window_ms: 0,
    eot: {
      mode: 'semantic',
      short_silence_ms: 520,
      long_silence_ms: 1250,
      max_turn_ms: 20_000,
    },
    backchannel: 'strong',
    barge_in: {
      enabled: true,
      sensitivity: 'balanced',
    },
    cross_talk: 'strict',
    speech: {
      style: 'concise_dialogue',
      max_sentences: 2,
      max_words: 25,
      thinking: 'off',
      stream_tts: true,
    },
    talkativeness: defaultTalkativeness(true),
  };
}

export const CANONICAL_VOICE_PRESETS: VoicePresetDescriptor[] = [
  {
    id: 'quiet_secretary',
    label: 'Тихий секретарь',
    description:
      'Только запись и заметки; бот не отвечает сам, но может произнести явную команду say.',
    template: createQuietSecretaryConfig(),
  },
  {
    id: 'on_call',
    label: 'По вызову',
    description:
      'Реагирует на своё имя с запросом и удерживает окно диалога 10 с для того же участника.',
    template: createOnCallConfig(),
  },
  {
    id: 'open_dialogue',
    label: 'Свободный диалог',
    description:
      'Без имени, только на законченный ход с усиленным backchannel-фильтром; один открытый бот на комнату.',
    template: createOpenDialogueConfig(),
  },
];

export function collapseWhitespace(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ');
}

/** Нормализация wake-фразы: NFKC, lower, ё→е, буквенно-цифровые слова. */
export function normalizeWakePhrase(raw: string): string {
  const lower = raw.normalize('NFKC').toLowerCase().replace(/ё/g, 'е');
  return lower
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

/** Предлагает валидную wake-фразу из display_name, если она не слишком общая. */
export function suggestWakePhrase(displayName: string): string | null {
  const cleaned = collapseWhitespace(displayName);
  const charCount = [...cleaned].length;
  if (charCount < 4 || charCount > 64) return null;
  const norm = normalizeWakePhrase(cleaned);
  const words = norm ? norm.split(' ') : [];
  if (words.length === 0 || words.length > 5) return null;
  if (
    words.length === 1 &&
    (FORBIDDEN_GENERIC_WAKE_WORDS as readonly string[]).includes(words[0])
  ) {
    return null;
  }
  return cleaned;
}

function matchesTemplate(cfg: VoiceModeConfig, tpl: VoiceModeConfig): boolean {
  return (
    cfg.schema_version === tpl.schema_version &&
    cfg.output_enabled === tpl.output_enabled &&
    cfg.activation === tpl.activation &&
    cfg.active_window_ms === tpl.active_window_ms &&
    cfg.eot.mode === tpl.eot.mode &&
    cfg.eot.short_silence_ms === tpl.eot.short_silence_ms &&
    cfg.eot.long_silence_ms === tpl.eot.long_silence_ms &&
    cfg.eot.max_turn_ms === tpl.eot.max_turn_ms &&
    cfg.backchannel === tpl.backchannel &&
    cfg.barge_in.enabled === tpl.barge_in.enabled &&
    cfg.barge_in.sensitivity === tpl.barge_in.sensitivity &&
    cfg.cross_talk === tpl.cross_talk &&
    cfg.speech.style === tpl.speech.style &&
    cfg.speech.max_sentences === tpl.speech.max_sentences &&
    cfg.speech.max_words === tpl.speech.max_words &&
    cfg.speech.thinking === tpl.speech.thinking &&
    cfg.speech.stream_tts === tpl.speech.stream_tts &&
    cfg.talkativeness.dialogue_max_ms === tpl.talkativeness.dialogue_max_ms &&
    cfg.talkativeness.reply_budget_tokens === tpl.talkativeness.reply_budget_tokens &&
    cfg.talkativeness.reply_budget_refill_ms === tpl.talkativeness.reply_budget_refill_ms &&
    cfg.talkativeness.min_reply_gap_ms === tpl.talkativeness.min_reply_gap_ms &&
    Math.abs(cfg.talkativeness.max_talk_ratio - tpl.talkativeness.max_talk_ratio) < 0.0001 &&
    cfg.talkativeness.entry_quiet_ms === tpl.talkativeness.entry_quiet_ms
  );
}

export function detectVoicePresetId(cfg: VoiceModeConfig): VoicePresetId {
  if (matchesTemplate(cfg, createQuietSecretaryConfig())) return 'quiet_secretary';
  if (matchesTemplate(cfg, createOnCallConfig())) return 'on_call';
  if (matchesTemplate(cfg, createOpenDialogueConfig())) return 'open_dialogue';
  return 'custom';
}

export function buildVoiceConfigFromPreset(
  presetId: VoicePresetId,
  existingWakePhrases: string[] = [],
  displayNameForSuggestion?: string,
  presetsCatalog?: VoicePresetDescriptor[],
): VoiceModeConfig {
  const preserved = [...existingWakePhrases];
  if (presetId === 'on_call' && preserved.length === 0 && displayNameForSuggestion) {
    const suggested = suggestWakePhrase(displayNameForSuggestion);
    if (suggested) preserved.push(suggested);
  }
  const found = presetsCatalog?.find((p) => p.id === presetId);
  if (found) {
    return {
      ...found.template,
      eot: { ...found.template.eot },
      barge_in: { ...found.template.barge_in },
      speech: { ...found.template.speech },
      talkativeness: { ...found.template.talkativeness },
      wake_phrases: preserved,
      preset_id: presetId,
    };
  }
  switch (presetId) {
    case 'on_call':
      return createOnCallConfig(preserved);
    case 'open_dialogue':
      return createOpenDialogueConfig(preserved);
    case 'quiet_secretary':
    case 'custom':
    default:
      return createQuietSecretaryConfig(preserved);
  }
}

/** Локальная софт-валидация VoiceModeConfig v1 (зеркало Rust validate_and_normalize). */
export function validateVoiceConfig(cfg: VoiceModeConfig): FieldValidationError[] {
  const errors: FieldValidationError[] = [];

  if (cfg.schema_version !== VOICE_SCHEMA_VERSION) {
    errors.push({
      path: 'schema_version',
      code: 'unsupported_version',
      message: `Поддерживается только schema_version=${VOICE_SCHEMA_VERSION}.`,
    });
  }

  if (!cfg.output_enabled && cfg.activation !== 'off') {
    errors.push({
      path: 'activation',
      code: 'output_disabled_requires_activation_off',
      message: 'При выключенном выводе речи режим активации должен быть «Выключен».',
    });
  }

  if (cfg.wake_phrases.length > 8) {
    errors.push({
      path: 'wake_phrases',
      code: 'too_many_wake_phrases',
      message: 'Допускается не более 8 триггер-фраз.',
    });
  }

  const seenNorm = new Set<string>();
  const validPhrases: string[] = [];
  cfg.wake_phrases.forEach((raw, idx) => {
    const trimmed = collapseWhitespace(raw);
    const chars = [...trimmed].length;
    if (chars < 4 || chars > 64) {
      errors.push({
        path: `wake_phrases[${idx}]`,
        code: 'invalid_length',
        message: `Фраза «${trimmed || raw}»: длина должна быть от 4 до 64 символов.`,
      });
      return;
    }
    const norm = normalizeWakePhrase(trimmed);
    const words = norm ? norm.split(' ') : [];
    if (words.length === 0 || words.length > 5) {
      errors.push({
        path: `wake_phrases[${idx}]`,
        code: 'invalid_word_count',
        message: `Фраза «${trimmed}»: должно быть от 1 до 5 слов.`,
      });
      return;
    }
    if (
      words.length === 1 &&
      (FORBIDDEN_GENERIC_WAKE_WORDS as readonly string[]).includes(words[0])
    ) {
      errors.push({
        path: `wake_phrases[${idx}]`,
        code: 'generic_wake_word_forbidden',
        message: `Слишком общее слово «${trimmed}» запрещено — добавьте уникальное имя (например, «Коллега Ассистент»).`,
      });
      return;
    }
    if (seenNorm.has(norm)) {
      errors.push({
        path: `wake_phrases[${idx}]`,
        code: 'duplicate_wake_phrase',
        message: `Дубликат фразы «${trimmed}» (с учётом регистра и ё→е).`,
      });
      return;
    }
    seenNorm.add(norm);
    validPhrases.push(trimmed);
  });

  if (cfg.activation === 'wake_phrase' && validPhrases.length === 0 && errors.length === 0) {
    errors.push({
      path: 'wake_phrases',
      code: 'wake_phrase_required',
      message: 'В режиме «По вызову» нужна хотя бы одна корректная триггер-фраза.',
    });
  }

  if (cfg.activation === 'wake_phrase') {
    if (
      cfg.active_window_ms !== 0 &&
      (cfg.active_window_ms < 5_000 || cfg.active_window_ms > 120_000)
    ) {
      errors.push({
        path: 'active_window_ms',
        code: 'out_of_range',
        message: 'Окно диалога должно быть 0 с (каждый раз звать) или от 5 до 120 с.',
      });
    }
  } else if (cfg.active_window_ms !== 0) {
    errors.push({
      path: 'active_window_ms',
      code: 'window_must_be_zero',
      message: 'Окно диалога используется только в режиме «По вызову».',
    });
  }

  if (cfg.eot.short_silence_ms < 300 || cfg.eot.short_silence_ms > 900) {
    errors.push({
      path: 'eot.short_silence_ms',
      code: 'out_of_range',
      message: 'Короткая пауза EOT: 300–900 мс.',
    });
  }
  if (cfg.eot.long_silence_ms < 900 || cfg.eot.long_silence_ms > 2000) {
    errors.push({
      path: 'eot.long_silence_ms',
      code: 'out_of_range',
      message: 'Длинная пауза EOT: 900–2000 мс.',
    });
  }
  if (cfg.eot.long_silence_ms < cfg.eot.short_silence_ms + 200) {
    errors.push({
      path: 'eot.long_silence_ms',
      code: 'eot_gap_too_small',
      message: 'Длинная пауза EOT должна быть минимум на 200 мс больше короткой.',
    });
  }
  if (cfg.eot.max_turn_ms < 5_000 || cfg.eot.max_turn_ms > 25_000) {
    errors.push({
      path: 'eot.max_turn_ms',
      code: 'out_of_range',
      message: 'Максимум одного хода: 5–25 с.',
    });
  }

  if (cfg.activation !== 'off' && cfg.speech.style !== 'concise_dialogue') {
    errors.push({
      path: 'speech.style',
      code: 'invalid_voice_speech_style',
      message: 'Для голосовых автоответов требуется краткий стиль concise_dialogue.',
    });
  }
  if (cfg.speech.max_sentences < 1 || cfg.speech.max_sentences > 2) {
    errors.push({
      path: 'speech.max_sentences',
      code: 'out_of_range',
      message: 'Лимит предложений: 1 или 2.',
    });
  }
  if (cfg.speech.max_words < 8 || cfg.speech.max_words > 25) {
    errors.push({
      path: 'speech.max_words',
      code: 'out_of_range',
      message: 'Лимит слов: от 8 до 25.',
    });
  }

  if (cfg.talkativeness.dialogue_max_ms < 15_000 || cfg.talkativeness.dialogue_max_ms > 300_000) {
    errors.push({
      path: 'talkativeness.dialogue_max_ms',
      code: 'out_of_range',
      message: 'Потолок диалога: 15–300 с.',
    });
  }
  if (cfg.talkativeness.reply_budget_tokens < 1 || cfg.talkativeness.reply_budget_tokens > 10) {
    errors.push({
      path: 'talkativeness.reply_budget_tokens',
      code: 'out_of_range',
      message: 'Токен-ведро ответов: 1–10.',
    });
  }
  if (
    cfg.talkativeness.reply_budget_refill_ms < 1_000 ||
    cfg.talkativeness.reply_budget_refill_ms > 120_000
  ) {
    errors.push({
      path: 'talkativeness.reply_budget_refill_ms',
      code: 'out_of_range',
      message: 'Пополнение токена: 1–120 с.',
    });
  }
  if (cfg.talkativeness.min_reply_gap_ms < 0 || cfg.talkativeness.min_reply_gap_ms > 10_000) {
    errors.push({
      path: 'talkativeness.min_reply_gap_ms',
      code: 'out_of_range',
      message: 'Мин. пауза между ответами: 0–10 с.',
    });
  }
  if (cfg.talkativeness.max_talk_ratio < 0.05 || cfg.talkativeness.max_talk_ratio > 0.8) {
    errors.push({
      path: 'talkativeness.max_talk_ratio',
      code: 'out_of_range',
      message: 'Макс. доля речи бота: 5–80%.',
    });
  }
  if (cfg.talkativeness.entry_quiet_ms < 0 || cfg.talkativeness.entry_quiet_ms > 15_000) {
    errors.push({
      path: 'talkativeness.entry_quiet_ms',
      code: 'out_of_range',
      message: 'Тишина после входа: 0–15 с.',
    });
  }

  return errors;
}

/** Локальная проверка тестовой реплики на совпадение с wake-фразами (без LLM/звонка). */
export function testWakePhraseMatch(
  sampleUtterance: string,
  wakePhrases: string[],
): { matched: boolean; matchedPhrase?: string; remainder?: string } {
  const normSample = normalizeWakePhrase(sampleUtterance);
  if (!normSample) return { matched: false };
  const sampleWords = normSample.split(' ');
  const greetings = new Set(['привет', 'слушай', 'эй', 'хей', 'алло', 'скажи']);
  const startOffsets = greetings.has(sampleWords[0]) ? [0, 1] : [0];

  for (const phrase of wakePhrases) {
    const normPhrase = normalizeWakePhrase(phrase);
    if (!normPhrase) continue;
    const phraseWords = normPhrase.split(' ');
    for (const offset of startOffsets) {
      if (offset + phraseWords.length > sampleWords.length) continue;
      const slice = sampleWords.slice(offset, offset + phraseWords.length);
      if (slice.every((w, i) => w === phraseWords[i])) {
        const remainder = sampleWords.slice(offset + phraseWords.length).join(' ');
        return { matched: true, matchedPhrase: phrase, remainder };
      }
    }
  }
  return { matched: false };
}

export function presetLabel(presetId: VoicePresetId): string {
  switch (presetId) {
    case 'quiet_secretary':
      return 'Тихий секретарь';
    case 'on_call':
      return 'По вызову';
    case 'open_dialogue':
      return 'Свободный диалог';
    case 'custom':
      return 'Пользовательский';
  }
}

export function activationLabel(mode: VoiceActivationMode): string {
  switch (mode) {
    case 'off':
      return 'Автоответ выкл.';
    case 'wake_phrase':
      return 'По триггер-фразе';
    case 'open':
      return 'Свободный диалог';
  }
}

export function bargeInSensitivityLabel(sens: BargeInSensitivity): string {
  switch (sens) {
    case 'low':
      return 'Низкая (430 мс)';
    case 'balanced':
      return 'Сбалансированная (300 мс)';
    case 'high':
      return 'Высокая (200 мс)';
  }
}

export function voiceStageVisual(stage: VoiceStage): {
  label: string;
  dot: string;
  text: string;
  bg: string;
  border: string;
} {
  switch (stage) {
    case 'speaking':
      return {
        label: 'Говорит',
        dot: 'var(--status-live-dot)',
        text: 'var(--status-live-text)',
        bg: 'var(--status-live-bg)',
        border: 'var(--status-live-border)',
      };
    case 'listening':
      return {
        label: 'Слушает',
        dot: 'var(--status-live-dot)',
        text: 'var(--status-live-text)',
        bg: 'var(--status-live-bg)',
        border: 'var(--status-live-border)',
      };
    case 'collecting':
      return {
        label: 'Ждёт конца реплики',
        dot: 'var(--status-warn-dot)',
        text: 'var(--status-warn-text)',
        bg: 'var(--status-warn-bg)',
        border: 'var(--status-warn-border)',
      };
    case 'waiting_floor':
      return {
        label: 'Ждёт право речи (floor)',
        dot: 'var(--status-warn-dot)',
        text: 'var(--status-warn-text)',
        bg: 'var(--status-warn-bg)',
        border: 'var(--status-warn-border)',
      };
    case 'generating':
      return {
        label: 'Готовит ответ…',
        dot: 'var(--status-warn-dot)',
        text: 'var(--status-warn-text)',
        bg: 'var(--status-warn-bg)',
        border: 'var(--status-warn-border)',
      };
    case 'standby':
      return {
        label: 'Ждёт обращения',
        dot: 'var(--text-secondary)',
        text: 'var(--text-primary)',
        bg: 'var(--bg-elevated)',
        border: 'var(--border-strong)',
      };
    case 'interrupted':
      return {
        label: 'Прервано участником',
        dot: 'var(--status-warn-dot)',
        text: 'var(--status-warn-text)',
        bg: 'var(--status-warn-bg)',
        border: 'var(--status-warn-border)',
      };
    case 'degraded':
      return {
        label: 'Деградация (только запись)',
        dot: 'var(--status-danger-dot)',
        text: 'var(--status-danger-text)',
        bg: 'var(--status-danger-bg)',
        border: 'var(--status-danger-border)',
      };
    case 'idle':
    default:
      return {
        label: 'Тихий режим',
        dot: 'var(--text-muted)',
        text: 'var(--text-secondary)',
        bg: 'var(--bg-elevated)',
        border: 'var(--border-subtle)',
      };
  }
}

export function voiceReasonLabel(reason: VoiceReason | null | undefined): string | null {
  if (!reason || reason === 'none') return null;
  switch (reason) {
    case 'voice_disabled':
      return 'Вывод речи отключён';
    case 'paused':
      return 'Автоответы на паузе';
    case 'waiting_wake':
      return 'Ждёт обращения по имени';
    case 'window_expired':
      return 'Окно диалога истекло';
    case 'unknown_source':
      return 'Не удалось определить говорящего — только запись';
    case 'peer_bot':
      return 'Речь соседнего бота (игнорируется)';
    case 'echo':
      return 'Подавлено эхо';
    case 'backchannel':
      return 'Короткое подтверждение (backchannel)';
    case 'incomplete_turn':
      return 'Незавершённая фраза (только архив)';
    case 'floor_busy':
      return 'Другой бот держит слово';
    case 'floor_lost':
      return 'Право речи отозвано';
    case 'cancelled':
      return 'Ответ отменён';
    case 'voice_backpressure':
      return 'Перегрузка очереди (только запись)';
    case 'voice_dependency_unavailable':
      return 'STT/TTS/LLM сервис недоступен';
    case 'thinking_off_unavailable':
      return 'Провайдер не поддерживает thinking=off';
    default:
      return reason;
  }
}

export function floorStateLabel(state: FloorState): string {
  switch (state) {
    case 'free':
      return 'Свободно';
    case 'granted':
      return 'Право речи выдано';
    case 'speaking':
      return 'Идёт озвучка';
    case 'cooldown':
      return 'Пауза (cooldown)';
  }
}

export function hermesBindingStatusVisual(status: HermesBindingStatus): {
  label: string;
  dot: string;
  text: string;
  bg: string;
  border: string;
} {
  switch (status) {
    case 'connected':
      return {
        label: 'Подключено',
        dot: 'var(--status-live-dot)',
        text: 'var(--status-live-text)',
        bg: 'var(--status-live-bg)',
        border: 'var(--status-live-border)',
      };
    case 'configured':
      return {
        label: 'Настроено — откройте Hermes',
        dot: 'var(--status-warn-dot)',
        text: 'var(--status-warn-text)',
        bg: 'var(--status-warn-bg)',
        border: 'var(--status-warn-border)',
      };
    case 'pending':
      return {
        label: 'Настраивается…',
        dot: 'var(--status-warn-dot)',
        text: 'var(--status-warn-text)',
        bg: 'var(--status-warn-bg)',
        border: 'var(--status-warn-border)',
      };
    case 'offline':
      return {
        label: 'Нет сигнала',
        dot: 'var(--text-muted)',
        text: 'var(--text-secondary)',
        bg: 'var(--bg-elevated)',
        border: 'var(--border-strong)',
      };
    case 'revoked':
      return {
        label: 'Доступ отозван',
        dot: 'var(--text-muted)',
        text: 'var(--text-muted)',
        bg: 'var(--bg-elevated)',
        border: 'var(--border-subtle)',
      };
    case 'error':
    default:
      return {
        label: 'Ошибка',
        dot: 'var(--status-danger-dot)',
        text: 'var(--status-danger-text)',
        bg: 'var(--status-danger-bg)',
        border: 'var(--status-danger-border)',
      };
  }
}

export function hermesDiscoveryLabel(status: string): {
  label: string;
  ok: boolean;
  hint: string;
} {
  switch (status) {
    case 'ready':
      return {
        label: 'Hermes CLI готов',
        ok: true,
        hint: 'Локальная установка Hermes обнаружена. Можно подключать профили в 1 клик.',
      };
    case 'not_installed':
      return {
        label: 'Hermes не найден',
        ok: false,
        hint: 'Установите Hermes Agent CLI на этот компьютер и нажмите «Обновить».',
      };
    case 'unsupported_target':
      return {
        label: 'Неподдерживаемая цель',
        ok: false,
        hint: 'Удалённый gateway/WSL в v1 не поддерживается — используйте локальный Hermes CLI.',
      };
    case 'managed_config':
      return {
        label: 'Управляемый конфиг (read-only)',
        ok: false,
        hint: 'Конфигурация Hermes защищена политикой — автоматическая запись отключена.',
      };
    case 'daemon_offline':
      return {
        label: 'Не удалось проверить',
        ok: false,
        hint: 'Нет связи со службой Callega — нажмите «Повторить».',
      };
    default:
      return {
        label: status,
        ok: false,
        hint: 'Проверьте установку Hermes CLI и права доступа к профилю.',
      };
  }
}

export function formatConflictError(code: string, fallbackMessage: string): string {
  switch (code) {
    case 'room_open_conflict':
      return 'Конфликт комнаты (409): в этой встрече уже активен бот в режиме «Свободный диалог». В одной комнате допускается только один открытый бот — переключите режим на «По вызову» или «Тихий секретарь».';
    case 'wake_phrase_conflict':
      return 'Конфликт триггер-фраз (409): фразы обращения пересекаются с другим активным ботом в этой комнате. Измените триггер-фразу в профиле или запустите бота без автоответов.';
    case 'duplicate_meeting':
      return 'В этой встрече уже работает бот Callega (409). Вы можете явно подтвердить подключение второго бота с раздельными обращениями.';
    case 'floor_busy':
      return 'Право речи занято другим ботом или участником (409 floor_busy). Повторите попытку, когда канал освободится.';
    case 'emergency_muted':
      return 'Вывод речи заблокирован кнопкой «Стоп голос» (409 emergency_muted). Нажмите «Возобновить речь», чтобы снять блокировку.';
    case 'revision_conflict':
      return 'Конфликт ревизии (409): настройки были изменены в другой вкладке или сессии. Состояние обновлено — повторите действие.';
    case 'binding_state_conflict':
      return 'Конфликт состояния привязки Hermes (409). Обновите статус привязок и попробуйте снова.';
    case 'generic_wake_word_forbidden':
      return 'Фраза вызова слишком общая (например, «коллега», «ассистент», «бот» или «callega»). Укажите более конкретное обращение.';
    case 'validation_error':
      return fallbackMessage || 'Проверьте корректность заполненных полей.';
    default:
      if (/generic_wake_word_forbidden/i.test(fallbackMessage)) {
        return 'Фраза вызова слишком общая (например, «коллега», «ассистент», «бот» или «callega»). Укажите более конкретное обращение.';
      }
      if (/unique constraint|already exists|duplicate/i.test(fallbackMessage)) {
        return 'Бот с таким системным именем уже существует. Измените имя и повторите попытку.';
      }
      return fallbackMessage;
  }
}
