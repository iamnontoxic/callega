//! Домен встречи Callega: идентификация платформы, строгий URL-allowlist
//! (Explicit-by-design: без сканирования календарей и автодозвона),
//! сессии Bot Farm, участники, реплики, кадры шаринга, состояние диалога
//! и аудио-уровни активных спикеров.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::voice::{EffectiveVoice, SourceKind, VoiceReason};

/// Хосты allowlist: бот заходит только по явно переданному URL.
pub const ALLOWED_HOSTS: &[&str] = &[
    "meet.google.com",
    "telemost.yandex.ru",
    "telemost.360.yandex.ru",
];

/// Ошибки валидации URL встречи.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum UrlError {
    /// URL не содержит распознаваемого хоста.
    #[error("URL has no parseable host: {0:?}")]
    NoHost(String),
    /// Хост не входит в allowlist (только meet.google.com,
    /// telemost.yandex.ru, telemost.360.yandex.ru).
    #[error("host {host:?} is not in the Callega allowlist [meet.google.com, telemost.yandex.ru, telemost.360.yandex.ru]")]
    NotAllowed { host: String },
}

fn default_presenter() -> String {
    "Screen Share".to_string()
}

/// Поддерживаемые платформы встреч. `ZoomWeb`/`TeamsWeb`/`Jitsi` — задел Phase 2+.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PlatformId {
    GoogleMeet,
    YandexTelemost,
    ZoomWeb,
    TeamsWeb,
    Jitsi,
}

impl PlatformId {
    /// Хосты allowlist, обслуживаемые платформой.
    pub const fn allowlist_hosts(self) -> &'static [&'static str] {
        match self {
            PlatformId::GoogleMeet => &["meet.google.com"],
            PlatformId::YandexTelemost => &["telemost.yandex.ru", "telemost.360.yandex.ru"],
            PlatformId::ZoomWeb | PlatformId::TeamsWeb | PlatformId::Jitsi => &[],
        }
    }

    /// Короткий префикс идентификатора встречи (`gm_`, `yt_`, ...).
    pub const fn id_prefix(self) -> &'static str {
        match self {
            PlatformId::GoogleMeet => "gm",
            PlatformId::YandexTelemost => "yt",
            PlatformId::ZoomWeb => "zw",
            PlatformId::TeamsWeb => "tm",
            PlatformId::Jitsi => "jt",
        }
    }

    /// Человекочитаемое имя платформы.
    pub const fn display_name(self) -> &'static str {
        match self {
            PlatformId::GoogleMeet => "Google Meet",
            PlatformId::YandexTelemost => "Yandex Telemost",
            PlatformId::ZoomWeb => "Zoom (Web)",
            PlatformId::TeamsWeb => "Microsoft Teams (Web)",
            PlatformId::Jitsi => "Jitsi",
        }
    }
}

/// Выделяет нормализованный (lowercase, без схемы/userinfo/порта/пути) хост из URL.
/// Схема опциональна: `meet.google.com/abc` эквивалентен `https://meet.google.com/abc`.
pub fn extract_host(url: &str) -> Option<String> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return None;
    }
    let after_scheme = match trimmed.split_once("://") {
        Some((_, rest)) => rest,
        None => trimmed,
    };
    let authority = after_scheme
        .split(['/', '?', '#'])
        .next()
        .unwrap_or_default();
    let host = authority
        .rsplit('@')
        .next()
        .unwrap_or_default()
        .split(':')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    if host.is_empty() {
        None
    } else {
        Some(host)
    }
}

/// Определяет платформу по URL — строго по allowlist хостов.
/// Возвращает `None` для любых посторонних/похожих доменов
/// (например, `meet.google.com.evil.com`).
pub fn platform_for_url(url: &str) -> Option<PlatformId> {
    match extract_host(url)?.as_str() {
        "meet.google.com" => Some(PlatformId::GoogleMeet),
        "telemost.yandex.ru" | "telemost.360.yandex.ru" => Some(PlatformId::YandexTelemost),
        _ => None,
    }
}

/// Быстрая проверка URL против allowlist.
pub fn is_url_allowed(url: &str) -> bool {
    platform_for_url(url).is_some()
}

