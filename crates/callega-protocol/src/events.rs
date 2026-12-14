//! EventBus-конверт Callega (`DaemonEvent`) и Agent Audit Trail
//! (`AgentAuditEntry`): типизированные события демона для WS `/ws/v1/events`,
//! ring-buffer replay и SQLite-аудита действий агентов.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::meeting::{
    DialogueState, MeetingStatus, Participant, ScreenFrame, SpeakerLevel, Utterance,
};
use crate::services::ServiceHealthStatus;
use crate::voice::{FloorState, HermesBindingStatus, VoiceReason, VoiceStage};

/// Версия конверта событий (поле `v`).
pub const ENVELOPE_VERSION: u8 = 1;

fn default_envelope_version() -> u8 {
    ENVELOPE_VERSION
}

fn default_empty_args_json() -> String {
    "{}".to_string()
}

/// Конверт события EventBus: `seq` (монотонный per-daemon), `timestamp`,
/// `meeting_id` (None для глобальных событий) и типизированный `payload`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DaemonEvent {
    /// Версия конверта ([`ENVELOPE_VERSION`]).
    #[serde(default = "default_envelope_version")]
    pub v: u8,
    /// Монотонный порядковый номер события (для replay/догрузки при реконнекте).
    pub seq: u64,
    /// UTC-время события.
    pub timestamp: DateTime<Utc>,
    /// Встреча, к которой относится событие (None — глобальное).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub meeting_id: Option<String>,
    /// Типизированное тело события.
    pub payload: DaemonEventPayload,
}

impl DaemonEvent {
    /// Новый конверт с текущим временем и версией по умолчанию.
    pub fn new(seq: u64, meeting_id: Option<String>, payload: DaemonEventPayload) -> Self {
        Self {
            v: ENVELOPE_VERSION,
            seq,
            timestamp: Utc::now(),
            meeting_id,
            payload,
        }
    }
}

/// Типизированные события демона (WS `/ws/v1/events`, ring-buffer, SQLite).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum DaemonEventPayload {
    /// Смена состояния встречи (`joining` → `lobby` → `in_call` → ...).
    MeetingStatus {
        status: MeetingStatus,
        in_call: bool,
        lobby_waiting: bool,
        #[serde(default)]
        participants: Vec<Participant>,
    },
    /// Новая распознанная реплика спикера или бота.
    TranscriptUtterance { utterance: Utterance },
    /// RMS-уровни активных спикеров (10–15 Гц, не пишутся в SQLite).
    AudioLevels {
        #[serde(default)]
        levels: Vec<SpeakerLevel>,
    },
    /// Новый уникальный слайд шаринга или revisit существующего.
    ScreenFrame { frame: ScreenFrame },
    /// Состояние голосового диалога + метрики латентности.
    DialogueState {
        state: DialogueState,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        speech_end_to_first_audio_ms: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        barge_in_stop_latency_ms: Option<u64>,
    },
    /// Живое событие аудита: какой агент вызвал какой тул/ресурс.
    AgentEvent { entry: AgentAuditEntry },
    /// Обновление статуса STT/TTS/Docker/Auth сервиса.
    ServiceHealth { service: ServiceHealthStatus },
    /// Расширенное состояние голосового конвейера v1.
    VoiceState {
        voice_revision: u64,
        stage: VoiceStage,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<VoiceReason>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        speech_end_to_first_audio_ms: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        barge_in_stop_latency_ms: Option<u64>,
    },
    /// Смена состояния права речи (floor) в комнате.
    FloorChanged {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        owner_meeting_id: Option<String>,
        state: FloorState,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    /// Статус 1-click привязки профиля Callega к Hermes Agent (owner-only).
    HermesBindingStatus {
        binding_id: String,
        bot_profile_id: String,
        status: HermesBindingStatus,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        last_seen_at: Option<DateTime<Utc>>,
    },
}

/// Тип события аудита агента.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentAuditEventType {
    /// Вызов MCP-тула.
    ToolCall,
    /// Чтение MCP-ресурса (`meeting://{id}/...`).
    ResourceRead,
    /// Вызов MCP-промпта.
    PromptGet,
    /// Отправка речи ботом по команде агента.
    BotSpeak,
    /// Изменение режима диалога.
    DialogueToggle,
    /// Создание артефакта (summary, transcript.md, ...).
    ArtifactCreated,
    /// Запуск auth-потока.
    AuthFlow,
    /// Создание/подтверждение 1-click привязки к Hermes Agent.
    HermesBind,
    /// Отзыв/удаление привязки к Hermes Agent.
    HermesRevoke,
    /// Изменение голосовой конфигурации профиля или сессии.
    VoiceConfigChange,
}

