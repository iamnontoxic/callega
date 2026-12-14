//! Конфигурация сервисов Callega: STT/TTS в режимах «локальный 1-клик»
//! (встроенный движок или локальный HTTP) или «ручной endpoint», LLM-конфиг
//! для Callega Built-In и статусы здоровья сервисов (EventBus `service.health`).
//!
//! Зашито инвариантное **GigaAM-v4 multipart-правило**: при `model` вида
//! `gigaam*` поле `language` в multipart-запросе STT **не передаётся** —
//! см. [`SttConfig::multipart_language`].

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

fn default_true() -> bool {
    true
}

fn default_voice() -> String {
    "ru_m5".to_string()
}

/// Режим STT: локальный 1-клик, ручной loopback или облачный HTTPS.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SttMode {
    /// 1-клик: встроенный движок или локальный HTTP-сервис.
    #[default]
    LocalOneClick,
    /// Ручной loopback endpoint.
    Manual,
    /// Облачный OpenAI-совместимый HTTPS endpoint.
    CloudApi,
}

/// Режим TTS: локальный 1-клик или ручной endpoint.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TtsMode {
    #[default]
    LocalOneClick,
    Manual,
}

pub const DEFAULT_LOCAL_STT_MODEL: &str = "gigaam-v4";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct SttModel {
    pub id: String,
    pub name: String,
    pub ru_quality: String,
    pub speed_tier: String,
    pub size_mb: u32,
    pub languages: String,
    pub runtime: String,
    pub default: bool,
    pub recommended: bool,
    #[serde(default)]
    pub installed: bool,
    #[serde(default)]
    pub downloading: bool,
    #[serde(default)]
    pub download_progress_pct: u8,
    #[serde(default)]
    pub downloaded_bytes: u64,
    #[serde(default)]
    pub total_bytes: u64,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SttModelCatalog {
    pub models: Vec<SttModel>,
    pub selected_model_id: String,
    #[serde(default)]
    pub runtime_ready: bool,
    #[serde(default)]
    pub runtime_downloading: bool,
    #[serde(default)]
    pub runtime_progress_pct: u8,
    #[serde(default)]
    pub active_backend: Option<String>,
    #[serde(default = "not_installed")]
    pub engine_state: String,
    #[serde(default)]
    pub engine_error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SelectSttModelRequest {
    pub model_id: String,
}

fn not_installed() -> String {
    "not_installed".into()
}

impl SttModelCatalog {
    pub fn local(stt: &SttConfig) -> Self {
        let models = vec![
            SttModel {
                id: DEFAULT_LOCAL_STT_MODEL.into(),
                name: "GigaAM v4".into(),
                ru_quality: "Отлично (SOTA RU)".into(),
                speed_tier: "Очень быстро".into(),
                size_mb: 243,
                total_bytes: 255_076_352,
                languages: "RU / EN".into(),
                runtime: "transcribe_cpp".into(),
                default: true,
                recommended: true,
                ..Default::default()
            },
            SttModel {
                id: "parakeet-tdt-v3".into(),
                name: "Parakeet TDT v3".into(),
                ru_quality: "Хорошо".into(),
                speed_tier: "Молниеносно".into(),
                size_mb: 705,
                total_bytes: 739_508_576,
                languages: "EN / EU / RU".into(),
                runtime: "transcribe_cpp".into(),
                default: false,
                recommended: false,
                ..Default::default()
            },
            SttModel {
                id: "whisper-large-v3-turbo".into(),
                name: "Whisper Large v3 Turbo".into(),
                ru_quality: "Очень хорошо".into(),
                speed_tier: "Средне".into(),
                size_mb: 845,
                total_bytes: 886_381_728,
                languages: "99 языков".into(),
                runtime: "transcribe_cpp".into(),
                default: false,
                recommended: false,
                ..Default::default()
            },
            SttModel {
                id: "whisper-small".into(),
                name: "Whisper Small".into(),
                ru_quality: "Базово".into(),
                speed_tier: "Быстро".into(),
                size_mb: 257,
                total_bytes: 269_751_136,
                languages: "99 языков".into(),
                runtime: "transcribe_cpp".into(),
                default: false,
                recommended: false,
                ..Default::default()
            },
        ];
        let selected_model_id = stt
            .model
            .as_deref()
            .filter(|id| stt.mode != SttMode::CloudApi && models.iter().any(|m| m.id == *id))
            .unwrap_or(DEFAULT_LOCAL_STT_MODEL)
            .to_owned();
        Self {
            models,
            selected_model_id,
            runtime_ready: false,
            runtime_downloading: false,
            runtime_progress_pct: 0,
            active_backend: None,
            engine_state: not_installed(),
            engine_error: None,
        }
    }
}

/// Конфигурация STT (GigaAM-v4 / Whisper / stt-postprocess).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SttConfig {
    /// Режим: 1-клик или ручной endpoint.
    #[serde(default)]
    pub mode: SttMode,
    /// Базовый URL: HTTP loopback в manual или HTTPS в cloud_api.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub endpoint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    /// Модель STT (`gigaam-v4`, `whisper-large-v3`, ...).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// Legacy wire field. A false value cannot opt out of the GigaAM invariant.
    #[serde(default = "default_true")]
    pub language_omitted_for_gigaam: bool,
}

impl Default for SttConfig {
    fn default() -> Self {
        Self {
            mode: SttMode::LocalOneClick,
            api_key: None,
            provider: None,
            endpoint: None,
            model: None,
            language_omitted_for_gigaam: true,
        }
    }
}

impl SttConfig {
    /// Модель семейства GigaAM (без учёта регистра).
    pub fn is_gigaam(&self) -> bool {
        self.model
            .as_deref()
            .map(str::trim)
            .filter(|model| !model.is_empty())
            .map(|model| model.to_ascii_lowercase().starts_with("gigaam"))
            .unwrap_or(self.mode != SttMode::CloudApi)
    }

    /// Язык для multipart-запроса STT: `None` для `gigaam*` моделей
    /// (правило GigaAM-v4), иначе — переданный язык.
    pub fn multipart_language<'a>(&'a self, language: &'a str) -> Option<&'a str> {
        if self.is_gigaam() {
            None
        } else {
            Some(language)
        }
    }
}

/// Конфигурация TTS (TeraTTS v2 / Silero / Qwen3-TTS).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TtsConfig {
    /// Режим: 1-клик или ручной endpoint.
    #[serde(default)]
    pub mode: TtsMode,
    /// Endpoint TTS (для `mode = manual`; например, `http://127.0.0.1:8774`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub endpoint: Option<String>,
    /// Голос TTS по умолчанию (например, `ru_m5` 24 кГц TeraTTS v2).
    #[serde(default = "default_voice")]
    pub voice: String,
}

