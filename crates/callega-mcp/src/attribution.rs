//! Атрибуция вызывающего агента для Agent Audit Trail в `callega-daemon`.
//!
//! Источники (по приоритету):
//! 1. `clientInfo.name` / `clientInfo.version` из MCP `initialize` — реальный клиент
//!    (`hermes-agent`, `claude-desktop`, `cursor`, ...);
//! 2. `CALLEGA_AGENT_NAME` — явное имя агента из окружения;
//! 3. `callega-mcp` — дефолт.
//!
//! `CALLEGA_AGENT_TOKEN` передаётся как `Authorization: Bearer ...`.
//! Сессионный идентификатор (`HERMES_SESSION_ID` или `ags_<uuid4>`) пробрасывается
//! в `X-Callega-Session-Id`, чтобы daemon связал все вызовы одной MCP-сессии
//! в один `agent_session_id` аудита.

use reqwest::header::{HeaderMap, HeaderValue, AUTHORIZATION};
use serde_json::Value;

/// Имя агента из окружения (перекрывается `clientInfo.name` из `initialize`).
pub const ENV_AGENT_NAME: &str = "CALLEGA_AGENT_NAME";
/// Bearer-токен агента для daemon.
pub const ENV_AGENT_TOKEN: &str = "CALLEGA_AGENT_TOKEN";
/// Идентификатор 1-click привязки Hermes (`--binding-id` или env).
pub const ENV_BINDING_ID: &str = "CALLEGA_BINDING_ID";
/// Необязательный каталог локального хранилища учётных данных привязок.
pub const ENV_CREDENTIALS_DIR: &str = "CALLEGA_CREDENTIALS_DIR";
/// Внешняя сессия (например, Hermes), пробрасывается в audit.
pub const ENV_EXTERNAL_SESSION: &str = "HERMES_SESSION_ID";

fn env_nonempty(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

/// Загружает токен привязки по `binding_id` из env или локального хранилища учётных данных.
/// Никогда не принимает пути/traversal в `binding_id`.
pub fn resolve_binding_token(binding_id: &str) -> Option<String> {
    if let Some(tok) = env_nonempty(ENV_AGENT_TOKEN) {
        return Some(tok);
    }
    let id = binding_id.trim();
    if id.is_empty()
        || !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return None;
    }
    let mut candidates = Vec::new();
    if let Some(dir) = env_nonempty(ENV_CREDENTIALS_DIR) {
        candidates.push(std::path::PathBuf::from(dir).join(format!("{id}.token")));
    }
    if let Some(local_app_data) = env_nonempty("LOCALAPPDATA") {
        candidates.push(
            std::path::PathBuf::from(local_app_data)
                .join("Callega")
                .join("credentials")
                .join("hermes")
                .join(format!("{id}.token")),
        );
    }
    if let Some(home) = env_nonempty("HOME").or_else(|| env_nonempty("USERPROFILE")) {
        candidates.push(
            std::path::PathBuf::from(home)
                .join(".config")
                .join("callega")
                .join("credentials")
                .join("hermes")
                .join(format!("{id}.token")),
        );
    }
    for path in candidates {
        if let Ok(raw) = std::fs::read_to_string(&path) {
            let trimmed = raw.trim().to_string();
            if !trimmed.is_empty() {
                return Some(trimmed);
            }
        }
    }
    None
}

/// Атрибуция агента: кто вызывает Callega и с каким токеном.
#[derive(Debug, Clone, PartialEq)]
pub struct Attribution {
    /// `clientInfo.name` из MCP `initialize`.
    pub client_name: Option<String>,
    /// `clientInfo.version` из MCP `initialize`.
    pub client_version: Option<String>,
    /// `CALLEGA_AGENT_NAME` (fallback, если клиент не представился).
    pub agent_name: Option<String>,
    /// `CALLEGA_AGENT_TOKEN` → `Authorization: Bearer ***
    pub token: Option<String>,
    /// Идентификатор 1-click привязки Hermes (`--binding-id`).
    pub binding_id: Option<String>,
    /// Стабильный идентификатор сессии для audit (`X-Callega-Session-Id`).
    pub session_id: String,
}

