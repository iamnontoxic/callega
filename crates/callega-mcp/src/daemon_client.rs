//! HTTP-клиент к `callega-daemon` + auto-spawn.
//!
//! Базовый URL: `http://127.0.0.1:47821` (переопределяется `CALLEGA_DAEMON_URL`).
//! Клиент `reqwest` собирается с `no_proxy()` — корпоративные прокси никогда не
//! перехватывают loopback-трафик.
//!
//! `ensure_daemon_running()`: если `/health` не отвечает, поднимает соседний
//! `callega-daemon(.exe)` (или путь из `CALLEGA_DAEMON_BIN`) в фоне и ждёт
//! `/health` до `CALLEGA_DAEMON_START_TIMEOUT_SECS` (по умолчанию 10 с).
//! Если бинарь не найден — понятная ошибка.

use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use reqwest::StatusCode;
use serde_json::{json, Value};
use thiserror::Error;

use crate::attribution::Attribution;
use crate::tools::{tool_error_envelope, tool_ok_envelope};

/// Дефолтный loopback-адрес daemon (совпадает с `resolve_loopback_bind_addr`).
pub const DEFAULT_DAEMON_URL: &str = "http://127.0.0.1:47821";
/// Переопределение base URL daemon.
pub const ENV_DAEMON_URL: &str = "CALLEGA_DAEMON_URL";
/// Явный путь к бинарю `callega-daemon` для auto-spawn.
pub const ENV_DAEMON_BIN: &str = "CALLEGA_DAEMON_BIN";
/// Сколько секунд ждать `/health` после auto-spawn (по умолчанию 10).
pub const ENV_DAEMON_START_TIMEOUT_SECS: &str = "CALLEGA_DAEMON_START_TIMEOUT_SECS";

/// Дефолтный таймаут ожидания подъёма daemon после спавна.
pub const DEFAULT_START_TIMEOUT_SECS: u64 = 10;

const HEALTH_TIMEOUT: Duration = Duration::from_millis(500);
const CALL_TIMEOUT: Duration = Duration::from_secs(120);
const POLL_INTERVAL: Duration = Duration::from_millis(150);

/// Ошибка взаимодействия с daemon.
#[derive(Debug, Error)]
pub enum DaemonError {
    #[error("daemon unreachable at {url}: {source}")]
    Unreachable { url: String, source: reqwest::Error },
    #[error("daemon returned HTTP {status} at {url}: {message}")]
    HttpStatus {
        url: String,
        status: StatusCode,
        message: String,
    },
    /// `/mcp` отсутствует (старый daemon) → переключаемся на REST fallback.
    #[error("daemon /mcp endpoint unavailable (HTTP {status}) at {url}")]
    McpUnsupported { url: String, status: StatusCode },
    #[error("daemon did not become healthy at {url} within {timeout_secs}s")]
    StartupTimeout { url: String, timeout_secs: u64 },
    #[error("failed to start daemon binary {bin}: {err}")]
    SpawnFailed { bin: String, err: String },
    #[error("daemon binary not found: {hint}")]
    BinaryNotFound { hint: String },
    #[error("invalid daemon response from {url}: {reason}")]
    BadResponse { url: String, reason: String },
}

/// Ответ `POST /api/v1/hermes/runtime` от `callega-daemon`.
#[derive(Debug, Clone, serde::Deserialize, serde::Serialize)]
pub struct HermesRuntimeAck {
    pub daemon_epoch: String,
    pub status: String,
    #[serde(default)]
    pub allowed_tools: Vec<String>,
    #[serde(default = "default_runtime_ttl_ms")]
    pub ttl_ms: u64,
}

fn default_runtime_ttl_ms() -> u64 {
    30_000
}

/// HTTP-клиент к `callega-daemon` (loopback, без прокси).
#[derive(Clone)]
pub struct DaemonClient {
    base_url: String,
    http: reqwest::Client,
}

impl DaemonClient {
    /// Создаёт клиента с явным base URL (например, на mock в тестах).
    pub fn new(base_url: impl Into<String>) -> Result<Self, DaemonError> {
        let base_url = base_url.into().trim().trim_end_matches('/').to_string();
        let http = reqwest::Client::builder()
            .no_proxy()
            .timeout(CALL_TIMEOUT)
            .build()
            .map_err(|err| DaemonError::BadResponse {
                url: base_url.clone(),
                reason: format!("failed to build HTTP client: {err}"),
            })?;
        Ok(Self { base_url, http })
    }

    /// Base URL из `CALLEGA_DAEMON_URL` или дефолт `http://127.0.0.1:47821`.
    pub fn from_env() -> Result<Self, DaemonError> {
        let url = std::env::var(ENV_DAEMON_URL)
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| DEFAULT_DAEMON_URL.to_string());
        Self::new(url)
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    /// Жив ли daemon (`GET /health` отвечает 2xx)?
    pub async fn health(&self) -> bool {
        self.http
            .get(format!("{}/health", self.base_url))
            .timeout(HEALTH_TIMEOUT)
            .send()
            .await
            .map(|resp| resp.status().is_success())
            .unwrap_or(false)
    }