/// Строгая валидация URL встречи: возвращает платформу или ошибку с причиной.
pub fn validate_meeting_url(url: &str) -> Result<PlatformId, UrlError> {
    let host = extract_host(url).ok_or_else(|| UrlError::NoHost(url.to_string()))?;
    platform_for_url(url).ok_or(UrlError::NotAllowed { host })
}

/// Жизненный цикл встречи Bot Farm.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MeetingStatus {
    /// Подключение / pre-join.
    Joining,
    /// Ожидание допуска в лобби.
    Lobby,
    /// Активный звонок.
    InCall,
    /// Выполняется graceful flush & leave.
    Leaving,
    /// Встреча завершена (артефакты финализированы).
    Ended,
    /// Фатальная ошибка воркера.
    Error,
}

impl MeetingStatus {
    /// Встреча ещё жива (не `ended` и не `error`).
    pub const fn is_active(self) -> bool {
        matches!(
            self,
            MeetingStatus::Joining | MeetingStatus::Lobby | MeetingStatus::InCall | MeetingStatus::Leaving
        )
    }
}

/// Участник встречи.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Participant {
    /// Отображаемое имя спикера (атрибуция WebRTC CSRC / DOM).
    pub display_name: String,
    /// Платформенный peer-id (если доступен).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub platform_peer_id: Option<String>,
    /// Это сам бот Callega.
    #[serde(default)]
    pub is_bot: bool,
    /// Накопленные секунды аудио спикера.
    #[serde(default)]
    pub audio_seconds: f64,
    /// Число реплик спикера.
    #[serde(default)]
    pub utterance_count: u64,
    pub first_seen_at: DateTime<Utc>,
    pub last_seen_at: DateTime<Utc>,
}

/// Источник реплики.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UtteranceSource {
    /// Per-speaker WebRTC STT.
    WebrtcStt,
    /// DOM-субтитры (fallback).
    DomCaption,
    /// Реплика, произнесённая через `meeting_say` по команде агента.
    BotSay,
    /// Реплика автономного диалога бота.
    BotDialogue,
}

/// Реплика спикера (или бота) с атрибуцией.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Utterance {
    /// Сквозной id реплики.
    pub id: u64,
    /// Порядковый номер внутри встречи.
    pub seq: u64,
    /// Идентификатор встречи.
    pub meeting_id: String,
    pub speaker: String,
    pub text: String,
    pub start_ms: u64,
    pub end_ms: u64,
    /// Реплика произнесена ботом.
    #[serde(default)]
    pub is_bot: bool,
    /// Происхождение реплики.
    #[serde(default = "default_source")]
    pub source: UtteranceSource,
    /// STT-бэкенд (например, `gigaam-v4`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stt_backend: Option<String>,
    /// Уверенность STT (0..1), если известна.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confidence: Option<f64>,
    /// Кто инициировал реплику бота (agent session).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_session_id: Option<String>,
    /// Класс источника (human / peer_bot / self_bot / unknown / mixed).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_kind: Option<SourceKind>,
    /// Платформенный peer-id источника (например, Goloom participantId).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub platform_peer_id: Option<String>,
    /// Причина фильтрации автоответа (backchannel / echo / peer_bot / unknown_source / ...).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dialogue_filter_reason: Option<VoiceReason>,
    /// Была ли реплика бота прервана (barge-in / stop).
    #[serde(default)]
    pub interrupted: bool,
    /// Фактическая длительность воспроизведённого аудио (мс).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub played_ms: Option<u64>,
    pub created_at: DateTime<Utc>,
}

fn default_source() -> UtteranceSource {
    UtteranceSource::WebrtcStt
}

