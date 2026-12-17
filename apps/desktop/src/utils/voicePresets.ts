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

/**
 * Запрещённые слишком общие одиночные слова и омонимы для вызова бота
 * (зеркало crates/callega-protocol/src/voice.rs + фонетические омонимы).
 */
export const FORBIDDEN_GENERIC_WAKE_WORDS = [
  'коллега',
  'каллега',
  'колега',
  'калега',
  'коллеги',
  'callega',
  'kallega',
  'collega',
  'ассистент',
  'асистент',
  'бот',
  'assistant',
  'bot',
] as const;

export const TTS_VOICE_PRESETS: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'ru_m5', label: 'Мужской спокойный (ru_m5)' },
  { id: 'ru_f1', label: 'Женский мягкий (ru_f1)' },
  { id: 'ru_f2', label: 'Женский ясный (ru_f2)' },
  { id: 'ru_m1', label: 'Мужской диктор (ru_m1)' },
  { id: 'xenia', label: 'Женский быстрый — Ксения (xenia)' },
  { id: 'aidar', label: 'Мужской быстрый — Айдар (aidar)' },
];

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
    label: 'Чтение',
    title: 'Читать текст своих встреч',
    desc: 'Просмотр статуса и расшифровки встреч, запущенных этим ботом',
    defaultChecked: true,
  },
  {
    id: 'join',
    label: 'Звонки',
    title: 'Подключать и выводить этого бота',
    desc: 'Запуск бота по ссылке на созвон и завершение записи для этого профиля',
    defaultChecked: true,
  },
  {
    id: 'speak',
    label: 'Голос',
    title: 'Озвучивать реплики в звонке',
    desc: 'Произнесение голосовых фраз от имени бота во время встречи',
    defaultChecked: false,
    sensitive: true,
  },
  {
    id: 'screen',
    label: 'Экран',
    title: 'Просматривать кадры демонстрации экрана',
    desc: 'Доступ к ключевым слайдам и снимкам экрана во время встречи',
    defaultChecked: false,
    sensitive: true,
  },
  {
    id: 'summary',
    label: 'Итоги',
    title: 'Создавать и читать сводку встречи',
    desc: 'Формирование итогового резюме, решений и списка задач',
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
    output_enabled: false,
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
      'Только запись и заметки: бот внимательно слушает и ведёт конспект в полной тишине.',
    template: createQuietSecretaryConfig(),
  },
  {
    id: 'on_call',
    label: 'По вызову',
    description:
      'Отвечает, когда к нему обращаются по имени, и поддерживает диалог с собеседником ещё 10 секунд.',
    template: createOnCallConfig(),
  },
  {
    id: 'open_dialogue',
    label: 'Свободный диалог',
    description:
      'Отвечает на законченные реплики без обращения по имени, пропуская короткие «угу» и «понятно».',
    template: createOpenDialogueConfig(),
  },
];

export function collapseWhitespace(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ');
}