    /// Гарантирует, что daemon запущен: проверяет `/health`, при неудаче
    /// поднимает `callega-daemon` в фоне и ждёт готовности.
    pub async fn ensure_daemon_running(&self) -> Result<(), DaemonError> {
        if self.health().await {
            return Ok(());
        }
        let bin = resolve_daemon_binary().ok_or_else(|| DaemonError::BinaryNotFound {
            hint: "set CALLEGA_DAEMON_BIN to the callega-daemon executable, or place \
                  callega-daemon(.exe) in the same directory as callega-mcp"
                .into(),
        })?;
        let bin_display = bin.display().to_string();
        spawn_detached(&bin, &self.base_url)
            .map_err(|err| DaemonError::SpawnFailed {
                bin: bin_display.clone(),
                err,
            })?;
        crate::log_stderr(&format!("spawned callega-daemon from {bin_display}, waiting for /health"));

        let timeout_secs = startup_timeout_secs();
        let deadline = Instant::now() + Duration::from_secs(timeout_secs);
        while Instant::now() < deadline {
            if self.health().await {
                crate::log_stderr("callega-daemon is healthy");
                return Ok(());
            }
            tokio::time::sleep(POLL_INTERVAL).await;
        }
        Err(DaemonError::StartupTimeout {
            url: self.base_url.clone(),
            timeout_secs,
        })
    }

    /// Отправляет JSON-RPC 2.0 запрос в `POST /mcp` daemon (Streamable HTTP MCP).
    pub async fn post_mcp(
        &self,
        request: &Value,
        attribution: &Attribution,
    ) -> Result<Value, DaemonError> {
        let url = format!("{}/mcp", self.base_url);
        let mut headers = reqwest::header::HeaderMap::new();
        attribution.apply_headers(&mut headers);
        let resp = self
            .http
            .post(&url)
            .headers(headers)
            .json(request)
            .send()
            .await
            .map_err(|source| DaemonError::Unreachable {
                url: url.clone(),
                source,
            })?;
        let status = resp.status();
        if matches!(
            status.as_u16(),
            404 | 405 | 501
        ) {
            return Err(DaemonError::McpUnsupported { url, status });
        }
        if !status.is_success() {
            let body_text = resp.text().await.unwrap_or_default();
            let message = serde_json::from_str::<Value>(&body_text)
                .ok()
                .and_then(|v| {
                    v.get("error")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                })
                .unwrap_or_default();
            return Err(DaemonError::HttpStatus {
                url,
                status,
                message,
            });
        }
        let body_text = resp.text().await.map_err(|source| {
            DaemonError::Unreachable {
                url: url.clone(),
                source,
            }
        })?;
        if body_text.trim().is_empty() {
            return Err(DaemonError::BadResponse {
                url,
                reason: "empty response body".into(),
            });
        }
        serde_json::from_str(&body_text).map_err(|err| DaemonError::BadResponse {
            url,
            reason: format!("non-JSON response: {err}"),
        })
    }

    /// Отправляет фазу MCP handshake/heartbeat (`initialized` | `tools_listed` | `heartbeat` | `closed` | `probe`)
    /// в `POST /api/v1/hermes/runtime`. Fail-closed: требует bound Bearer token, без REST fallback.
    pub async fn post_hermes_runtime(
        &self,
        binding_id: &str,
        mcp_instance_id: &str,
        phase: &str,
        daemon_epoch: Option<&str>,
        protocol_version: Option<&str>,
        attribution: &Attribution,
    ) -> Result<HermesRuntimeAck, DaemonError> {
        let url = format!("{}/api/v1/hermes/runtime", self.base_url);
        let has_token = attribution
            .token
            .as_deref()
            .map(str::trim)
            .is_some_and(|t| !t.is_empty());
        if !has_token {
            return Err(DaemonError::HttpStatus {
                url,
                status: StatusCode::UNAUTHORIZED,
                message: "bound Hermes binding requires a Bearer token".to_string(),
            });
        }
        let mut headers = reqwest::header::HeaderMap::new();
        attribution.apply_headers(&mut headers);
        let mut payload = json!({
            "binding_id": binding_id,
            "mcp_instance_id": mcp_instance_id,
            "phase": phase,
        });
        if let Some(ep) = daemon_epoch.filter(|s| !s.is_empty()) {
            payload["daemon_epoch"] = json!(ep);
        }
        if let Some(pv) = protocol_version.filter(|s| !s.is_empty()) {
            payload["protocol_version"] = json!(pv);
        }
        let resp = self
            .http
            .post(&url)
            .headers(headers)
            .json(&payload)
            .send()
            .await
            .map_err(|source| DaemonError::Unreachable {
                url: url.clone(),
                source,
            })?;
        let status = resp.status();
        let body_text = resp.text().await.unwrap_or_default();
        if !status.is_success() {
            let message = serde_json::from_str::<Value>(&body_text)
                .ok()
                .and_then(|v| {
                    v.get("error")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                })
                .unwrap_or_else(|| body_text.clone());
            return Err(DaemonError::HttpStatus {
                url,
                status,
                message,
            });
        }
        serde_json::from_str(&body_text).map_err(|err| DaemonError::BadResponse {
            url,
            reason: format!("invalid hermes/runtime response: {err}"),
        })
    }

