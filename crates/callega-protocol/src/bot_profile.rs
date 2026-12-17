//! Профили ботов Bot Farm Callega: режим работы (Hermes-connected агент или
//! автономный Callega Built-In), стиль ответов, голос/barge-in и **строгая
//! CE Sandbox-политика** (изолированность по умолчанию, минимум тулов,
//! без хостового FS и shell).

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::voice::VoiceModeConfig;

/// Тулаы, доступные боту в песочнице по умолчанию.
pub const DEFAULT_SANDBOX_TOOLS: &[&str] = &[
    "meeting_read",
    "meeting_say",
    "screen_read",
    "summary_create",
];

fn default_true() -> bool {
    true
}

fn default_allowed_tools() -> Vec<String> {
    DEFAULT_SANDBOX_TOOLS.iter().map(|tool| tool.to_string()).collect()
}

/// Режим работы бота.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BotMode {
    /// Внешний агент (например, Hermes Agent) подключается через MCP и
    /// управляет ботом: Callega только транскрибирует и озвучивает.
    #[default]
    HermesConnected,
    /// Автономный встроенный LLM-диалог Callega (Callega Built-In).
    CallegaBuiltIn,
}

/// Стиль ответов бота.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ResponseStyle {
    /// Краткий устный диалог: 1–2 предложения без markdown и списков.
    #[default]
    ConciseDialogue,
    /// Структурированные заметки (пункты, заголовки).
    StructuredNotes,
    /// Развёрнутые детальные ответы.
    Detailed,
}

/// Политика изоляции CE Sandbox для бота. **Default = strict**:
/// боты Callega по умолчанию заперты в конфиг-директории, имеют доступ
/// только к 4 тулаам чтения/речи/сводки и не касаются хостового FS и shell.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SandboxPolicy {
    /// Бот изолирован в своей конфиг-директории.
    #[serde(default = "default_true")]
    pub isolated_to_config_dir: bool,
    /// Разрешённые тулаы (allowlist).
    #[serde(default = "default_allowed_tools")]
    pub allowed_tools: Vec<String>,
    /// Доступ к произвольной хостовой файловой системе.
    #[serde(default)]
    pub allow_host_fs: bool,
    /// Запуск shell-команд.
    #[serde(default)]
    pub allow_shell: bool,
}

impl Default for SandboxPolicy {
    /// Строгая изоляция по умолчанию.
    fn default() -> Self {
        Self {
            isolated_to_config_dir: true,
            allowed_tools: default_allowed_tools(),
            allow_host_fs: false,
            allow_shell: false,
        }
    }
}

impl SandboxPolicy {
    /// Разрешён ли боту указанный тул.
    pub fn is_tool_allowed(&self, tool: &str) -> bool {
        self.allowed_tools.iter().any(|allowed| allowed == tool)
    }

    /// Политика строго изолирована (без хостового FS и shell).
    pub fn is_strict(&self) -> bool {
        self.isolated_to_config_dir && !self.allow_host_fs && !self.allow_shell
    }
}

/// Профиль бота Bot Farm.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BotProfile {
    /// Идентификатор профиля (`bot_<uuid4>`).
    pub id: String,
    /// Системное имя профиля (для конфигов).
    pub name: String,
    /// Режим работы бота.
    pub mode: BotMode,
    /// Отображаемое имя бота в звонке.
    pub display_name: String,
    /// Системный промпт/инструкции бота.
    #[serde(default)]
    pub instructions: String,
    /// Стиль ответов.
    #[serde(default)]
    pub response_style: ResponseStyle,
    /// Голос включён (STT → LLM → TTS цепочка).
    #[serde(default = "default_true")]
    pub voice_enabled: bool,
    /// Barge-in (перебивание) разрешён.
    #[serde(default = "default_true")]
    pub barge_in_enabled: bool,
    /// Виртуальный анимированный аватар камеры в звонке (driverless Canvas2D stream).
    #[serde(default = "default_true")]
    pub virtual_camera_avatar: bool,
    /// Политика песочницы бота.
    #[serde(default)]
    pub sandbox: SandboxPolicy,
    /// Endpoint LLM для Callega Built-In режима.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub llm_endpoint: Option<String>,
    /// Голос TTS (например, `ru_m5`, `ru_f1`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tts_voice: Option<String>,
    /// Единая конфигурация голосового режима v1 (пресеты, wake-фразы, EOT, barge-in, болтливость).
    #[serde(default)]
    pub voice_config: VoiceModeConfig,
    /// Монотонная ревизия профиля (для If-Match / защиты от гонок).
    #[serde(default = "default_profile_revision")]
    pub profile_revision: u64,
}