/// Статус результата действия агента.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AuditResultStatus {
    Ok,
    Error,
    /// Отказано (права/скоупы токена).
    Denied,
}

/// Запись Agent Audit Trail: кто, что, когда и с каким результатом вызвал.
/// Никогда не содержит секретов (Bearer-токены, cookie, base64-картинки).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AgentAuditEntry {
    /// Идентификатор записи.
    pub id: u64,
    /// Agent-сессия (`ags_<uuid4>`).
    pub agent_session_id: String,
    /// Встреча (None — действие вне встречи, например список встреч).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub meeting_id: Option<String>,
    pub event_type: AgentAuditEventType,
    /// Имя действия (`callega_join`, `meeting://.../transcript`, ...).
    pub action_name: String,
    /// Санитизированные аргументы (JSON, ≤ 2 КБ, без секретов).
    #[serde(default = "default_empty_args_json")]
    pub args_summary_json: String,
    pub result_status: AuditResultStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<u64>,
    pub created_at: DateTime<Utc>,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixed_ts() -> DateTime<Utc> {
        "2026-12-11T17:25:14.312Z".parse().expect("valid timestamp")
    }

    fn round_trip<T: Serialize + serde::de::DeserializeOwned>(value: &T) -> T {
        let json = serde_json::to_string(value).expect("serialize");
        serde_json::from_str(&json).expect("deserialize")
    }

    fn sample_utterance() -> Utterance {
        Utterance {
            id: 1042,
            seq: 42,
            meeting_id: "gm_abc-defg-hij_20261211_1720".to_string(),
            speaker: "Никита".to_string(),
            text: "Давайте посмотрим на архитектуру шлюза.".to_string(),
            start_ms: 312_400,
            end_ms: 315_100,
            is_bot: false,
            source: crate::meeting::UtteranceSource::WebrtcStt,
            stt_backend: Some("gigaam-v4".to_string()),
            confidence: Some(0.93),
            agent_session_id: None,
            source_kind: None,
            platform_peer_id: None,
            dialogue_filter_reason: None,
            interrupted: false,
            played_ms: None,
            created_at: fixed_ts(),
        }
    }

    fn sample_frame() -> ScreenFrame {
        ScreenFrame {
            frame_id: "f_0001".to_string(),
            dhash: "9f8a7b6c5d4e3f21".to_string(),
            presenter: "Мария".to_string(),
            file_path: "screens/f_0001.webp".to_string(),
            width: 1920,
            height: 1080,
            size_bytes: 148_320,
            digest_text: "Слайд: архитектура шлюза".to_string(),
            is_revisit: true,
            revisit_of_frame: Some("f_0001".to_string()),
            captured_at: fixed_ts(),
        }
    }

    fn sample_audit_entry() -> AgentAuditEntry {
        AgentAuditEntry {
            id: 7,
            agent_session_id: "ags_01234567-89ab-cdef-0123-456789abcdef".to_string(),
            meeting_id: Some("gm_abc-defg-hij_20261211_1720".to_string()),
            event_type: AgentAuditEventType::ToolCall,
            action_name: "callega_say".to_string(),
            args_summary_json: r#"{"text_len":24}"#.to_string(),
            result_status: AuditResultStatus::Ok,
            error_message: None,
            latency_ms: Some(1820),
            created_at: fixed_ts(),
        }
    }

    fn sample_health() -> ServiceHealthStatus {
        ServiceHealthStatus {
            service_id: "stt-gigaam".to_string(),
            kind: crate::services::ServiceKind::Stt,
            state: crate::services::ServiceState::Ready,
            endpoint: Some("http://127.0.0.1:8765".to_string()),
            detail: None,
            checked_at: fixed_ts(),
        }
    }

    #[test]
    fn daemon_event_envelope_round_trip_all_payloads() {
        let payloads = vec![
            DaemonEventPayload::MeetingStatus {
                status: MeetingStatus::InCall,
                in_call: true,
                lobby_waiting: false,
                participants: vec![Participant {
                    display_name: "Никита".to_string(),
                    platform_peer_id: None,
                    is_bot: false,
                    audio_seconds: 12.5,
                    utterance_count: 3,
                    first_seen_at: fixed_ts(),
                    last_seen_at: fixed_ts(),
                }],
            },
            DaemonEventPayload::TranscriptUtterance {
                utterance: sample_utterance(),
            },
            DaemonEventPayload::AudioLevels {
                levels: vec![SpeakerLevel {
                    speaker: "Никита".to_string(),
                    rms: 0.42,
                    speaking: true,
                }],
            },
            DaemonEventPayload::ScreenFrame { frame: sample_frame() },
            DaemonEventPayload::DialogueState {
                state: DialogueState::BargeIn,
                speech_end_to_first_audio_ms: Some(310),
                barge_in_stop_latency_ms: Some(1),
            },
            DaemonEventPayload::AgentEvent {
                entry: sample_audit_entry(),
            },
            DaemonEventPayload::ServiceHealth {
                service: sample_health(),
            },
        ];
        for (index, payload) in payloads.into_iter().enumerate() {
            let event = DaemonEvent {
                v: ENVELOPE_VERSION,
                seq: 42 + index as u64,
                timestamp: fixed_ts(),
                meeting_id: Some("gm_abc-defg-hij_20261211_1720".to_string()),
                payload,
            };
            assert_eq!(round_trip(&event), event, "payload #{index}");
        }
    }

    #[test]
    fn daemon_event_tag_names_are_snake_case() {
        for (payload, tag) in [
            (
                DaemonEventPayload::AudioLevels { levels: vec![] },
                "audio_levels",
            ),
            (
                DaemonEventPayload::DialogueState {
                    state: DialogueState::Standby,
                    speech_end_to_first_audio_ms: None,
                    barge_in_stop_latency_ms: None,
                },
                "dialogue_state",
            ),
        ] {
            let json = serde_json::to_value(&payload).expect("serialize");
            assert_eq!(json["type"], serde_json::json!(tag));
        }
        let event = DaemonEvent::new(1, None, DaemonEventPayload::AudioLevels { levels: vec![] });
        let json = serde_json::to_value(&event).expect("serialize");
        assert_eq!(json["v"], serde_json::json!(1));
        assert_eq!(json["seq"], serde_json::json!(1));
        assert!(json.get("meeting_id").is_none());
        assert!(json["timestamp"].is_string());
        assert_eq!(json["payload"]["type"], serde_json::json!("audio_levels"));
    }

    #[test]
    fn daemon_event_missing_version_defaults_to_current() {
        let event: DaemonEvent = serde_json::from_value(serde_json::json!({
            "seq": 42,
            "timestamp": "2026-12-11T17:25:14.312Z",
            "meeting_id": "gm_x",
            "payload": {
                "type": "transcript_utterance",
                "utterance": {
                    "id": 1,
                    "seq": 1,
                    "meeting_id": "gm_x",
                    "speaker": "Никита",
                    "text": "привет",
                    "start_ms": 0,
                    "end_ms": 500,
                    "created_at": "2026-12-11T17:25:14Z"
                }
            }
        }))
        .expect("deserialize");
        assert_eq!(event.v, ENVELOPE_VERSION);
        assert_eq!(event.seq, 42);
        assert_eq!(event.meeting_id.as_deref(), Some("gm_x"));
        assert!(matches!(
            event.payload,
            DaemonEventPayload::TranscriptUtterance { .. }
        ));
    }

    #[test]
    fn agent_audit_entry_round_trip_and_defaults() {
        let entry = sample_audit_entry();
        assert_eq!(round_trip(&entry), entry);

        // Минимальный JSON: args по умолчанию "{}".
        let minimal: AgentAuditEntry = serde_json::from_value(serde_json::json!({
            "id": 1,
            "agent_session_id": "ags_x",
            "event_type": "resource_read",
            "action_name": "meeting://gm_x/transcript",
            "result_status": "ok",
            "created_at": "2026-12-11T17:25:14Z"
        }))
        .expect("deserialize");
        assert_eq!(minimal.args_summary_json, "{}");
        assert!(minimal.meeting_id.is_none());
        assert_eq!(minimal.event_type, AgentAuditEventType::ResourceRead);
        assert_eq!(minimal.result_status, AuditResultStatus::Ok);

        // Denied-статус с сообщением об ошибке.
        let denied = AgentAuditEntry {
            id: 2,
            agent_session_id: "ags_x".to_string(),
            meeting_id: None,
            event_type: AgentAuditEventType::ToolCall,
            action_name: "callega_say".to_string(),
            args_summary_json: "{}".to_string(),
            result_status: AuditResultStatus::Denied,
            error_message: Some("token scope lacks speak".to_string()),
            latency_ms: None,
            created_at: fixed_ts(),
        };
        assert_eq!(round_trip(&denied), denied);
        let json = serde_json::to_value(&denied).expect("serialize");
        assert_eq!(json["result_status"], serde_json::json!("denied"));
        assert_eq!(json["event_type"], serde_json::json!("tool_call"));
    }
}