    /// Вызывает инструмент Callega: сначала через `POST /mcp` (JSON-RPC proxy),
    /// при отсутствии `/mcp` у daemon — fallback на прямые REST-роуты (ТОЛЬКО для unbound-режима;
    /// при активном `binding_id` fallback на anonymous REST запрещён).
    /// Возвращает MCP-envelope результата тулa (`content`/`structuredContent`/`isError`).
    pub async fn call_tool(
        &self,
        name: &str,
        args: &Value,
        attribution: &Attribution,
    ) -> Result<Value, DaemonError> {
        if attribution.binding_id.is_some() {
            let has_token = attribution
                .token
                .as_deref()
                .map(str::trim)
                .is_some_and(|t| !t.is_empty());
            if !has_token {
                return Err(DaemonError::HttpStatus {
                    url: format!("{}/mcp", self.base_url),
                    status: StatusCode::UNAUTHORIZED,
                    message: "bound Hermes binding requires a Bearer token".to_string(),
                });
            }
        }
        let rpc = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": { "name": name, "arguments": args },
        });
        match self.post_mcp(&rpc, attribution).await {
            Ok(resp) => {
                if let Some(result) = resp.get("result") {
                    return Ok(result.clone());
                }
                if let Some(err) = resp.get("error") {
                    // JSON-RPC-ошибка daemon (unknown tool / invalid params / auth) —
                    // транслируем в tool-error envelope, чтобы LLM-клиент увидел isError.
                    let message = err
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("daemon returned a JSON-RPC error");
                    return Ok(tool_error_envelope(message));
                }
                Err(DaemonError::BadResponse {
                    url: self.base_url.clone(),
                    reason: "/mcp response has neither result nor error".into(),
                })
            }
            Err(DaemonError::McpUnsupported { url, status }) => {
                if attribution.binding_id.is_some() {
                    return Err(DaemonError::McpUnsupported { url, status });
                }
                crate::log_stderr(
                    "daemon /mcp endpoint unavailable, falling back to direct REST API",
                );
                self.call_tool_rest(name, args, attribution).await
            }
            Err(other) => Err(other),
        }
    }

    /// Прямой REST-вызов инструментов (fallback для daemon без `/mcp`).
    async fn call_tool_rest(
        &self,
        name: &str,
        args: &Value,
        attribution: &Attribution,
    ) -> Result<Value, DaemonError> {
        use crate::tools::validate_arguments;
        if let Err(msg) = validate_arguments(name, args) {
            return Ok(tool_error_envelope(msg));
        }
        let mid = || {
            args.get("meeting_id")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or_default()
                .to_string()
        };
        let (method, path, body): (&'static str, String, Option<&Value>) = match name {
            "callega_farm_list" => ("GET", "/api/v1/farm".to_string(), None),
            "callega_join" => ("POST", "/api/v1/meetings/join".to_string(), Some(args)),
            "callega_status" => {
                let id = encode_path_segment(&mid());
                ("GET", format!("/api/v1/meetings/{id}"), None)
            }
            "callega_transcript" => {
                let id = encode_path_segment(&mid());
                ("GET", format!("/api/v1/meetings/{id}/transcript"), None)
            }
            "callega_screens" => {
                let id = encode_path_segment(&mid());
                ("GET", format!("/api/v1/meetings/{id}/screens"), None)
            }
            "callega_say" => {
                let id = encode_path_segment(&mid());
                ("POST", format!("/api/v1/meetings/{id}/say"), Some(args))
            }
            "callega_dialogue" => {
                let id = encode_path_segment(&mid());
                ("POST", format!("/api/v1/meetings/{id}/dialogue"), Some(args))
            }
            "callega_summary" => {
                let id = encode_path_segment(&mid());
                let regenerate = args
                    .get("regenerate")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let method = if regenerate { "POST" } else { "GET" };
                (method, format!("/api/v1/meetings/{id}/summary"), None)
            }
            "callega_leave" => {
                let id = encode_path_segment(&mid());
                ("POST", format!("/api/v1/meetings/{id}/leave"), Some(args))
            }
            other => return Ok(tool_error_envelope(format!("Unknown tool: {other}"))),
        };
        let url = format!("{}{}", self.base_url, path);
        let mut headers = reqwest::header::HeaderMap::new();
        attribution.apply_headers(&mut headers);
        let mut builder = if method == "GET" {
            self.http.get(&url)
        } else {
            self.http.post(&url).json(&body.cloned().unwrap_or_else(|| json!({})))
        };
        builder = builder.headers(headers);
        if method == "GET" {
            let mut query: Vec<(&str, String)> = Vec::new();
            if let Some(since_seq) = args.get("since_seq").and_then(Value::as_u64) {
                query.push(("since_seq", since_seq.to_string()));
            }
            if let Some(speaker) = args
                .get("speaker")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                query.push(("speaker", speaker.to_string()));
            }
            if let Some(limit) = args.get("limit").and_then(Value::as_u64) {
                query.push(("limit", limit.to_string()));
            }
            if !query.is_empty() {
                builder = builder.query(&query);
            }
        }
        let resp = builder.send().await.map_err(|source| {
            DaemonError::Unreachable {
                url: url.clone(),
                source,
            }
        })?;
        let status = resp.status();
        let payload: Value = resp.json().await.unwrap_or(Value::Null);
        if !status.is_success() {
            let message = payload
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("daemon REST error")
                .to_string();
            return Ok(tool_error_envelope(format!("daemon REST {status}: {message}")));
        }
        Ok(tool_ok_envelope(payload))
    }
}