fn default_profile_revision() -> u64 {
    1
}

impl BotProfile {
    /// Генерирует идентификатор профиля.
    pub fn generate_id() -> String {
        format!("bot_{}", Uuid::new_v4().simple())
    }

    /// Новый профиль со строгой песочницей по умолчанию и тихим пресетом `quiet_secretary`.
    pub fn new(name: impl Into<String>, display_name: impl Into<String>, mode: BotMode) -> Self {
        let voice_config = VoiceModeConfig::quiet_secretary();
        Self {
            id: Self::generate_id(),
            name: name.into(),
            mode,
            display_name: display_name.into(),
            instructions: String::new(),
            response_style: voice_config.speech.style,
            voice_enabled: voice_config.output_enabled,
            barge_in_enabled: voice_config.barge_in.enabled,
            virtual_camera_avatar: true,
            sandbox: SandboxPolicy::default(),
            llm_endpoint: None,
            tts_voice: None,
            voice_config,
            profile_revision: 1,
        }
    }

    /// Синхронизирует переходные legacy-поля с каноническим `voice_config`.
    pub fn sync_legacy_projections(&mut self) {
        self.voice_enabled = self.voice_config.output_enabled;
        self.barge_in_enabled = self.voice_config.barge_in.enabled;
        self.response_style = self.voice_config.speech.style;
    }

    /// Дефолтный профиль для внешнего агента (Hermes): только трансляция.
    pub fn hermes_connected_default() -> Self {
        Self::new("hermes-agent", "Callega (Hermes)", BotMode::HermesConnected)
    }