impl Default for TtsConfig {
    fn default() -> Self {
        Self {
            mode: TtsMode::LocalOneClick,
            endpoint: None,
            voice: default_voice(),
        }
    }
}

/// Конфигурация LLM для режима Callega Built-In.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LlmConfig {
    /// Endpoint LLM (OpenAI-совместимый).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub endpoint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// API-ключ. Никогда не логируется и не попадает в аудит/args_summary.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
    /// Потоковый режим (sentence chunking + TTS prefetch).
    #[serde(default = "default_true")]
    pub stream: bool,
}

impl Default for LlmConfig {
    fn default() -> Self {
        Self {
            endpoint: None,
            model: None,
            api_key: None,
            stream: true,
        }
    }
}

/// Полная конфигурация сервисов Callega (STT + TTS + LLM).
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct ServiceConfig {
    #[serde(default)]
    pub stt: SttConfig,
    #[serde(default)]
    pub tts: TtsConfig,
    #[serde(default)]
    pub llm: LlmConfig,
}

/// Класс сервиса для health-статусов.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ServiceKind {
    Stt,
    Tts,
    Llm,
    Docker,
    Auth,
}

/// Состояние сервиса по результату healthcheck.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ServiceState {
    /// Ещё не проверялся.
    Unknown,
    /// Поднимается (Docker-контейнер стартует).
    Starting,
    /// Отвечает на healthcheck.
    Ready,
    /// Встроенная модель установлена и доступна.
    Online,
    /// Отвечает, но деградировал (высокая латентность и т.п.).
    Degraded,
    /// Остановлен.
    Stopped,
    /// Не отвечает / ошибка.
    Error,
}

