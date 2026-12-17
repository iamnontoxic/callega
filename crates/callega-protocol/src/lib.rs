//! # callega-protocol
//!
//! Общие serde DTO для **Callega** (MIT, Rust/Tauri v2 + MCP + Python WebRTC Worker).
//! Этот крейт — единственный источник истины для контрактов между:
//!
//! * `callega-daemon` (Rust-супервизор Bot Farm, EventBus, SQLite, REST/WS API);
//! * `callega-mcp` (нативный Universal MCP Server);
//! * Python-воркером `callega-core` (Playwright WebRTC runner) — через строгий
//!   JSONL stdin/stdout IPC ([`WorkerCommand`]/[`WorkerEvent`], tagged enum
//!   `#[serde(tag = "type")]`);
//! * внешними агентами (Hermes и др.) — через MCP с полной атрибуцией
//!   ([`AgentAuditEntry`]) и строгий sandbox ([`SandboxPolicy`]).
//!
//! Ключевые инварианты, зашитые здесь:
//! * **Explicit-by-design**: бот заходит только по URL из allowlist
//!   (`meet.google.com`, `telemost.yandex.ru`, `telemost.360.yandex.ru`) —
//!   см. [`meeting::validate_meeting_url`].
//! * **Строгая изоляция по умолчанию**: [`SandboxPolicy::default`] запрещает
//!   хостовый FS и shell, ограничивает бота конфиг-директорией и 4 тулаами.
//! * **GigaAM-v4 multipart-правило**: для моделей `gigaam*` поле `language`
//!   не передаётся — см. [`services::SttConfig::multipart_language`].
//! * **EventBus-конверт**: [`DaemonEvent`] с `seq` / `timestamp` /
//!   `meeting_id` / типизированным `payload`.

#![forbid(unsafe_code)]

pub mod bot_profile;
pub mod dictation;
pub mod events;
pub mod ipc;
pub mod meeting;
pub mod services;
pub mod summary;
pub mod voice;

pub use bot_profile::{BotMode, BotProfile, ResponseStyle, SandboxPolicy, DEFAULT_SANDBOX_TOOLS};
pub use dictation::{
    build_gigaam_multipart_body, clean_dictation_text, is_valid_wav_header, DictationMode,
    DictationStateKind, DictationTranscribeResponse,
};
pub use events::{
    AgentAuditEntry, AgentAuditEventType, AuditResultStatus, DaemonEvent, DaemonEventPayload,
    ENVELOPE_VERSION,
};
pub use ipc::{
    decode_command_line, decode_event_line, encode_command_line, encode_event_line, IpcError,
    WorkerCommand, WorkerEvent,
};
pub use meeting::{
    extract_host, is_url_allowed, platform_for_url, validate_meeting_url, AgentAttribution,
    ALLOWED_HOSTS, BotFarmStatus, DialogueState, MeetingSession, MeetingStatus, Participant,
    PlatformId, ScreenFrame, SpeakerLevel, Transport, UrlError, Utterance, UtteranceSource,
};
pub use services::{
    LlmConfig, SelectSttModelRequest, ServiceConfig, ServiceHealthStatus, ServiceKind, ServiceState,
    SttConfig, SttMode, SttModel, SttModelCatalog, TtsConfig, TtsMode, DEFAULT_LOCAL_STT_MODEL,
};
pub use summary::{ActionItem, DecisionItem, MeetingSummary, Priority, SummaryChapter, SummaryQuote};
pub use voice::{
    normalize_wake_phrase, suggest_wake_phrase, wake_phrases_conflict, ActiveVoiceSource,
    BackchannelPolicy, BargeInConfig, BargeInSensitivity, CrossTalkPolicy, EffectiveVoice,
    EotConfig, EotMode, FieldValidationError, FloorIntentKind, FloorLease, FloorState,
    HermesBinding, HermesBindingStatus, HermesTarget, RoomBotEntry, RoomPolicy, RoomRole,
    SourceKind, SourcePeerInfo, SourceTrackInfo, SpeechConfig, SpeechPhase, TalkativenessPolicy,
    ThinkingPolicy, TrackEvidence, VoiceActivationMode, VoiceDefaultsV1, VoiceModeConfig,
    VoicePresetDescriptor, VoicePresetId, VoiceReason, VoiceStage, FORBIDDEN_GENERIC_WAKE_WORDS,
    IPC_VOICE_VERSION, REQUIRED_VOICE_CAPABILITIES, VOICE_SCHEMA_VERSION,
};