impl Default for Attribution {
    fn default() -> Self {
        Self {
            client_name: None,
            client_version: None,
            agent_name: None,
            token: None,
            binding_id: None,
            session_id: format!("ags_{}", uuid::Uuid::new_v4().simple()),
        }
    }
}

impl Attribution {
    /// Читает атрибуцию из окружения (`CALLEGA_AGENT_NAME`, `CALLEGA_AGENT_TOKEN`,
    /// `CALLEGA_BINDING_ID`, `HERMES_SESSION_ID`); `clientInfo` заполняется позже из `initialize`.
    pub fn from_env() -> Self {
        Self::from_env_with_binding(env_nonempty(ENV_BINDING_ID))
    }

    /// Читает атрибуцию из окружения с явным `--binding-id` (из CLI-аргументов).
    pub fn from_env_with_binding(binding_id: Option<String>) -> Self {
        let binding_id = binding_id
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty());
        let token = match binding_id.as_deref() {
            Some(bid) => resolve_binding_token(bid),
            None => env_nonempty(ENV_AGENT_TOKEN),
        };
        Self {
            client_name: None,
            client_version: None,
            agent_name: env_nonempty(ENV_AGENT_NAME),
            token,
            binding_id,
            session_id: env_nonempty(ENV_EXTERNAL_SESSION)
                .unwrap_or_else(|| format!("ags_{}", uuid::Uuid::new_v4().simple())),
        }
    }

    /// Обогащает атрибуцию `clientInfo.name/version` из параметров `initialize`.
    pub fn apply_initialize(&mut self, params: &Value) {
        let info = params.get("clientInfo");
        if let Some(name) = info
            .and_then(|i| i.get("name"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            self.client_name = Some(name.to_string());
        }
        if let Some(version) = info
            .and_then(|i| i.get("version"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            self.client_version = Some(version.to_string());
        }
    }

    /// Итоговое имя агента: `clientInfo.name` > `CALLEGA_AGENT_NAME` > `callega-mcp`.
    pub fn effective_agent_name(&self) -> &str {
        self.client_name
            .as_deref()
            .or(self.agent_name.as_deref())
            .unwrap_or("callega-mcp")
    }

    /// Добавляет заголовки атрибуции в исходящий HTTP-запрос к daemon:
    /// `Authorization`, `X-Callega-Agent`, `X-Callega-Agent-Name` (его читает
    /// daemon), `X-Callega-Client-Version`, `X-Callega-Session-Id`.
    pub fn apply_headers(&self, headers: &mut HeaderMap) {
        fn set(headers: &mut HeaderMap, name: &'static str, value: &str) {
            match HeaderValue::from_str(value) {
                Ok(v) => {
                    headers.insert(name, v);
                }
                Err(_) => {
                    crate::log_stderr(&format!(
                        "skipping non-requestable header value for {name} (non-ASCII/CR/LF)"
                    ));
                }
            }
        }

        if let Some(token) = self.token.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
            match HeaderValue::from_str(&format!("Bearer {token}")) {
                Ok(v) => {
                    headers.insert(AUTHORIZATION, v);
                }
                Err(_) => {
                    crate::log_stderr("skipping CALLEGA_AGENT_TOKEN: non-ASCII characters");
                }
            }
        }
        let name = self.effective_agent_name();
        // `X-Callega-Agent` — каноническое имя из контракта MCP-bridge,
        // `X-Callega-Agent-Name` — то, что фактически читает security-модуль daemon.
        set(headers, "X-Callega-Agent", name);
        set(headers, "X-Callega-Agent-Name", name);
        if let Some(version) = self
            .client_version
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty())
        {
            set(headers, "X-Callega-Client-Version", version);
        }
        set(headers, "X-Callega-Session-Id", &self.session_id);
        if let Some(binding_id) = self
            .binding_id
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty())
        {
            set(headers, "X-Callega-Binding-Id", binding_id);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// env-переменные глобальны для процесса — сериализуем тесты через мьютекс.
    static ENV_MUTEX: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[test]
    fn initialize_client_info_overrides_env() {
        let mut attr = Attribution {
            agent_name: Some("env-agent".into()),
            ..Default::default()
        };
        attr.apply_initialize(&serde_json::json!({
            "clientInfo": { "name": "hermes-agent", "version": "5.3" }
        }));
        assert_eq!(attr.effective_agent_name(), "hermes-agent");
        assert_eq!(attr.client_version.as_deref(), Some("5.3"));

        // Без clientInfo — берём env-имя.
        let mut attr2 = Attribution {
            agent_name: Some("env-agent".into()),
            ..Default::default()
        };
        attr2.apply_initialize(&serde_json::json!({}));
        assert_eq!(attr2.effective_agent_name(), "env-agent");

        // Совсем ничего — дефолт.
        let attr3 = Attribution::default();
        assert_eq!(attr3.effective_agent_name(), "callega-mcp");
    }

    #[test]
    fn initialize_ignores_empty_client_info() {
        let mut attr = Attribution::default();
        attr.apply_initialize(&serde_json::json!({
            "clientInfo": { "name": "   ", "version": "" }
        }));
        assert!(attr.client_name.is_none());
        assert!(attr.client_version.is_none());
    }

    #[test]
    fn apply_headers_sets_attribution_and_bearer() {
        let attr = Attribution {
            client_name: Some("hermes-agent".into()),
            client_version: Some("5.3".into()),
            token: Some("secret-token".into()),
            session_id: "ags_test_session".into(),
            ..Default::default()
        };
        let mut headers = HeaderMap::new();
        attr.apply_headers(&mut headers);
        assert_eq!(
            headers.get(AUTHORIZATION).and_then(|v| v.to_str().ok()),
            Some("Bearer secret-token")
        );
        assert_eq!(
            headers.get("x-callega-agent").and_then(|v| v.to_str().ok()),
            Some("hermes-agent")
        );
        assert_eq!(
            headers
                .get("x-callega-agent-name")
                .and_then(|v| v.to_str().ok()),
            Some("hermes-agent")
        );
        assert_eq!(
            headers
                .get("x-callega-client-version")
                .and_then(|v| v.to_str().ok()),
            Some("5.3")
        );
        assert_eq!(
            headers
                .get("x-callega-session-id")
                .and_then(|v| v.to_str().ok()),
            Some("ags_test_session")
        );
    }

    #[test]
    fn from_env_reads_agent_name_and_token() {
        let _guard = ENV_MUTEX.lock().unwrap();
        // Сохраняем и восстанавливаем.
        let saved_name = std::env::var(ENV_AGENT_NAME).ok();
        let saved_token = std::env::var(ENV_AGENT_TOKEN).ok();
        let saved_session = std::env::var(ENV_EXTERNAL_SESSION).ok();
        std::env::set_var(ENV_AGENT_NAME, "cursor");
        std::env::set_var(ENV_AGENT_TOKEN, "tok-123");
        std::env::remove_var(ENV_EXTERNAL_SESSION);

        let attr = Attribution::from_env();
        assert_eq!(attr.agent_name.as_deref(), Some("cursor"));
        assert_eq!(attr.token.as_deref(), Some("tok-123"));
        assert!(attr.session_id.starts_with("ags_"), "got {}", attr.session_id);

        let mut headers = HeaderMap::new();
        attr.apply_headers(&mut headers);
        assert_eq!(
            headers.get(AUTHORIZATION).and_then(|v| v.to_str().ok()),
            Some("Bearer tok-123")
        );

        // HERMES_SESSION_ID пробрасывается как стабильный session id.
        std::env::set_var(ENV_EXTERNAL_SESSION, "hermes-session-1");
        let attr2 = Attribution::from_env();
        assert_eq!(attr2.session_id, "hermes-session-1");

        match saved_name {
            Some(v) => std::env::set_var(ENV_AGENT_NAME, v),
            None => std::env::remove_var(ENV_AGENT_NAME),
        }
        match saved_token {
            Some(v) => std::env::set_var(ENV_AGENT_TOKEN, v),
            None => std::env::remove_var(ENV_AGENT_TOKEN),
        }
        match saved_session {
            Some(v) => std::env::set_var(ENV_EXTERNAL_SESSION, v),
            None => std::env::remove_var(ENV_EXTERNAL_SESSION),
        }
    }
}