/// Health-статус одного сервиса (событие `service.health` в EventBus).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ServiceHealthStatus {
    /// Идентификатор сервиса (`stt-gigaam`, `tts-teratts`, ...).
    pub service_id: String,
    pub kind: ServiceKind,
    pub state: ServiceState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub endpoint: Option<String>,
    /// Детали (ошибка healthcheck, латентность и т.п.; без секретов).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub checked_at: DateTime<Utc>,
}

impl ServiceHealthStatus {
    /// Готовый сервис с текущим временем проверки.
    pub fn ready(service_id: impl Into<String>, kind: ServiceKind) -> Self {
        Self {
            service_id: service_id.into(),
            kind,
            state: ServiceState::Ready,
            endpoint: None,
            detail: None,
            checked_at: Utc::now(),
        }
    }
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

    #[test]
    fn old_catalog_defaults_and_native_sizes() {
        let old: SttModelCatalog = serde_json::from_value(serde_json::json!({
            "selected_model_id":"gigaam-v4", "models":[{
                "id":"gigaam-v4", "name":"GigaAM v4", "ru_quality":"Отлично",
                "speed_tier":"Очень быстро", "size_mb":250, "languages":"RU",
                "runtime":"local_onnx_or_server", "default":true, "recommended":true
            }]
        }))
        .unwrap();
        assert_eq!(old.engine_state, "not_installed");
        assert!(!old.runtime_ready && !old.models[0].installed);
        let catalog = SttModelCatalog::local(&SttConfig::default());
        assert!(catalog.models.iter().all(|m| m.runtime == "transcribe_cpp"));
        assert_eq!(
            catalog
                .models
                .iter()
                .map(|m| (m.size_mb, m.total_bytes))
                .collect::<Vec<_>>(),
            [
                (243, 255_076_352),
                (705, 739_508_576),
                (845, 886_381_728),
                (257, 269_751_136)
            ]
        );
        assert_eq!(round_trip(&catalog), catalog);
    }

    #[test]
    fn cloud_api_stt_round_trip() {
        let stt: SttConfig = serde_json::from_value(serde_json::json!({
            "mode":"cloud_api", "provider":"groq", "api_key":"test-key",
            "endpoint":"https://example.org/openai/v1", "model":"whisper-1"
        }))
        .unwrap();
        let json = serde_json::to_value(round_trip(&stt)).unwrap();
        assert_eq!(json["mode"], "cloud_api");
        assert_eq!(json["api_key"], "test-key");
        assert_eq!(json["provider"], "groq");
        let defaults = serde_json::to_value(SttConfig::default()).unwrap();
        assert!(defaults.get("api_key").is_none() && defaults.get("provider").is_none());
    }

    #[test]
    fn service_config_default_is_local_one_click() {
        let config = ServiceConfig::default();
        assert_eq!(config.stt.mode, SttMode::LocalOneClick);
        assert_eq!(config.tts.mode, TtsMode::LocalOneClick);
        assert!(config.stt.endpoint.is_none());
        assert!(config.stt.language_omitted_for_gigaam);
        assert_eq!(config.tts.voice, "ru_m5");
        assert!(config.llm.endpoint.is_none());
        assert!(config.llm.stream);
        assert!(config.llm.api_key.is_none());
    }

    #[test]
    fn stt_gigaam_omits_language_in_multipart() {
        // GigaAM-v4: поле language в multipart НЕ передаётся.
        let gigaam = SttConfig {
            mode: SttMode::Manual,
            api_key: None,
            provider: None,
            endpoint: Some("http://127.0.0.1:8765".to_string()),
            model: Some("gigaam-v4".to_string()),
            language_omitted_for_gigaam: true,
        };
        assert!(gigaam.is_gigaam());
        assert_eq!(gigaam.multipart_language("ru"), None);

        // Регистронезависимое определение GigaAM.
        let gigaam_mixed_case = SttConfig {
            model: Some("GigaAM-RNNT".to_string()),
            ..gigaam.clone()
        };
        assert!(gigaam_mixed_case.is_gigaam());
        assert_eq!(gigaam_mixed_case.multipart_language("ru"), None);
    }

