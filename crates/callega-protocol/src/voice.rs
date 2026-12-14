//! Контракт Voice Mode v1, Room Roster / Floor Control и 1-click привязки Hermes Agent.
//!
//! Единый источник истины (wire-формат `snake_case`, версия схемы `1`) для:
//! * `callega-daemon` (SQLite, REST API, RoomCoordinator, HermesBindingManager);
//! * `callega-core` (Python/Pydantic JSONL IPC и голосовой конвейер);
//! * `callega-mcp` (scoped stdio-коннектор).

use std::collections::HashSet;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::bot_profile::ResponseStyle;

/// Текущая версия схемы `VoiceModeConfig`.
pub const VOICE_SCHEMA_VERSION: u16 = 1;
/// Текущая версия голосового IPC-протокола (`join` / `ready`).
pub const IPC_VOICE_VERSION: u16 = 1;
/// Обязательные capabilities голосового воркера v1.
pub const REQUIRED_VOICE_CAPABILITIES: &[&str] = &[
    "room_floor_v1",
    "mic_watchdog_v1",
    "source_identity_v1",
];

/// Запрещённые слишком общие одиночные wake-слова (см. VOICE_AND_HERMES_DESIGN.md §2).
pub const FORBIDDEN_GENERIC_WAKE_WORDS: &[&str] = &[
    "коллега",
    "каллега",
    "ассистент",
    "бот",
    "assistant",
    "bot",
];

/// Пресет голосового поведения (метка набора; при ручном отклонении параметров → `custom`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VoicePresetId {
    /// Только запись и заметки; автоответ выключен; ручной `say` разрешён через floor.
    #[default]
    QuietSecretary,
    /// Реагирует на wake-фразу + скользящее окно диалога (10 с) по спикеру.
    OnCall,
    /// Свободный диалог без имени (один открытый бот на комнату, усиленный backchannel-фильтр).
    OpenDialogue,
    /// Пользовательская комбинация настроек.
    Custom,
}

/// Режим активации автоответов.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VoiceActivationMode {
    #[default]
    Off,
    WakePhrase,
    Open,
}

/// Режим детектора конца хода (End-of-Turn).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EotMode {
    #[default]
    Semantic,
    Silence,
}

/// Политика фильтрации коротких подтверждений (backchannel: «да», «угу», «ладно»).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BackchannelPolicy {
    #[default]
    Balanced,
    Strong,
    Off,
}

/// Чувствительность двухфазного barge-in (пороги подтверждения человеческой речи: 430 / 300 / 200 мс).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BargeInSensitivity {
    Low,
    #[default]
    Balanced,
    High,
}

impl BargeInSensitivity {
    /// Порог длительности подтверждённой человеческой речи (мс).
    pub const fn threshold_ms(self) -> u16 {
        match self {
            BargeInSensitivity::Low => 430,
            BargeInSensitivity::Balanced => 300,
            BargeInSensitivity::High => 200,
        }
    }
}

/// Политика защиты от cross-talk между ботами (в v1 строго `strict`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CrossTalkPolicy {
    #[default]
    Strict,
}

/// Политика reasoning/thinking токенов LLM.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ThinkingPolicy {
    #[default]
    Off,
    ProviderDefault,
}

/// Настройки End-of-Turn детектора.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EotConfig {
    #[serde(default)]
    pub mode: EotMode,
    /// Короткая пауза для завершённых фраз (300..=900 мс).
    #[serde(default = "default_short_silence_ms")]
    pub short_silence_ms: u16,
    /// Длинная пауза для незавершённых фраз/размышлений (900..=2000 мс, разрыв >= 200 мс).
    #[serde(default = "default_long_silence_ms")]
    pub long_silence_ms: u16,
    /// Максимальная длительность одного хода (5000..=25000 мс).
    #[serde(default = "default_max_turn_ms")]
    pub max_turn_ms: u32,
}

fn default_short_silence_ms() -> u16 {
    520
}
fn default_long_silence_ms() -> u16 {
    1250
}
fn default_max_turn_ms() -> u32 {
    20_000
}

impl Default for EotConfig {
    fn default() -> Self {
        Self {
            mode: EotMode::Semantic,
            short_silence_ms: default_short_silence_ms(),
            long_silence_ms: default_long_silence_ms(),
            max_turn_ms: default_max_turn_ms(),
        }
    }
}