/// Кадр шаринга экрана (Tier-1 контекст; Tier-2 — сам WebP-файл по `file_path`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ScreenFrame {
    /// Идентификатор кадра (`f_0001`).
    pub frame_id: String,
    /// 64-bit перцептивный dHash (16 hex-символов).
    pub dhash: String,
    /// Имя докладчика.
    #[serde(default = "default_presenter")]
    pub presenter: String,
    /// Путь к WebP-файлу кадра.
    pub file_path: String,
    pub width: u32,
    pub height: u32,
    pub size_bytes: u64,
    /// Tier-1 текстовый дайджест (~40–80 токенов).
    #[serde(default)]
    pub digest_text: String,
    /// Возврат к уже показанному слайду (не новый уникальный кадр).
    #[serde(default)]
    pub is_revisit: bool,
    /// К какому кадру вернулись.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revisit_of_frame: Option<String>,
    pub captured_at: DateTime<Utc>,
}

/// Транспорт подключения агента к Callega.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Transport {
    McpStdio,
    McpHttp,
    RestUi,
    HermesPlugin,
}

/// Атрибуция вызывающего агента (MCP clientInfo / Bearer token / env-метаданные).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AgentAttribution {
    /// Идентификатор agent-сессии (`ags_<uuid4>`).
    pub agent_session_id: String,
    /// Имя клиента (`hermes-agent`, `claude-desktop`, `cursor`, `desktop-ui`, ...).
    pub client_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_version: Option<String>,
    pub transport: Transport,
    /// Внешняя сессия (`HERMES_SESSION_ID` / `X-Callega-Session-Id`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub external_session: Option<String>,
    /// Bearer-токен, по которому идентифицирован агент (id, не plaintext).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token_id: Option<String>,
}

/// Состояние Phase-2 голосового диалога бота.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DialogueState {
    Idle,
    Listening,
    Thinking,
    Speaking,
    /// Мгновенное перебивание бота собеседником.
    BargeIn,
    /// Ожидание wake-команды.
    Standby,
}

/// RMS-уровень активного спикера (троттлинг 10–15 Гц, не пишется в SQLite).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SpeakerLevel {
    pub speaker: String,
    /// Нормализованный RMS (0..1).
    pub rms: f64,
    pub speaking: bool,
}

/// Персистентная запись встречи (SQLite / REST / MCP).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MeetingSession {
    /// Идентификатор встречи (`gm_<uuid>` / `yt_<uuid>`).
    pub id: String,
    /// Исходный URL из allowlist.
    pub url: String,
    pub platform: PlatformId,
    /// Профиль бота Bot Farm, запустивший встречу.
    pub bot_profile_id: String,
    pub status: MeetingStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default)]
    pub participants: Vec<Participant>,
    #[serde(default)]
    pub utterance_count: u64,
    #[serde(default)]
    pub screen_count: u64,
    pub started_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<DateTime<Utc>>,
    /// PID Python WebRTC-воркера (фингерпринт супервизора).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worker_pid: Option<u32>,
    /// Кто создал встречу (агент/пользователь).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_attribution: Option<AgentAttribution>,
    /// Директория артефактов встречи.
    pub artifacts_dir: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub leave_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stt_backend: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tts_backend: Option<String>,
    /// Владеющая привязка Hermes Agent (если сессия создана/передана под binding).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_binding_id: Option<String>,
    /// Эффективный голосовой снимок текущей сессии.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub voice: Option<EffectiveVoice>,
}

impl MeetingSession {
    /// Генерирует идентификатор встречи с платформенным префиксом.
    pub fn generate_id(platform: PlatformId) -> String {
        format!("{}_{}", platform.id_prefix(), Uuid::new_v4().simple())
    }

    /// Новая встреча в статусе `joining`.
    pub fn new(
        url: impl Into<String>,
        platform: PlatformId,
        bot_profile_id: impl Into<String>,
        artifacts_dir: impl Into<String>,
    ) -> Self {
        Self {
            id: Self::generate_id(platform),
            url: url.into(),
            platform,
            bot_profile_id: bot_profile_id.into(),
            status: MeetingStatus::Joining,
            title: None,
            participants: Vec::new(),
            utterance_count: 0,
            screen_count: 0,
            started_at: Utc::now(),
            ended_at: None,
            worker_pid: None,
            agent_attribution: None,
            artifacts_dir: artifacts_dir.into(),
            leave_reason: None,
            stt_backend: None,
            tts_backend: None,
            owner_binding_id: None,
            voice: None,
        }
    }