    #[test]
    fn stt_non_gigaam_keeps_language() {
        let whisper = SttConfig {
            mode: SttMode::Manual,
            api_key: None,
            provider: None,
            endpoint: Some("http://127.0.0.1:8765".to_string()),
            model: Some("whisper-large-v3".to_string()),
            language_omitted_for_gigaam: true,
        };
        assert!(!whisper.is_gigaam());
        assert_eq!(whisper.multipart_language("ru"), Some("ru"));
        assert_eq!(whisper.multipart_language("en"), Some("en"));
    }

    #[test]
    fn stt_catalog_default_and_legacy_opt_out_never_send_language() {
        let cfg = SttConfig {
            model: Some(" GigaAM-v4 ".into()),
            language_omitted_for_gigaam: false,
            ..Default::default()
        };
        assert_eq!(cfg.multipart_language("ru"), None);
        assert_eq!(SttConfig::default().multipart_language("ru"), None);
    }

    #[test]
    fn service_config_round_trip() {
        let config = ServiceConfig {
            stt: SttConfig {
                mode: SttMode::Manual,
                api_key: None,
                provider: None,
                endpoint: Some("http://127.0.0.1:8765".to_string()),
                model: Some("gigaam-v4".to_string()),
                language_omitted_for_gigaam: true,
            },
            tts: TtsConfig {
                mode: TtsMode::Manual,
                endpoint: Some("http://127.0.0.1:8774".to_string()),
                voice: "ru_m5".to_string(),
            },
            llm: LlmConfig {
                endpoint: Some("http://127.0.0.1:8000/v1".to_string()),
                model: Some("qwen3".to_string()),
                api_key: Some("sk-dummy".to_string()),
                stream: true,
            },
        };
        assert_eq!(round_trip(&config), config);

        // Минимальный JSON → дефолты (1-клик, ru_m5, GigaAM-правило).
        let minimal: ServiceConfig = serde_json::from_str("{}").expect("deserialize empty object");
        assert_eq!(minimal.stt.mode, SttMode::LocalOneClick);
        assert_eq!(minimal.tts.mode, TtsMode::LocalOneClick);
        assert_eq!(minimal.tts.voice, "ru_m5");
        assert!(minimal.stt.language_omitted_for_gigaam);
        assert!(minimal.llm.stream);

        // Режимы сериализуются в snake_case.
        let json = serde_json::to_value(&config.stt).expect("serialize");
        assert_eq!(json["mode"], serde_json::json!("manual"));
        let one_click = serde_json::to_value(SttMode::LocalOneClick).expect("serialize");
        assert_eq!(one_click, serde_json::json!("local_one_click"));
    }

    #[test]
    fn service_health_status_round_trip() {
        let health = ServiceHealthStatus {
            service_id: "tts-teratts".to_string(),
            kind: ServiceKind::Tts,
            state: ServiceState::Degraded,
            endpoint: Some("http://127.0.0.1:8774".to_string()),
            detail: Some("latency 2.1s".to_string()),
            checked_at: fixed_ts(),
        };
        assert_eq!(round_trip(&health), health);

        let ready = ServiceHealthStatus::ready("stt-gigaam", ServiceKind::Stt);
        assert_eq!(ready.state, ServiceState::Ready);
        assert!(round_trip(&ready).state == ServiceState::Ready);

        // Теги snake_case.
        let json = serde_json::to_value(&health).expect("serialize");
        assert_eq!(json["kind"], serde_json::json!("tts"));
        assert_eq!(json["state"], serde_json::json!("degraded"));
        assert_eq!(json["service_id"], serde_json::json!("tts-teratts"));
    }
}