/// Настройки двухфазного перебивания (barge-in, строго только на подтверждённых людей).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BargeInConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub sensitivity: BargeInSensitivity,
}

impl Default for BargeInConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            sensitivity: BargeInSensitivity::Balanced,
        }
    }
}

/// Параметры генерации и озвучивания речи.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SpeechConfig {
    #[serde(default)]
    pub style: ResponseStyle,
    /// Максимум предложений в устном ответе (1..=2).
    #[serde(default = "default_max_sentences")]
    pub max_sentences: u8,
    /// Максимум слов в устном ответе (8..=25).
    #[serde(default = "default_max_words")]
    pub max_words: u8,
    #[serde(default)]
    pub thinking: ThinkingPolicy,
    #[serde(default = "default_true")]
    pub stream_tts: bool,
}

fn default_max_sentences() -> u8 {
    2
}
fn default_max_words() -> u8 {
    25
}
fn default_true() -> bool {
    true
}

impl Default for SpeechConfig {
    fn default() -> Self {
        Self {
            style: ResponseStyle::ConciseDialogue,
            max_sentences: default_max_sentences(),
            max_words: default_max_words(),
            thinking: ThinkingPolicy::Off,
            stream_tts: true,
        }
    }
}

/// Политика защиты от болтливости (токен-ведро, доля речи, паузы, потолок диалога).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TalkativenessPolicy {
    /// Потолок длительности одного диалога со спикером (мс; по умолчанию 90 с).
    #[serde(default = "default_dialogue_max_ms")]
    pub dialogue_max_ms: u32,
    /// Ёмкость токен-ведра автоответов (по умолчанию 2).
    #[serde(default = "default_reply_budget_tokens")]
    pub reply_budget_tokens: u8,
    /// Период пополнения 1 токена (мс; по умолчанию 15 с).
    #[serde(default = "default_reply_budget_refill_ms")]
    pub reply_budget_refill_ms: u32,
    /// Минимальная пауза между автоответами (мс; по умолчанию 1500 мс).
    #[serde(default = "default_min_reply_gap_ms")]
    pub min_reply_gap_ms: u32,
    /// Максимальная доля речи бота от длительности встречи (0.2 в wake, 0.5 в open).
    #[serde(default = "default_max_talk_ratio")]
    pub max_talk_ratio: f32,
    /// Тишина после входа во встречу (мс; по умолчанию 3000 мс).
    #[serde(default = "default_entry_quiet_ms")]
    pub entry_quiet_ms: u32,
}

fn default_dialogue_max_ms() -> u32 {
    90_000
}
fn default_reply_budget_tokens() -> u8 {
    2
}
fn default_reply_budget_refill_ms() -> u32 {
    15_000
}
fn default_min_reply_gap_ms() -> u32 {
    1_500
}
fn default_max_talk_ratio() -> f32 {
    0.2
}
fn default_entry_quiet_ms() -> u32 {
    3_000
}

impl Default for TalkativenessPolicy {
    fn default() -> Self {
        Self {
            dialogue_max_ms: default_dialogue_max_ms(),
            reply_budget_tokens: default_reply_budget_tokens(),
            reply_budget_refill_ms: default_reply_budget_refill_ms(),
            min_reply_gap_ms: default_min_reply_gap_ms(),
            max_talk_ratio: default_max_talk_ratio(),
            entry_quiet_ms: default_entry_quiet_ms(),
        }
    }
}

impl TalkativenessPolicy {
    pub fn open_dialogue_default() -> Self {
        Self {
            max_talk_ratio: 0.5,
            ..Self::default()
        }
    }
}

/// Ошибка валидации конкретного поля конфигурации.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FieldValidationError {
    pub path: String,
    pub code: String,
    pub message: String,
}

impl FieldValidationError {
    pub fn new(path: impl Into<String>, code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            path: path.into(),
            code: code.into(),
            message: message.into(),
        }
    }
}