    /// Встреча ещё жива.
    pub fn is_active(&self) -> bool {
        self.status.is_active()
    }
}

/// Живой статус бота в Bot Farm (supervisor → EventBus → UI/WS/MCP).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BotFarmStatus {
    /// Идентификатор встречи (= `MeetingSession::id`).
    pub id: String,
    pub url: String,
    pub platform: PlatformId,
    pub bot_profile_id: String,
    pub status: MeetingStatus,
    #[serde(default)]
    pub participants: Vec<Participant>,
    #[serde(default)]
    pub utterance_count: u64,
    #[serde(default)]
    pub screen_count: u64,
    pub started_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worker_pid: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_attribution: Option<AgentAttribution>,
}

impl BotFarmStatus {
    /// Живой статус из персистентной сессии.
    pub fn from_session(session: &MeetingSession) -> Self {
        Self {
            id: session.id.clone(),
            url: session.url.clone(),
            platform: session.platform,
            bot_profile_id: session.bot_profile_id.clone(),
            status: session.status,
            participants: session.participants.clone(),
            utterance_count: session.utterance_count,
            screen_count: session.screen_count,
            started_at: session.started_at,
            ended_at: session.ended_at,
            worker_pid: session.worker_pid,
            agent_attribution: session.agent_attribution.clone(),
        }
    }