    /// Дефолтный автономный профиль Callega Built-In.
    pub fn built_in_default() -> Self {
        Self::new("callega-builtin", "Callega", BotMode::CallegaBuiltIn)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn round_trip<T: Serialize + serde::de::DeserializeOwned>(value: &T) -> T {
        let json = serde_json::to_string(value).expect("serialize");
        serde_json::from_str(&json).expect("deserialize")
    }

    #[test]
    fn sandbox_policy_default_is_strict() {
        let policy = SandboxPolicy::default();
        // Изолирован в конфиг-директории.
        assert!(policy.isolated_to_config_dir);
        // Ровно 4 тулаа чтения/речи/экрана/сводки.
        assert_eq!(policy.allowed_tools, DEFAULT_SANDBOX_TOOLS);
        assert_eq!(
            policy.allowed_tools,
            vec![
                "meeting_read",
                "meeting_say",
                "screen_read",
                "summary_create"
            ]
        );
        // Хостовой FS и shell запрещены.
        assert!(!policy.allow_host_fs);
        assert!(!policy.allow_shell);
        assert!(policy.is_strict());
    }

    #[test]
    fn sandbox_policy_missing_fields_default_to_strict() {
        // Отсутствующие поля JSON должны давать ту же строгую политику,
        // а не «всё разрешено».
        let policy: SandboxPolicy =
            serde_json::from_str("{}").expect("deserialize empty object");
        assert!(policy.is_strict());
        assert_eq!(policy.allowed_tools, DEFAULT_SANDBOX_TOOLS);
    }

    #[test]
    fn sandbox_policy_tool_allowlist_check() {
        let policy = SandboxPolicy::default();
        assert!(policy.is_tool_allowed("meeting_read"));
        assert!(policy.is_tool_allowed("meeting_say"));
        assert!(policy.is_tool_allowed("screen_read"));
        assert!(policy.is_tool_allowed("summary_create"));
        // Всё, что не в списке, запрещено.
        assert!(!policy.is_tool_allowed("shell_exec"));
        assert!(!policy.is_tool_allowed("file_read"));
        assert!(!policy.is_tool_allowed("http_fetch"));
        assert!(!policy.is_tool_allowed(""));
    }

    #[test]
    fn sandbox_policy_round_trip_and_loosened_variant() {
        let strict = SandboxPolicy::default();
        assert_eq!(round_trip(&strict), strict);

        let loosened = SandboxPolicy {
            isolated_to_config_dir: false,
            allowed_tools: vec![
                "meeting_read".to_string(),
                "meeting_say".to_string(),
                "screen_read".to_string(),
                "summary_create".to_string(),
                "calendar_read".to_string(),
            ],
            allow_host_fs: true,
            allow_shell: true,
        };
        assert!(!loosened.is_strict());
        let back = round_trip(&loosened);
        assert_eq!(back, loosened);
        assert!(back.is_tool_allowed("calendar_read"));
        assert!(back.allow_shell);
        assert!(back.allow_host_fs);
    }

    #[test]
    fn bot_mode_serialization_names() {
        for (mode, tag) in [
            (BotMode::HermesConnected, "hermes_connected"),
            (BotMode::CallegaBuiltIn, "callega_built_in"),
        ] {
            let json = serde_json::to_value(mode).expect("serialize");
            assert_eq!(json, serde_json::json!(tag));
            let back: BotMode = serde_json::from_value(json).expect("deserialize");
            assert_eq!(back, mode);
        }
        assert_eq!(BotMode::default(), BotMode::HermesConnected);
    }

    #[test]
    fn response_style_default_is_concise_dialogue() {
        assert_eq!(ResponseStyle::default(), ResponseStyle::ConciseDialogue);
        let json = serde_json::to_value(ResponseStyle::ConciseDialogue).expect("serialize");
        assert_eq!(json, serde_json::json!("concise_dialogue"));
        let back: ResponseStyle = serde_json::from_value(json).expect("deserialize");
        assert_eq!(back, ResponseStyle::ConciseDialogue);
    }

    #[test]
    fn bot_profile_round_trip() {
        let profile = BotProfile {
            id: "bot_0123456789abcdef".to_string(),
            name: "scribe".to_string(),
            mode: BotMode::CallegaBuiltIn,
            display_name: "Каллега".to_string(),
            instructions: "Ты помощник на встречах: кратко, по делу.".to_string(),
            response_style: ResponseStyle::ConciseDialogue,
            voice_enabled: true,
            barge_in_enabled: true,
            virtual_camera_avatar: true,
            sandbox: SandboxPolicy::default(),
            llm_endpoint: Some("http://127.0.0.1:8000/v1".to_string()),
            tts_voice: Some("ru_m5".to_string()),
            voice_config: VoiceModeConfig::quiet_secretary(),
            profile_revision: 1,
        };
        assert_eq!(round_trip(&profile), profile);
        // Поля сериализуются в snake_case.
        let json = serde_json::to_string(&profile).expect("serialize");
        assert!(json.contains("\"display_name\""));
        assert!(json.contains("\"response_style\":\"concise_dialogue\""));
        assert!(json.contains("\"barge_in_enabled\""));
        assert!(json.contains("\"virtual_camera_avatar\":true"));
        assert!(json.contains("\"tts_voice\""));

        let mut camera_off = profile.clone();
        camera_off.virtual_camera_avatar = false;
        let back = round_trip(&camera_off);
        assert!(!back.virtual_camera_avatar);
        assert_eq!(back, camera_off);
    }

    #[test]
    fn bot_profile_minimal_json_gets_strict_defaults() {
        // Только обязательные поля (legacy JSON без virtual_camera_avatar) — всё остальное заполняется дефолтами.
        let profile: BotProfile = serde_json::from_value(serde_json::json!({
            "id": "bot_1",
            "name": "scribe",
            "mode": "hermes_connected",
            "display_name": "Callega"
        }))
        .expect("deserialize");
        assert_eq!(profile.mode, BotMode::HermesConnected);
        assert_eq!(profile.response_style, ResponseStyle::ConciseDialogue);
        assert!(profile.voice_enabled);
        assert!(profile.barge_in_enabled);
        assert!(profile.virtual_camera_avatar);
        assert!(profile.instructions.is_empty());
        assert_eq!(profile.sandbox, SandboxPolicy::default());
        assert!(profile.sandbox.is_strict());
        assert!(profile.llm_endpoint.is_none());
        assert!(profile.tts_voice.is_none());
    }

    #[test]
    fn bot_profile_default_constructors_are_strict() {
        for profile in [BotProfile::hermes_connected_default(), BotProfile::built_in_default()] {
            assert!(profile.id.starts_with("bot_"));
            assert!(profile.virtual_camera_avatar);
            assert!(profile.sandbox.is_strict());
            assert_eq!(profile.sandbox.allowed_tools, DEFAULT_SANDBOX_TOOLS);
        }
        assert_eq!(
            BotProfile::hermes_connected_default().mode,
            BotMode::HermesConnected
        );
        assert_eq!(BotProfile::built_in_default().mode, BotMode::CallegaBuiltIn);
    }
}