/// Полная конфигурация голосового режима v1 (`BotProfile.voice_config`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VoiceModeConfig {
    pub schema_version: u16,
    pub preset_id: VoicePresetId,
    pub output_enabled: bool,
    pub activation: VoiceActivationMode,
    #[serde(default)]
    pub wake_phrases: Vec<String>,
    /// Скользящее окно диалога по спикеру (мс): `0` или `5000..=120000` (дефолт пресета `on_call` = 10 000 мс).
    #[serde(default)]
    pub active_window_ms: u32,
    #[serde(default)]
    pub eot: EotConfig,
    #[serde(default)]
    pub backchannel: BackchannelPolicy,
    #[serde(default)]
    pub barge_in: BargeInConfig,
    #[serde(default)]
    pub cross_talk: CrossTalkPolicy,
    #[serde(default)]
    pub speech: SpeechConfig,
    #[serde(default)]
    pub talkativeness: TalkativenessPolicy,
}

impl Default for VoiceModeConfig {
    fn default() -> Self {
        Self::quiet_secretary()
    }
}

impl VoiceModeConfig {
    /// Пресет 1: «Тихий секретарь» — только транскрипт/заметки; ручной `say` разрешён через floor.
    pub fn quiet_secretary() -> Self {
        Self {
            schema_version: VOICE_SCHEMA_VERSION,
            preset_id: VoicePresetId::QuietSecretary,
            output_enabled: true,
            activation: VoiceActivationMode::Off,
            wake_phrases: Vec::new(),
            active_window_ms: 0,
            eot: EotConfig::default(),
            backchannel: BackchannelPolicy::Balanced,
            barge_in: BargeInConfig {
                enabled: false,
                sensitivity: BargeInSensitivity::Balanced,
            },
            cross_talk: CrossTalkPolicy::Strict,
            speech: SpeechConfig::default(),
            talkativeness: TalkativenessPolicy::default(),
        }
    }

    /// Пресет 2: «Коллега по вызову» — активация по wake-фразе + скользящее окно 10 с по спикеру.
    pub fn on_call(wake_phrases: Vec<String>) -> Self {
        Self {
            schema_version: VOICE_SCHEMA_VERSION,
            preset_id: VoicePresetId::OnCall,
            output_enabled: true,
            activation: VoiceActivationMode::WakePhrase,
            wake_phrases,
            active_window_ms: 10_000,
            eot: EotConfig::default(),
            backchannel: BackchannelPolicy::Balanced,
            barge_in: BargeInConfig {
                enabled: true,
                sensitivity: BargeInSensitivity::Balanced,
            },
            cross_talk: CrossTalkPolicy::Strict,
            speech: SpeechConfig::default(),
            talkativeness: TalkativenessPolicy::default(),
        }
    }

    /// Пресет 3: «Свободный диалог» — без wake-слова, усиленный backchannel-фильтр, один открытый бот на комнату.
    pub fn open_dialogue() -> Self {
        Self {
            schema_version: VOICE_SCHEMA_VERSION,
            preset_id: VoicePresetId::OpenDialogue,
            output_enabled: true,
            activation: VoiceActivationMode::Open,
            wake_phrases: Vec::new(),
            active_window_ms: 0,
            eot: EotConfig::default(),
            backchannel: BackchannelPolicy::Strong,
            barge_in: BargeInConfig {
                enabled: true,
                sensitivity: BargeInSensitivity::Balanced,
            },
            cross_talk: CrossTalkPolicy::Strict,
            speech: SpeechConfig::default(),
            talkativeness: TalkativenessPolicy::open_dialogue_default(),
        }
    }

    /// Строит конфигурацию по выбранному пресету (с подстановкой wake-фраз при необходимости).
    pub fn from_preset(preset_id: VoicePresetId, wake_phrases: Vec<String>) -> Self {
        match preset_id {
            VoicePresetId::QuietSecretary | VoicePresetId::Custom => {
                let mut cfg = Self::quiet_secretary();
                cfg.wake_phrases = wake_phrases;
                cfg
            }
            VoicePresetId::OnCall => Self::on_call(wake_phrases),
            VoicePresetId::OpenDialogue => {
                let mut cfg = Self::open_dialogue();
                cfg.wake_phrases = wake_phrases;
                cfg
            }
        }
    }