/** Нормализация фразы обращения: NFKC, нижний регистр, ё→е, буквенно-цифровые слова. */
export function normalizeWakePhrase(raw: string): string {
  const lower = raw.normalize('NFKC').toLowerCase().replace(/ё/g, 'е');
  return lower
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

export function isForbiddenGenericWakeWord(word: string): boolean {
  return (FORBIDDEN_GENERIC_WAKE_WORDS as readonly string[]).includes(word);
}

/**
 * Превентивная проверка одной фразы обращения перед добавлением или отправкой.
 */
export function validateSingleWakePhrase(
  raw: string,
  existingPhrases: readonly string[] = [],
  ignoreIndex = -1,
): FieldValidationError | null {
  const trimmed = collapseWhitespace(raw);
  if (!trimmed) {
    return {
      path: 'wake_phrases',
      code: 'empty_wake_phrase',
      message: 'Введите слово или короткую фразу для обращения к боту.',
    };
  }
  const chars = [...trimmed].length;
  if (chars < 4 || chars > 64) {
    return {
      path: 'wake_phrases',
      code: 'invalid_length',
      message: `Фраза «${trimmed}»: длина должна быть от 4 до 64 символов.`,
    };
  }
  const norm = normalizeWakePhrase(trimmed);
  const words = norm ? norm.split(' ') : [];
  if (words.length === 0 || words.length > 5) {
    return {
      path: 'wake_phrases',
      code: 'invalid_word_count',
      message: `Фраза «${trimmed}»: используйте от 1 до 5 слов.`,
    };
  }
  if (words.length === 1 && isForbiddenGenericWakeWord(words[0])) {
    return {
      path: 'wake_phrases',
      code: 'generic_wake_word_forbidden',
      message: `Слово «${trimmed}» звучит слишком обще (созвучно со словами «коллега», «ассистент» или «бот»). Укажите уникальное имя, например «Коллега Макс».`,
    };
  }
  for (let i = 0; i < existingPhrases.length; i += 1) {
    if (i === ignoreIndex) continue;
    if (normalizeWakePhrase(existingPhrases[i]) === norm) {
      return {
        path: 'wake_phrases',
        code: 'duplicate_wake_phrase',
        message: `Фраза «${trimmed}» уже есть в списке обращений.`,
      };
    }
  }
  return null;
}

/** Предлагает валидную фразу обращения из отображаемого имени бота, если она не слишком общая. */
export function suggestWakePhrase(displayName: string): string | null {
  const cleaned = collapseWhitespace(displayName);
  if (!cleaned) return null;
  if (validateSingleWakePhrase(cleaned)) return null;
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
  if (presetId === 'quiet_secretary' || presetId === 'custom') {
    return createQuietSecretaryConfig(preserved);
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
    default:
      return createQuietSecretaryConfig(preserved);
  }
}

/** Локальная проверка настроек голосового режима (зеркало серверной валидации). */
export function validateVoiceConfig(cfg: VoiceModeConfig): FieldValidationError[] {
  const errors: FieldValidationError[] = [];

  if (cfg.schema_version !== VOICE_SCHEMA_VERSION) {
    errors.push({
      path: 'schema_version',
      code: 'unsupported_version',
      message: 'Версия настроек голосового режима устарела. Выберите один из готовых режимов.',
    });
  }

  if (!cfg.output_enabled && cfg.activation !== 'off') {
    errors.push({
      path: 'activation',
      code: 'output_disabled_requires_activation_off',
      message: 'Когда голосовые ответы выключены, автоответы также должны быть отключены.',
    });
  }

  if (cfg.wake_phrases.length > 8) {
    errors.push({
      path: 'wake_phrases',
      code: 'too_many_wake_phrases',
      message: 'Можно добавить не более 8 фраз обращения.',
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
        message: `Фраза «${trimmed}»: используйте от 1 до 5 слов.`,
      });
      return;
    }
    if (words.length === 1 && isForbiddenGenericWakeWord(words[0])) {
      errors.push({
        path: `wake_phrases[${idx}]`,
        code: 'generic_wake_word_forbidden',
        message: `Слово «${trimmed}» звучит слишком обще (созвучно со словами «коллега», «ассистент» или «бот»). Укажите уникальное имя, например «Коллега Макс».`,
      });
      return;
    }
    if (seenNorm.has(norm)) {
      errors.push({
        path: `wake_phrases[${idx}]`,
        code: 'duplicate_wake_phrase',
        message: `Фраза «${trimmed}» указана дважды.`,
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
      message: 'В режиме «По вызову» добавьте хотя бы одну фразу обращения к боту.',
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
        message: 'Окно продолжения беседы должно быть 0 сек (всегда звать по имени) или от 5 до 120 сек.',
      });
    }
  } else if (cfg.active_window_ms !== 0) {
    errors.push({
      path: 'active_window_ms',
      code: 'window_must_be_zero',
      message: 'Окно продолжения беседы доступно только в режиме «По вызову».',
    });
  }

  if (cfg.eot.short_silence_ms < 300 || cfg.eot.short_silence_ms > 900) {
    errors.push({
      path: 'eot.short_silence_ms',
      code: 'out_of_range',
      message: 'Короткая пауза конца фразы: от 300 до 900 мс.',
    });
  }
  if (cfg.eot.long_silence_ms < 900 || cfg.eot.long_silence_ms > 2000) {
    errors.push({
      path: 'eot.long_silence_ms',
      code: 'out_of_range',
      message: 'Длинная пауза конца фразы: от 900 до 2000 мс.',
    });
  }
  if (cfg.eot.long_silence_ms < cfg.eot.short_silence_ms + 200) {
    errors.push({
      path: 'eot.long_silence_ms',
      code: 'eot_gap_too_small',
      message: 'Длинная пауза конца фразы должна быть минимум на 200 мс больше короткой.',
    });
  }
  if (cfg.eot.max_turn_ms < 5_000 || cfg.eot.max_turn_ms > 25_000) {
    errors.push({
      path: 'eot.max_turn_ms',
      code: 'out_of_range',
      message: 'Максимальная длина одной реплики: от 5 до 25 сек.',
    });
  }

  if (cfg.activation !== 'off' && cfg.speech.style !== 'concise_dialogue') {
    errors.push({
      path: 'speech.style',
      code: 'invalid_voice_speech_style',
      message: 'Для голосовых автоответов выберите стиль «Краткий устный ответ».',
    });
  }
  if (cfg.speech.max_sentences < 1 || cfg.speech.max_sentences > 2) {
    errors.push({
      path: 'speech.max_sentences',
      code: 'out_of_range',
      message: 'Лимит предложений в ответе: 1 или 2.',
    });
  }
  if (cfg.speech.max_words < 8 || cfg.speech.max_words > 25) {
    errors.push({
      path: 'speech.max_words',
      code: 'out_of_range',
      message: 'Лимит слов в ответе: от 8 до 25.',
    });
  }

  if (cfg.talkativeness.dialogue_max_ms < 15_000 || cfg.talkativeness.dialogue_max_ms > 300_000) {
    errors.push({
      path: 'talkativeness.dialogue_max_ms',
      code: 'out_of_range',
      message: 'Максимальная серия диалога: от 15 до 300 сек.',
    });
  }
  if (cfg.talkativeness.reply_budget_tokens < 1 || cfg.talkativeness.reply_budget_tokens > 10) {
    errors.push({
      path: 'talkativeness.reply_budget_tokens',
      code: 'out_of_range',
      message: 'Лимит ответов подряд без паузы: от 1 до 10.',
    });
  }
  if (
    cfg.talkativeness.reply_budget_refill_ms < 1_000 ||
    cfg.talkativeness.reply_budget_refill_ms > 120_000
  ) {
    errors.push({
      path: 'talkativeness.reply_budget_refill_ms',
      code: 'out_of_range',
      message: 'Интервал восстановления лимита ответов: от 1 до 120 сек.',
    });
  }
  if (cfg.talkativeness.min_reply_gap_ms < 0 || cfg.talkativeness.min_reply_gap_ms > 10_000) {
    errors.push({
      path: 'talkativeness.min_reply_gap_ms',
      code: 'out_of_range',
      message: 'Минимальная пауза между ответами: от 0 до 10 000 мс.',
    });
  }
  if (cfg.talkativeness.max_talk_ratio < 0.05 || cfg.talkativeness.max_talk_ratio > 0.8) {
    errors.push({
      path: 'talkativeness.max_talk_ratio',
      code: 'out_of_range',
      message: 'Максимальная доля речи бота во встрече: от 5% до 80%.',
    });
  }
  if (cfg.talkativeness.entry_quiet_ms < 0 || cfg.talkativeness.entry_quiet_ms > 15_000) {
    errors.push({
      path: 'talkativeness.entry_quiet_ms',
      code: 'out_of_range',
      message: 'Тишина после входа в звонок: от 0 до 15 сек.',
    });
  }

  return errors;
}