    /// Бот ещё в звонке.
    pub fn is_active(&self) -> bool {
        self.status.is_active()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::de::DeserializeOwned;

    fn fixed_ts() -> DateTime<Utc> {
        "2026-12-11T17:25:14.312Z".parse().expect("valid timestamp")
    }

    fn round_trip<T: Serialize + DeserializeOwned>(value: &T) -> T {
        let json = serde_json::to_string(value).expect("serialize");
        serde_json::from_str(&json).expect("deserialize")
    }

    #[test]
    fn url_allowlist_accepts_supported_hosts() {
        for (url, expected) in [
            ("https://meet.google.com/abc-defg-hij", Some(PlatformId::GoogleMeet)),
            ("meet.google.com/abc-defg-hij", Some(PlatformId::GoogleMeet)),
            ("https://meet.google.com:443/abc-defg-hij", Some(PlatformId::GoogleMeet)),
            ("https://telemost.yandex.ru/j/123456", Some(PlatformId::YandexTelemost)),
            ("https://telemost.360.yandex.ru/j/123456", Some(PlatformId::YandexTelemost)),
            ("https://TELEMOST.YANDEX.RU/j/123", Some(PlatformId::YandexTelemost)),
        ] {
            assert_eq!(platform_for_url(url), expected, "url: {url}");
            assert_eq!(is_url_allowed(url), expected.is_some(), "url: {url}");
            assert_eq!(validate_meeting_url(url).ok(), expected, "url: {url}");
        }
    }

    #[test]
    fn url_allowlist_rejects_unknown_and_lookalike_hosts() {
        for url in [
            "https://evil.com/meet.google.com",
            "https://meet.google.com.evil.com/abc",
            "https://sub.meet.google.com/abc",
            "https://zoom.us/j/123456",
            "https://meet.google.com.evil.com",
            "https://user@evil.com/",
            "https://user:pass@evil.com/meet",
            "http://localhost:8765",
            "",
            "   ",
        ] {
            assert!(
                !is_url_allowed(url),
                "url must be rejected by allowlist: {url}"
            );
            assert!(validate_meeting_url(url).is_err(), "url: {url}");
        }
        // Точная причина ошибки.
        match validate_meeting_url("https://zoom.us/j/123") {
            Err(UrlError::NotAllowed { host }) => assert_eq!(host, "zoom.us"),
            other => panic!("expected UrlError::NotAllowed, got {other:?}"),
        }
    }

    #[test]
    fn platform_id_serialization_is_snake_case() {
        for (platform, tag) in [
            (PlatformId::GoogleMeet, "google_meet"),
            (PlatformId::YandexTelemost, "yandex_telemost"),
            (PlatformId::ZoomWeb, "zoom_web"),
            (PlatformId::TeamsWeb, "teams_web"),
            (PlatformId::Jitsi, "jitsi"),
        ] {
            let json = serde_json::to_value(platform).expect("serialize");
            assert_eq!(json, serde_json::json!(tag));
            let back: PlatformId = serde_json::from_value(json).expect("deserialize");
            assert_eq!(back, platform);
        }
        // Платформенные хосты allowlist согласованы с общим списком.
        for host in PlatformId::GoogleMeet.allowlist_hosts()
            .iter()
            .chain(PlatformId::YandexTelemost.allowlist_hosts().iter())
        {
            assert!(ALLOWED_HOSTS.contains(host));
        }
    }

    #[test]
    fn meeting_status_round_trip_and_is_active() {
        for (status, tag, active) in [
            (MeetingStatus::Joining, "joining", true),
            (MeetingStatus::Lobby, "lobby", true),
            (MeetingStatus::InCall, "in_call", true),
            (MeetingStatus::Leaving, "leaving", true),
            (MeetingStatus::Ended, "ended", false),
            (MeetingStatus::Error, "error", false),
        ] {
            let json = serde_json::to_value(status).expect("serialize");
            assert_eq!(json, serde_json::json!(tag));
            let back: MeetingStatus = serde_json::from_value(json).expect("deserialize");
            assert_eq!(back, status);
            assert_eq!(status.is_active(), active);
        }
    }

    #[test]
    fn utterance_round_trip() {
        let utterance = Utterance {
            id: 1042,
            seq: 42,
            meeting_id: "gm_abc-defg-hij_20261211_1720".to_string(),
            speaker: "Никита".to_string(),
            text: "Давайте посмотрим на архитектуру шлюза.".to_string(),
            start_ms: 312400,
            end_ms: 315100,
            is_bot: false,
            source: UtteranceSource::WebrtcStt,
            stt_backend: Some("gigaam-v4".to_string()),
            confidence: Some(0.93),
            agent_session_id: None,
            source_kind: Some(SourceKind::Human),
            platform_peer_id: Some("peer-1".to_string()),
            dialogue_filter_reason: None,
            interrupted: false,
            played_ms: None,
            created_at: fixed_ts(),
        };
        let back = round_trip(&utterance);
        assert_eq!(back, utterance);
        // Сериализация использует snake_case имена полей.
        let json = serde_json::to_string(&utterance).expect("serialize");
        assert!(json.contains("\"is_bot\""));
        assert!(json.contains("\"stt_backend\""));
        assert!(json.contains("\"meeting_id\""));
    }

    #[test]
    fn utterance_minimal_json_uses_webrtc_stt_default() {
        let utterance: Utterance = serde_json::from_value(serde_json::json!({
            "id": 1,
            "seq": 1,
            "meeting_id": "gm_x",
            "speaker": "Анон",
            "text": "привет",
            "start_ms": 0,
            "end_ms": 500,
            "created_at": "2026-12-11T17:25:14Z"
        }))
        .expect("deserialize");
        assert_eq!(utterance.source, UtteranceSource::WebrtcStt);
        assert!(!utterance.is_bot);
        assert!(utterance.stt_backend.is_none());
    }

    #[test]
    fn screen_frame_round_trip() {
        let frame = ScreenFrame {
            frame_id: "f_0001".to_string(),
            dhash: "9f8a7b6c5d4e3f21".to_string(),
            presenter: "Мария".to_string(),
            file_path: "C:/artifacts/screens/f_0001.webp".to_string(),
            width: 1920,
            height: 1080,
            size_bytes: 148_320,
            digest_text: "Слайд: архитектура шлюза".to_string(),
            is_revisit: false,
            revisit_of_frame: None,
            captured_at: fixed_ts(),
        };
        assert_eq!(round_trip(&frame), frame);
        // Revisit-кадр со ссылкой на оригинал.
        let revisit = ScreenFrame {
            frame_id: "f_0007".to_string(),
            is_revisit: true,
            revisit_of_frame: Some("f_0001".to_string()),
            presenter: "Screen Share".to_string(),
            ..frame.clone()
        };
        let back = round_trip(&revisit);
        assert_eq!(back, revisit);
        assert_eq!(back.revisit_of_frame.as_deref(), Some("f_0001"));
    }

    #[test]
    fn participant_and_agent_attribution_round_trip() {
        let participant = Participant {
            display_name: "Никита".to_string(),
            platform_peer_id: Some("peer-17".to_string()),
            is_bot: false,
            audio_seconds: 182.5,
            utterance_count: 24,
            first_seen_at: fixed_ts(),
            last_seen_at: fixed_ts(),
        };
        assert_eq!(round_trip(&participant), participant);

        let attribution = AgentAttribution {
            agent_session_id: "ags_01234567-89ab-cdef-0123-456789abcdef".to_string(),
            client_name: "hermes-agent".to_string(),
            client_version: Some("0.25.0".to_string()),
            transport: Transport::McpStdio,
            external_session: Some("sess-42".to_string()),
            token_id: None,
        };
        assert_eq!(round_trip(&attribution), attribution);
        let json = serde_json::to_value(&Transport::HermesPlugin).expect("serialize");
        assert_eq!(json, serde_json::json!("hermes_plugin"));
    }

    #[test]
    fn meeting_session_round_trip_and_defaults() {
        let session = MeetingSession {
            id: "gm_abc-defg-hij_20261211_1720".to_string(),
            url: "https://meet.google.com/abc-defg-hij".to_string(),
            platform: PlatformId::GoogleMeet,
            bot_profile_id: "bot_1".to_string(),
            status: MeetingStatus::InCall,
            title: Some("Синк архитектуры".to_string()),
            participants: vec![Participant {
                display_name: "Никита".to_string(),
                platform_peer_id: None,
                is_bot: false,
                audio_seconds: 10.0,
                utterance_count: 2,
                first_seen_at: fixed_ts(),
                last_seen_at: fixed_ts(),
            }],
            utterance_count: 42,
            screen_count: 7,
            started_at: fixed_ts(),
            ended_at: None,
            worker_pid: Some(12_345),
            agent_attribution: None,
            artifacts_dir: "C:/Users/pc/AppData/Local/Callega/meetings/gm_x".to_string(),
            leave_reason: None,
            stt_backend: Some("gigaam-v4".to_string()),
            tts_backend: Some("teratts-v2".to_string()),
            owner_binding_id: None,
            voice: None,
        };
        assert_eq!(round_trip(&session), session);
        assert!(session.is_active());

        // Минимальный JSON заполняет счётчики/списки дефолтами.
        let minimal: MeetingSession = serde_json::from_value(serde_json::json!({
            "id": "yt_1",
            "url": "https://telemost.yandex.ru/j/1",
            "platform": "yandex_telemost",
            "bot_profile_id": "bot_default",
            "status": "joining",
            "started_at": "2026-12-11T17:20:00Z",
            "artifacts_dir": "/tmp/x"
        }))
        .expect("deserialize");
        assert!(minimal.participants.is_empty());
        assert_eq!(minimal.utterance_count, 0);
        assert_eq!(minimal.screen_count, 0);
        assert!(minimal.is_active());
    }

    #[test]
    fn bot_farm_status_round_trip_and_from_session() {
        let status = BotFarmStatus {
            id: "yt_1".to_string(),
            url: "https://telemost.yandex.ru/j/123".to_string(),
            platform: PlatformId::YandexTelemost,
            bot_profile_id: "bot_2".to_string(),
            status: MeetingStatus::InCall,
            participants: Vec::new(),
            utterance_count: 12,
            screen_count: 3,
            started_at: fixed_ts(),
            ended_at: None,
            worker_pid: Some(4242),
            agent_attribution: None,
        };
        assert_eq!(round_trip(&status), status);
        assert!(status.is_active());

        let session = MeetingSession::new(
            "https://meet.google.com/abc-defg-hij",
            PlatformId::GoogleMeet,
            "bot_default",
            "/tmp/artifacts",
        );
        let live = BotFarmStatus::from_session(&session);
        assert_eq!(live.id, session.id);
        assert_eq!(live.platform, PlatformId::GoogleMeet);
        assert_eq!(live.status, MeetingStatus::Joining);
        assert!(session.id.starts_with("gm_"));
    }
}