    /// Каталог 3 пресетов для `GET /api/v1/voice/presets`.
    pub fn presets_catalog() -> Vec<VoicePresetDescriptor> {
        vec![
            VoicePresetDescriptor {
                id: VoicePresetId::QuietSecretary,
                label: "Тихий секретарь".to_string(),
                description: "Только запись и заметки; бот не отвечает сам, но может произнести явную команду say.".to_string(),
                template: Self::quiet_secretary(),
            },
            VoicePresetDescriptor {
                id: VoicePresetId::OnCall,
                label: "Коллега по вызову".to_string(),
                description: "Реагирует на своё имя с запросом и удерживает окно диалога 10 с для того же участника.".to_string(),
                template: Self::on_call(Vec::new()),
            },
            VoicePresetDescriptor {
                id: VoicePresetId::OpenDialogue,
                label: "Свободный диалог".to_string(),
                description: "Без имени, но только на законченный ход с усиленным backchannel-фильтром; один открытый бот на комнату.".to_string(),
                template: Self::open_dialogue(),
            },
        ]
    }

    /// Сравнивает настройки с шаблоном пресета (игнорируя `wake_phrases` и `preset_id`).
    fn matches_template(&self, tpl: &Self) -> bool {
        self.schema_version == tpl.schema_version
            && self.output_enabled == tpl.output_enabled
            && self.activation == tpl.activation
            && self.active_window_ms == tpl.active_window_ms
            && self.eot == tpl.eot
            && self.backchannel == tpl.backchannel
            && self.barge_in == tpl.barge_in
            && self.cross_talk == tpl.cross_talk
            && self.speech == tpl.speech
            && self.talkativeness == tpl.talkativeness
    }

    /// Вычисляет канонический `preset_id` по фактическим полям (замена wake-фраз не меняет метку).
    pub fn detect_preset_id(&self) -> VoicePresetId {
        if self.matches_template(&Self::quiet_secretary()) {
            VoicePresetId::QuietSecretary
        } else if self.matches_template(&Self::on_call(Vec::new())) {
            VoicePresetId::OnCall
        } else if self.matches_template(&Self::open_dialogue()) {
            VoicePresetId::OpenDialogue
        } else {
            VoicePresetId::Custom
        }
    }