/** Локальная проверка тестовой реплики на совпадение с фразами обращения. */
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
      return 'Свои настройки';
  }
}

export function activationLabel(mode: VoiceActivationMode): string {
  switch (mode) {
    case 'off':
      return 'Автоответы выключены';
    case 'wake_phrase':
      return 'По фразе обращения';
    case 'open':
      return 'Свободный диалог';
  }
}

export function bargeInSensitivityLabel(sens: BargeInSensitivity): string {
  switch (sens) {
    case 'low':
      return 'Спокойная — ждёт явной фразы (430 мс)';
    case 'balanced':
      return 'Сбалансированная (300 мс)';
    case 'high':
      return 'Мгновенная — замолкает сразу (200 мс)';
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
        label: 'Ждёт очереди сказать',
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
        label: 'Прервано собеседником',
        dot: 'var(--status-warn-dot)',
        text: 'var(--status-warn-text)',
        bg: 'var(--status-warn-bg)',
        border: 'var(--status-warn-border)',
      };
    case 'degraded':
      return {
        label: 'Голос недоступен (идёт запись)',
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
      return 'Голосовые ответы отключены';
    case 'paused':
      return 'Автоответы на паузе';
    case 'waiting_wake':
      return 'Ждёт обращения по имени';
    case 'window_expired':
      return 'Окно продолжения беседы закрылось';
    case 'unknown_source':
      return 'Не удалось определить говорящего — только запись';
    case 'peer_bot':
      return 'Речь соседнего бота пропущена';
    case 'echo':
      return 'Подавлено эхо микрофона';
    case 'backchannel':
      return 'Короткая реплика («угу / понятно»)';
    case 'incomplete_turn':
      return 'Незавершённая фраза (сохранено в запись)';
    case 'floor_busy':
      return 'Сейчас говорит другой помощник';
    case 'floor_lost':
      return 'Очередь речи передана участнику';
    case 'cancelled':
      return 'Ответ отменён';
    case 'voice_backpressure':
      return 'Высокая нагрузка — работает только запись';
    case 'voice_dependency_unavailable':
      return 'Сервис распознавания или синтеза речи недоступен';
    case 'thinking_off_unavailable':
      return 'Модель не поддерживает быстрый режим ответа';
    default:
      return reason;
  }
}