fn startup_timeout_secs() -> u64 {
    std::env::var(ENV_DAEMON_START_TIMEOUT_SECS)
        .ok()
        .and_then(|v| v.trim().parse().ok())
        .unwrap_or(DEFAULT_START_TIMEOUT_SECS)
}

fn daemon_exe_name() -> &'static str {
    if cfg!(windows) {
        "callega-daemon.exe"
    } else {
        "callega-daemon"
    }
}

/// Ищет бинарь daemon: `CALLEGA_DAEMON_BIN` → рядом с текущим exe.
fn resolve_daemon_binary() -> Option<PathBuf> {
    if let Some(env_bin) = std::env::var(ENV_DAEMON_BIN)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
    {
        let p = PathBuf::from(&env_bin);
        if p.is_file() {
            return Some(p);
        }
        crate::log_stderr(&format!(
            "CALLEGA_DAEMON_BIN points to a missing file: {env_bin}"
        ));
    }
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(std::path::Path::to_path_buf))?;
    let exe_dir = exe_dir.canonicalize().unwrap_or(exe_dir);
    let candidates = [
        Some(exe_dir.join(daemon_exe_name())),
        Some(exe_dir.join("callega-daemon")),
        exe_dir
            .parent()
            .map(|parent| parent.join(daemon_exe_name())),
        exe_dir
            .parent()
            .map(|parent| parent.join("callega-daemon")),
    ];
    candidates
        .into_iter()
        .flatten()
        .find(|p| p.is_file())
}

/// Поднимает daemon в фоне (detached, без окна, stdio в null),
/// пробрасывая порт из base URL через `CALLEGA_DAEMON_PORT`, если он нестандартный.
fn spawn_detached(bin: &std::path::Path, base_url: &str) -> Result<(), String> {
    let port = base_url
        .rsplit(':')
        .next()
        .and_then(|s| s.trim_end_matches('/').parse::<u16>().ok());
    let mut cmd = Command::new(bin);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Some(port) = port {
        // Не затираем явную настройку порта из окружения родителя.
        if std::env::var("CALLEGA_DAEMON_PORT").is_err() {
            cmd.env("CALLEGA_DAEMON_PORT", port.to_string());
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd.spawn().map(|_| ()).map_err(|err| err.to_string())
}

/// Минимальный percent-encoding для path-сегмента (meeting_id).
fn encode_path_segment(segment: &str) -> String {
    let mut out = String::with_capacity(segment.len());
    for byte in segment.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base_url_trims_trailing_slash() {
        let client = DaemonClient::new("http://127.0.0.1:47821/").unwrap();
        assert_eq!(client.base_url(), "http://127.0.0.1:47821");
    }

    #[test]
    fn encode_path_segment_encodes_unsafe_chars() {
        assert_eq!(encode_path_segment("mtg_abc-123"), "mtg_abc-123");
        assert_eq!(encode_path_segment("a b/c"), "a%20b%2Fc");
        assert_eq!(encode_path_segment("id?x=1&y"), "id%3Fx%3D1%26y");
    }

    #[tokio::test]
    async fn health_false_for_dead_port() {
        // Порт 1 на loopback — connection refused, мгновенный false.
        let client = DaemonClient::new("http://127.0.0.1:1").unwrap();
        assert!(!client.health().await);
    }
}