    /// Строгая валидация v1 и пересчёт `preset_id`.
    pub fn validate_and_normalize(&mut self) -> Result<(), Vec<FieldValidationError>> {
        let mut errors = Vec::new();

        if self.schema_version != VOICE_SCHEMA_VERSION {
            errors.push(FieldValidationError::new(
                "schema_version",
                "unsupported_version",
                format!("expected schema_version={VOICE_SCHEMA_VERSION}, got {}", self.schema_version),
            ));
        }

        if !self.output_enabled && self.activation != VoiceActivationMode::Off {
            errors.push(FieldValidationError::new(
                "activation",
                "output_disabled_requires_activation_off",
                "when output_enabled is false, activation must be 'off'",
            ));
        }

        // Wake phrases validation & trimming.
        if self.wake_phrases.len() > 8 {
            errors.push(FieldValidationError::new(
                "wake_phrases",
                "too_many_wake_phrases",
                "at most 8 wake phrases allowed",
            ));
        }
        let mut cleaned_phrases = Vec::with_capacity(self.wake_phrases.len());
        let mut seen_norm = HashSet::new();
        for (idx, raw) in self.wake_phrases.iter().enumerate() {
            let trimmed = collapse_whitespace(raw);
            let char_count = trimmed.chars().count();
            if !(4..=64).contains(&char_count) {
                errors.push(FieldValidationError::new(
                    format!("wake_phrases[{idx}]"),
                    "invalid_length",
                    "wake phrase must be 4..=64 Unicode characters after trim",
                ));
                continue;
            }
            let norm = normalize_wake_phrase(&trimmed);
            let words: Vec<&str> = norm.split_whitespace().collect();
            if words.is_empty() || words.len() > 5 {
                errors.push(FieldValidationError::new(
                    format!("wake_phrases[{idx}]"),
                    "invalid_word_count",
                    "wake phrase must contain 1..=5 words",
                ));
                continue;
            }
            if words.len() == 1 && FORBIDDEN_GENERIC_WAKE_WORDS.contains(&words[0]) {
                errors.push(FieldValidationError::new(
                    format!("wake_phrases[{idx}]"),
                    "generic_wake_word_forbidden",
                    format!("overly generic single wake word '{trimmed}' is forbidden; use a distinct name or multi-word phrase"),
                ));
                continue;
            }
            if !seen_norm.insert(norm) {
                errors.push(FieldValidationError::new(
                    format!("wake_phrases[{idx}]"),
                    "duplicate_wake_phrase",
                    format!("duplicate normalized wake phrase '{trimmed}'"),
                ));
                continue;
            }
            cleaned_phrases.push(trimmed);
        }
        if self.activation == VoiceActivationMode::WakePhrase && cleaned_phrases.is_empty() && errors.is_empty() {
            errors.push(FieldValidationError::new(
                "wake_phrases",
                "wake_phrase_required",
                "at least one valid wake phrase is required when activation is 'wake_phrase'",
            ));
        }

        // Active window validation.
        match self.activation {
            VoiceActivationMode::Off | VoiceActivationMode::Open => {
                if self.active_window_ms != 0 {
                    errors.push(FieldValidationError::new(
                        "active_window_ms",
                        "window_must_be_zero",
                        "active_window_ms must be 0 when activation is 'off' or 'open'",
                    ));
                }
            }
            VoiceActivationMode::WakePhrase => {
                if self.active_window_ms != 0 && !(5_000..=120_000).contains(&self.active_window_ms) {
                    errors.push(FieldValidationError::new(
                        "active_window_ms",
                        "out_of_range",
                        "active_window_ms must be 0 or in 5000..=120000",
                    ));
                }
            }
        }

        // EOT ranges.
        if !(300..=900).contains(&self.eot.short_silence_ms) {
            errors.push(FieldValidationError::new(
                "eot.short_silence_ms",
                "out_of_range",
                "eot.short_silence_ms must be in 300..=900",
            ));
        }
        if !(900..=2000).contains(&self.eot.long_silence_ms) {
            errors.push(FieldValidationError::new(
                "eot.long_silence_ms",
                "out_of_range",
                "eot.long_silence_ms must be in 900..=2000",
            ));
        }
        if self.eot.long_silence_ms < self.eot.short_silence_ms.saturating_add(200) {
            errors.push(FieldValidationError::new(
                "eot.long_silence_ms",
                "eot_gap_too_small",
                "eot.long_silence_ms must be at least 200ms greater than short_silence_ms",
            ));
        }
        if !(5_000..=25_000).contains(&self.eot.max_turn_ms) {
            errors.push(FieldValidationError::new(
                "eot.max_turn_ms",
                "out_of_range",
                "eot.max_turn_ms must be in 5000..=25000",
            ));
        }

        // Speech limits.
        if self.activation != VoiceActivationMode::Off && self.speech.style != ResponseStyle::ConciseDialogue {
            errors.push(FieldValidationError::new(
                "speech.style",
                "invalid_voice_speech_style",
                "auto-reply voice mode requires speech.style='concise_dialogue'",
            ));
        }
        if !(1..=2).contains(&self.speech.max_sentences) {
            errors.push(FieldValidationError::new(
                "speech.max_sentences",
                "out_of_range",
                "speech.max_sentences must be in 1..=2",
            ));
        }
        if !(8..=25).contains(&self.speech.max_words) {
            errors.push(FieldValidationError::new(
                "speech.max_words",
                "out_of_range",
                "speech.max_words must be in 8..=25",
            ));
        }

        // Talkativeness policy ranges.
        if !(15_000..=300_000).contains(&self.talkativeness.dialogue_max_ms) {
            errors.push(FieldValidationError::new(
                "talkativeness.dialogue_max_ms",
                "out_of_range",
                "talkativeness.dialogue_max_ms must be in 15000..=300000",
            ));
        }
        if !(1..=10).contains(&self.talkativeness.reply_budget_tokens) {
            errors.push(FieldValidationError::new(
                "talkativeness.reply_budget_tokens",
                "out_of_range",
                "talkativeness.reply_budget_tokens must be in 1..=10",
            ));
        }
        if !(1_000..=120_000).contains(&self.talkativeness.reply_budget_refill_ms) {
            errors.push(FieldValidationError::new(
                "talkativeness.reply_budget_refill_ms",
                "out_of_range",
                "talkativeness.reply_budget_refill_ms must be in 1000..=120000",
            ));
        }
        if self.talkativeness.min_reply_gap_ms > 10_000 {
            errors.push(FieldValidationError::new(
                "talkativeness.min_reply_gap_ms",
                "out_of_range",
                "talkativeness.min_reply_gap_ms must be <= 10000",
            ));
        }
        if !(0.05..=0.8).contains(&self.talkativeness.max_talk_ratio) {
            errors.push(FieldValidationError::new(
                "talkativeness.max_talk_ratio",
                "out_of_range",
                "talkativeness.max_talk_ratio must be in 0.05..=0.8",
            ));
        }
        if self.talkativeness.entry_quiet_ms > 15_000 {
            errors.push(FieldValidationError::new(
                "talkativeness.entry_quiet_ms",
                "out_of_range",
                "talkativeness.entry_quiet_ms must be <= 15000",
            ));
        }

        if !errors.is_empty() {
            return Err(errors);
        }

        self.wake_phrases = cleaned_phrases;
        self.preset_id = self.detect_preset_id();
        Ok(())
    }
}