export function floorStateLabel(state: FloorState): string {
  switch (state) {
    case 'free':
      return 'Свободно';
    case 'granted':
      return 'Очередь речи передана';
    case 'speaking':
      return 'Идёт озвучка';
    case 'cooldown':
      return 'Короткая пауза после ответа';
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
        label: 'Ошибка подключения',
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
        label: 'Локальный Hermes готов',
        ok: true,
        hint: 'Обнаружена локальная установка Hermes. Можно подключить бота в 1 клик.',
      };
    case 'not_installed':
      return {
        label: 'Hermes не найден',
        ok: false,
        hint: 'Установите Hermes Agent на этот компьютер и нажмите «Обновить».',
      };
    case 'unsupported_target':
      return {
        label: 'Неподдерживаемое окружение',
        ok: false,
        hint: 'Удалённое подключение пока не поддерживается — используйте локальный Hermes на этом компьютере.',
      };
    case 'managed_config':
      return {
        label: 'Конфигурация защищена от изменений',
        ok: false,
        hint: 'Настройки Hermes управляются политикой организации — автоматическая привязка отключена.',
      };
    case 'daemon_offline':
      return {
        label: 'Не удалось проверить статус',
        ok: false,
        hint: 'Нет связи с фоновой службой Callega — нажмите «Обновить».',
      };
    default:
      return {
        label: 'Требуется проверка',
        ok: false,
        hint: 'Проверьте установку Hermes и права доступа к профилю.',
      };
  }
}

export function formatConflictError(code: string, fallbackMessage: string): string {
  switch (code) {
    case 'room_open_conflict':
      return 'В этой встрече уже работает бот в режиме «Свободный диалог». В одной комнате свободно говорить может только один бот — переключите режим на «По вызову» или «Тихий секретарь».';
    case 'wake_phrase_conflict':
      return 'Фразы обращения совпадают с другим активным ботом в этой встрече. Измените фразу обращения в настройках бота или запустите его в тихом режиме.';
    case 'duplicate_meeting':
      return 'В этой встрече уже работает бот Callega. Подтвердите подключение второго помощника с отдельными фразами обращения.';
    case 'floor_busy':
      return 'Сейчас говорит другой участник или помощник. Повторите отправку через пару секунд, когда реплика завершится.';
    case 'emergency_muted':
      return 'Голос бота временно отключён кнопкой «Стоп голос». Нажмите «Возобновить речь», чтобы снова разрешить ответы.';
    case 'revision_conflict':
      return 'Настройки бота были изменены в другом окне. Свежая версия уже загружена — проверьте поля и сохраните ещё раз.';
    case 'binding_state_conflict':
      return 'Состояние подключения Hermes обновилось. Нажмите «Обновить» и повторите действие.';
    case 'generic_wake_word_forbidden':
      return 'Фраза обращения звучит слишком обще (например, «коллега», «ассистент» или «бот»). Укажите более конкретное имя.';
    case 'validation_error':
      return fallbackMessage || 'Проверьте правильность заполненных полей.';
    default:
      if (/generic_wake_word_forbidden/i.test(fallbackMessage)) {
        return 'Фраза обращения звучит слишком обще (например, «коллега», «ассистент» или «бот»). Укажите более конкретное имя.';
      }
      if (/unique constraint|already exists|duplicate/i.test(fallbackMessage)) {
        return 'Бот с таким системным именем уже существует. Укажите другое имя и повторите попытку.';
      }
      return fallbackMessage.replace(/\s*\(409[^)]*\)/g, '');
  }
}