/// Описание пресета для `GET /api/v1/voice/presets`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct VoicePresetDescriptor {
    pub id: VoicePresetId,
    pub label: String,
    pub description: String,
    pub template: VoiceModeConfig,
}

/// Глобальные настройки пресета по умолчанию для новых профилей (`GET/PUT /api/v1/voice/defaults`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VoiceDefaultsV1 {
    pub default_preset_id: VoicePresetId,
    pub revision: u64,
}

impl Default for VoiceDefaultsV1 {
    fn default() -> Self {
        Self {
            default_preset_id: VoicePresetId::QuietSecretary,
            revision: 1,
        }
    }
}

/// Снимок голосовых настроек конкретной активной встречи.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EffectiveVoice {
    pub config: VoiceModeConfig,
    pub profile_revision: u64,
    pub voice_revision: u64,
    #[serde(default)]
    pub suspended: bool,
}

/// Роль бота в комнате для multi-bot координации.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RoomRole {
    OpenCandidate,
    Addressed,
    #[default]
    Passive,
}

/// Политика комнаты, передаваемая воркеру в `join`.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct RoomPolicy {
    pub role: RoomRole,
}

/// Класс источника аудио/реплики (доказуемая атрибуция, никогда не смешивает ботов и людей).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SourceKind {
    SelfBot,
    PeerBot,
    Human,
    #[default]
    Unknown,
    Mixed,
}

/// Стадия голосового конвейера воркера.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VoiceStage {
    #[default]
    Idle,
    Standby,
    Listening,
    Collecting,
    WaitingFloor,
    Generating,
    Speaking,
    Interrupted,
    Degraded,
}

/// Закрытый перечень причин фильтрации/переходов голосового конвейера.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VoiceReason {
    VoiceDisabled,
    Paused,
    WaitingWake,
    WindowExpired,
    UnknownSource,
    PeerBot,
    Echo,
    Backchannel,
    IncompleteTurn,
    FloorBusy,
    FloorLost,
    Cancelled,
    VoiceBackpressure,
    VoiceDependencyUnavailable,
    ThinkingOffUnavailable,
    #[default]
    None,
}

/// Состояние арбитра права речи комнаты (floor).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FloorState {
    #[default]
    Free,
    Granted,
    Speaking,
    Cooldown,
}

/// Тип заявки на право речи (приоритет: `wake` > `follow_up` > `open`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FloorIntentKind {
    Wake,
    FollowUp,
    Open,
}

impl FloorIntentKind {
    pub const fn priority_rank(self) -> u8 {
        match self {
            FloorIntentKind::Wake => 0,
            FloorIntentKind::FollowUp => 1,
            FloorIntentKind::Open => 2,
        }
    }
}

/// Аренда права речи с fencing-токеном и TTL.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FloorLease {
    pub lease_id: String,
    pub daemon_epoch: String,
    pub fence: u64,
    pub ttl_ms: u32,
}

/// Фаза воспроизведения чанка речи (`speech_progress` / `room_echo_hint`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SpeechPhase {
    Started,
    Completed,
    Interrupted,
    Failed,
}

/// Запись о боте в ростере комнаты (`room_roster` D→W).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RoomBotEntry {
    pub session_id: String,
    pub bot_profile_id: String,
    pub display_name: String,
    #[serde(default)]
    pub aliases: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub platform_peer_id: Option<String>,
    #[serde(default)]
    pub wake_phrases: Vec<String>,
}

/// Снимок одного активного источника речи (`voice_activity` W→D).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ActiveVoiceSource {
    pub speaker_key: String,
    pub source_kind: SourceKind,
    pub frame_epoch: u64,
    pub voiced_ms: u32,
}

/// Сведения об участнике из `source_snapshot`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SourcePeerInfo {
    pub peer_id: String,
    pub display_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub platform_bot_hint: Option<bool>,
}

/// Доказательность связи трека со спикером.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TrackEvidence {
    PlatformPeer,
    Inferred,
    NameOnly,
    #[default]
    None,
}

/// Сведения об аудиотреке из `source_snapshot`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SourceTrackInfo {
    pub frame_epoch: u64,
    pub pc_id: String,
    pub track_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssrc: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub csrc: Option<String>,
    #[serde(default)]
    pub pooled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peer_id: Option<String>,
    #[serde(default)]
    pub evidence: TrackEvidence,
}

/// Статус привязки профиля Callega к Hermes Agent.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HermesBindingStatus {
    #[default]
    Pending,
    Configured,
    Connected,
    Offline,
    Revoked,
    Error,
}

/// Целевая локальная установка и профиль Hermes (без утечки локальных путей).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HermesTarget {
    pub install_id: String,
    pub hermes_profile_id: String,
    pub label: String,
}

/// Внешнее представление привязки Hermes (без токена, его хеша и путей).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HermesBinding {
    pub id: String,
    pub callega_profile_id: String,
    pub target: HermesTarget,
    pub server_name: String,
    pub scopes: Vec<String>,
    pub status: HermesBindingStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_checked_at: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_seen_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

// =============================================================================
// Нормализация и валидация wake-фраз
// =============================================================================

fn collapse_whitespace(raw: &str) -> String {
    raw.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Нормализация wake-фразы: lower, `ё → е`, выделение буквенно-цифровых слов, сжатие пробелов.
pub fn normalize_wake_phrase(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut prev_space = true;
    for ch in raw.to_lowercase().chars() {
        let mapped = if ch == 'ё' { 'е' } else { ch };
        if mapped.is_alphanumeric() {
            out.push(mapped);
            prev_space = false;
        } else if !prev_space {
            out.push(' ');
            prev_space = true;
        }
    }
    out.trim().to_string()
}

/// Предлагает валидную wake-фразу из `display_name` (если она не слишком общая и проходит проверку).
pub fn suggest_wake_phrase(display_name: &str) -> Option<String> {
    let cleaned = collapse_whitespace(display_name);
    let chars = cleaned.chars().count();
    if !(4..=64).contains(&chars) {
        return None;
    }
    let norm = normalize_wake_phrase(&cleaned);
    let words: Vec<&str> = norm.split_whitespace().collect();
    if words.is_empty() || words.len() > 5 {
        return None;
    }
    if words.len() == 1 && FORBIDDEN_GENERIC_WAKE_WORDS.contains(&words[0]) {
        return None;
    }
    Some(cleaned)
}

fn edit_distance(a: &str, b: &str) -> usize {
    let av: Vec<char> = a.chars().collect();
    let bv: Vec<char> = b.chars().collect();
    if av == bv {
        return 0;
    }
    let mut prev: Vec<usize> = (0..=bv.len()).collect();
    let mut curr = vec![0usize; bv.len() + 1];
    for (i, ca) in av.iter().enumerate() {
        curr[0] = i + 1;
        for (j, cb) in bv.iter().enumerate() {
            let cost = usize::from(ca != cb);
            curr[j + 1] = (curr[j] + 1).min(prev[j + 1] + 1).min(prev[j] + cost);
        }
        std::mem::swap(&mut prev, &mut curr);
    }
    prev[bv.len()]
}

/// Проверяет конфликт между двумя наборами wake-фраз (точное совпадение или неоднозначный fuzzy match <= 1 для длинных слов).
pub fn wake_phrases_conflict(a: &[String], b: &[String]) -> bool {
    for pa in a {
        let na = normalize_wake_phrase(pa);
        if na.is_empty() {
            continue;
        }
        for pb in b {
            let nb = normalize_wake_phrase(pb);
            if nb.is_empty() {
                continue;
            }
            if na == nb {
                return true;
            }
            let wa: Vec<&str> = na.split_whitespace().collect();
            let wb: Vec<&str> = nb.split_whitespace().collect();
            if wa.len() == 1 && wb.len() == 1 {
                let la = wa[0].chars().count();
                let lb = wb[0].chars().count();
                if la >= 6 && lb >= 6 && edit_distance(wa[0], wb[0]) <= 1 {
                    return true;
                }
            }
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn voice_mode_presets_and_validation() {
        let mut quiet = VoiceModeConfig::quiet_secretary();
        assert!(quiet.validate_and_normalize().is_ok());
        assert_eq!(quiet.preset_id, VoicePresetId::QuietSecretary);
        assert_eq!(quiet.activation, VoiceActivationMode::Off);
        assert_eq!(quiet.active_window_ms, 0);

        let mut on_call = VoiceModeConfig::on_call(vec!["Коллега Ассистент".to_string()]);
        assert!(on_call.validate_and_normalize().is_ok());
        assert_eq!(on_call.preset_id, VoicePresetId::OnCall);
        assert_eq!(on_call.active_window_ms, 10_000);
        assert!(on_call.barge_in.enabled);

        // Changing wake phrases preserves preset_id = on_call.
        on_call.wake_phrases = vec!["Джарвис".to_string(), "Коллега Ассистент".to_string()];
        assert!(on_call.validate_and_normalize().is_ok());
        assert_eq!(on_call.preset_id, VoicePresetId::OnCall);

        // Modifying active_window_ms turns preset_id into custom.
        on_call.active_window_ms = 20_000;
        assert!(on_call.validate_and_normalize().is_ok());
        assert_eq!(on_call.preset_id, VoicePresetId::Custom);

        let mut open = VoiceModeConfig::open_dialogue();
        assert!(open.validate_and_normalize().is_ok());
        assert_eq!(open.preset_id, VoicePresetId::OpenDialogue);
        assert_eq!(open.backchannel, BackchannelPolicy::Strong);
        assert_eq!(open.active_window_ms, 0);
    }

    #[test]
    fn voice_mode_validation_rejects_invalid_combinations() {
        // Generic single wake word forbidden.
        let mut generic = VoiceModeConfig::on_call(vec!["Коллега".to_string()]);
        let errs = generic.validate_and_normalize().unwrap_err();
        assert!(errs.iter().any(|e| e.code == "generic_wake_word_forbidden"));

        // Normalized duplicate (ё -> е, casefold).
        let mut dup = VoiceModeConfig::on_call(vec!["Алёна".to_string(), "алена".to_string()]);
        let errs = dup.validate_and_normalize().unwrap_err();
        assert!(errs.iter().any(|e| e.code == "duplicate_wake_phrase"));

        // output_enabled=false requires activation=off.
        let mut bad_out = VoiceModeConfig::on_call(vec!["Гермес".to_string()]);
        bad_out.output_enabled = false;
        let errs = bad_out.validate_and_normalize().unwrap_err();
        assert!(errs.iter().any(|e| e.code == "output_disabled_requires_activation_off"));

        // EOT gap < 200ms rejected.
        let mut bad_eot = VoiceModeConfig::quiet_secretary();
        bad_eot.eot.short_silence_ms = 850;
        bad_eot.eot.long_silence_ms = 950;
        let errs = bad_eot.validate_and_normalize().unwrap_err();
        assert!(errs.iter().any(|e| e.code == "eot_gap_too_small"));

        // Unknown field rejected by deny_unknown_fields.
        let unknown = serde_json::from_str::<VoiceModeConfig>(r#"{
            "schema_version": 1,
            "preset_id": "quiet_secretary",
            "output_enabled": true,
            "activation": "off",
            "surprise": true
        }"#);
        assert!(unknown.is_err());
    }

    #[test]
    fn wake_phrase_conflict_and_suggestion() {
        assert_eq!(suggest_wake_phrase("Коллега"), None);
        assert_eq!(suggest_wake_phrase("Коллега Ассистент"), Some("Коллега Ассистент".to_string()));
        assert_eq!(suggest_wake_phrase("Гермес"), Some("Гермес".to_string()));

        assert!(wake_phrases_conflict(&["Гермес".into()], &["гермес".into()]));
        assert!(wake_phrases_conflict(&["Гермес".into()], &["Гермис".into()]));
        assert!(!wake_phrases_conflict(&["Гермес".into()], &["Коллега Ассистент".into()]));
    }
}
