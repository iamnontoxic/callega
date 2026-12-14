//! Диспетчер MCP JSON-RPC 2.0 для stdio-транспорта.
//!
//! Обрабатывает: `initialize`, `notifications/initialized`, `ping`,
//! `tools/list`, `tools/call` (прокси в `POST /mcp` daemon с fallback на REST),
//! `resources/list`, `resources/templates/list`, `resources/read`
//! (`meeting://<id>/transcript|screens|summary`), `prompts/list`, `prompts/get`.
//!
//! `handle_line` — ровно тот путь, который исполняет `main` для каждой строки
//! stdin; интеграционные тесты бьют в него же (in-process stdio).

use std::sync::Mutex;

use serde_json::{json, Value};

use crate::attribution::Attribution;
use crate::daemon_client::{DaemonClient, DaemonError, HermesRuntimeAck};
use crate::{prompts, resources, tools, PROTOCOL_VERSION, SERVER_NAME};

/// Код JSON-RPC-ошибки «daemon недоступен» (server-specific).
const ERR_DAEMON_UNAVAILABLE: i64 = -32050;

#[derive(Debug, Default, Clone)]
struct RuntimeSessionState {
    daemon_epoch: Option<String>,
    allowed_tools: Option<Vec<String>>,
    initialized: bool,
    connected: bool,
    ttl_ms: u64,
}

/// MCP-сервер Callega поверх stdio.
pub struct McpServer {
    daemon: DaemonClient,
    attribution: Mutex<Attribution>,
    mcp_instance_id: String,
    runtime_state: Mutex<RuntimeSessionState>,
}

impl McpServer {
    /// Из окружения: `CALLEGA_DAEMON_URL` + атрибуция из env.
    pub fn from_env() -> Result<Self, DaemonError> {
        Ok(Self::new(DaemonClient::from_env()?, Attribution::from_env()))
    }

    /// Из CLI-флагов (`--binding-id`, `--daemon-port`) и окружения.
    pub fn from_cli_and_env(
        binding_id: Option<String>,
        daemon_port: Option<u16>,
    ) -> Result<Self, DaemonError> {
        let daemon = match daemon_port {
            Some(port) => DaemonClient::new(format!("http://127.0.0.1:{port}"))?,
            None => DaemonClient::from_env()?,
        };
        let attr = match binding_id {
            Some(bid) => Attribution::from_env_with_binding(Some(bid)),
            None => Attribution::from_env(),
        };
        Ok(Self::new(daemon, attr))
    }

    /// С явным клиентом daemon и стартовой атрибуцией (для тестов).
    pub fn new(daemon: DaemonClient, attribution: Attribution) -> Self {
        Self {
            daemon,
            attribution: Mutex::new(attribution),
            mcp_instance_id: format!("mcp_{}", uuid::Uuid::new_v4().simple()),
            runtime_state: Mutex::new(RuntimeSessionState::default()),
        }
    }

    pub fn daemon(&self) -> &DaemonClient {
        &self.daemon
    }

    pub fn mcp_instance_id(&self) -> &str {
        &self.mcp_instance_id
    }

    pub fn is_bound(&self) -> bool {
        self.attribution.lock().unwrap().binding_id.is_some()
    }

    pub fn is_runtime_connected(&self) -> bool {
        self.runtime_state.lock().unwrap().connected
    }

    fn attribution(&self) -> Attribution {
        self.attribution.lock().unwrap().clone()
    }

    /// Отправляет heartbeat в `POST /api/v1/hermes/runtime` (каждые 10 с для bound-режима).
    pub async fn send_heartbeat(&self) -> Result<Option<HermesRuntimeAck>, DaemonError> {
        let attr = self.attribution();
        let Some(binding_id) = attr.binding_id.as_deref() else {
            return Ok(None);
        };
        let (connected, epoch) = {
            let st = self.runtime_state.lock().unwrap();
            (st.connected, st.daemon_epoch.clone())
        };
        if !connected {
            return Ok(None);
        }
        let ack = self
            .daemon
            .post_hermes_runtime(
                binding_id,
                &self.mcp_instance_id,
                "heartbeat",
                epoch.as_deref(),
                Some(PROTOCOL_VERSION),
                &attr,
            )
            .await?;
        {
            let mut st = self.runtime_state.lock().unwrap();
            st.daemon_epoch = Some(ack.daemon_epoch.clone());
            st.ttl_ms = ack.ttl_ms;
            st.allowed_tools = Some(ack.allowed_tools.clone());
        }
        Ok(Some(ack))
    }

    /// Сообщает daemon о закрытии stdio-процесса (`phase: "closed"`).
    pub async fn send_closed(&self) {
        let attr = self.attribution();
        let Some(binding_id) = attr.binding_id.as_deref() else {
            return;
        };
        let epoch = self.runtime_state.lock().unwrap().daemon_epoch.clone();
        let _ = self
            .daemon
            .post_hermes_runtime(
                binding_id,
                &self.mcp_instance_id,
                "closed",
                epoch.as_deref(),
                Some(PROTOCOL_VERSION),
                &attr,
            )
            .await;
        self.runtime_state.lock().unwrap().connected = false;
    }

    /// Калибровочный probe (`phase: "probe"`) — обновляет `last_checked_at`, не ставит `connected`.
    pub async fn send_probe(&self) -> Result<HermesRuntimeAck, DaemonError> {
        let attr = self.attribution();
        let binding_id = attr.binding_id.as_deref().ok_or_else(|| DaemonError::BadResponse {
            url: self.daemon.base_url().to_string(),
            reason: "--binding-id is required for --probe".to_string(),
        })?;
        self.daemon.ensure_daemon_running().await?;
        self.daemon
            .post_hermes_runtime(
                binding_id,
                &self.mcp_instance_id,
                "probe",
                None,
                Some(PROTOCOL_VERSION),
                &attr,
            )
            .await
    }

    /// Обрабатывает одну строку stdin (newline-delimited JSON-RPC).
    /// Возвращает `None` для нотификаций (ответ не нужен) и пустых строк.
    pub async fn handle_line(&self, line: &str) -> Option<String> {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            return None;
        }
        let request: Value = match serde_json::from_str(trimmed) {
            Ok(value) => value,
            Err(err) => {
                return Some(serialize(&error_response(
                    None,
                    -32700,
                    &format!("Parse error: {err}"),
                    None,
                )))
            }
        };
        self.handle_request(request)
            .await
            .map(|resp| serialize(&resp))
    }

    /// Диспетчер одного JSON-RPC запроса/нотификации.
    pub async fn handle_request(&self, request: Value) -> Option<Value> {
        if !request.is_object() {
            let id = request.get("id").cloned();
            return id.map(|id| {
                error_response(Some(id), -32600, "Invalid Request: expected a JSON-RPC 2.0 object", None)
            });
        }
        let jsonrpc = request
            .get("jsonrpc")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let id = request.get("id").cloned();
        let Some(method) = request.get("method").and_then(Value::as_str) else {
            return id.map(|id| {
                error_response(Some(id), -32600, "Invalid Request: missing 'method'", None)
            });
        };
        if jsonrpc != "2.0" {
            return id.map(|id| {
                error_response(Some(id), -32600, "Invalid Request: jsonrpc must be '2.0'", None)
            });
        }
        let params = request.get("params").cloned().unwrap_or_else(|| json!({}));

        match method {
            "initialize" => Some(self.handle_initialize(id, params).await),
            "notifications/initialized" => None,
            "ping" => Some(ok_response(id, json!({}))),
            "tools/list" => Some(self.handle_tools_list(id).await),
            "tools/call" => Some(self.handle_tools_call(id, params).await),
            "resources/list" => Some(ok_response(id, self.handle_resources_list().await)),
            "resources/templates/list" => Some(ok_response(id, resources::templates_list())),
            "resources/read" => Some(self.handle_resources_read(id, params).await),
            "prompts/list" => Some(ok_response(id, prompts::list())),
            "prompts/get" => Some(self.handle_prompts_get(id, &params)),
            _ if id.is_none() => {
                // Неизвестная нотификация — по JSON-RPC молчим.
                crate::log_stderr_debug(&format!("ignoring unknown notification: {method}"));
                None
            }
            _ => Some(error_response(
                id,
                -32601,
                &format!("Method not found: {method}"),
                None,
            )),
        }
    }

    /// `initialize`: запоминает `clientInfo.name/version` для атрибуции.
    /// Для bound-привязки Hermes подтверждает `phase: "initialized"` через `POST /api/v1/hermes/runtime`.
    async fn handle_initialize(&self, id: Option<Value>, params: Value) -> Value {
        {
            let mut attribution = self.attribution.lock().unwrap();
            attribution.apply_initialize(&params);
            crate::log_stderr_debug(&format!(
                "initialized client: {}",
                attribution.effective_agent_name()
            ));
        }
        let attr = self.attribution();
        if let Some(binding_id) = attr.binding_id.as_deref() {
            if let Err(err) = self.daemon.ensure_daemon_running().await {
                return error_response(
                    id,
                    ERR_DAEMON_UNAVAILABLE,
                    &format!("callega daemon unavailable during bound initialize: {err}"),
                    None,
                );
            }
            match self
                .daemon
                .post_hermes_runtime(
                    binding_id,
                    &self.mcp_instance_id,
                    "initialized",
                    None,
                    Some(PROTOCOL_VERSION),
                    &attr,
                )
                .await
            {
                Ok(ack) => {
                    let mut st = self.runtime_state.lock().unwrap();
                    st.daemon_epoch = Some(ack.daemon_epoch);
                    st.ttl_ms = ack.ttl_ms;
                    st.allowed_tools = Some(ack.allowed_tools);
                    st.initialized = true;
                }
                Err(err) => {
                    return error_response(
                        id,
                        ERR_DAEMON_UNAVAILABLE,
                        &format!("hermes binding initialize rejected: {err}"),
                        None,
                    );
                }
            }
        }
        ok_response(
            id,
            json!({
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {
                    "tools": { "listChanged": false },
                    "resources": { "subscribe": false, "listChanged": false },
                    "prompts": { "listChanged": false }
                },
                "serverInfo": {
                    "name": SERVER_NAME,
                    "version": env!("CARGO_PKG_VERSION")
                },
                "instructions": "Callega MCP server: join Google Meet / Yandex Telemost meetings, read \
                transcripts, screen-share digests and summaries, speak and run live voice dialogue. \
                Every per-meeting tool requires an explicit meeting_id — call callega_farm_list \
                first to discover active meetings. Resources: meeting://<id>/transcript|screens|summary."
            }),
        )
    }

    /// `tools/list`: для unbound-режима отдаёт локальный список; для bound Hermes-привязки
    /// обязан подтвердить `tools_listed` в daemon (переход в `connected`) и отфильтровать
    /// инструменты строго по `allowed_tools` из daemon.
    async fn handle_tools_list(&self, id: Option<Value>) -> Value {
        let attr = self.attribution();
        let Some(binding_id) = attr.binding_id.as_deref() else {
            return ok_response(id, json!({ "tools": tools::schema() }));
        };
        if let Err(err) = self.daemon.ensure_daemon_running().await {
            return error_response(
                id,
                ERR_DAEMON_UNAVAILABLE,
                &format!("callega daemon unavailable during tools/list: {err}"),
                None,
            );
        }
        let epoch = self.runtime_state.lock().unwrap().daemon_epoch.clone();
        let first_try = self
            .daemon
            .post_hermes_runtime(
                binding_id,
                &self.mcp_instance_id,
                "tools_listed",
                epoch.as_deref(),
                Some(PROTOCOL_VERSION),
                &attr,
            )
            .await;

        let ack = match first_try {
            Ok(ack) => ack,
            Err(DaemonError::HttpStatus { status, .. })
                if status == reqwest::StatusCode::CONFLICT =>
            {
                // Daemon перезапустился (daemon_epoch сменился) — повторяем initialize -> tools_listed.
                match self
                    .daemon
                    .post_hermes_runtime(
                        binding_id,
                        &self.mcp_instance_id,
                        "initialized",
                        None,
                        Some(PROTOCOL_VERSION),
                        &attr,
                    )
                    .await
                {
                    Ok(init_ack) => match self
                        .daemon
                        .post_hermes_runtime(
                            binding_id,
                            &self.mcp_instance_id,
                            "tools_listed",
                            Some(&init_ack.daemon_epoch),
                            Some(PROTOCOL_VERSION),
                            &attr,
                        )
                        .await
                    {
                        Ok(ack) => ack,
                        Err(err) => {
                            return error_response(
                                id,
                                ERR_DAEMON_UNAVAILABLE,
                                &format!("hermes binding tools_listed failed: {err}"),
                                None,
                            );
                        }
                    },
                    Err(err) => {
                        return error_response(
                            id,
                            ERR_DAEMON_UNAVAILABLE,
                            &format!("hermes binding re-initialize failed: {err}"),
                            None,
                        );
                    }
                }
            }
            Err(err) => {
                return error_response(
                    id,
                    ERR_DAEMON_UNAVAILABLE,
                    &format!("hermes binding tools_listed rejected: {err}"),
                    None,
                );
            }
        };

        {
            let mut st = self.runtime_state.lock().unwrap();
            st.daemon_epoch = Some(ack.daemon_epoch.clone());
            st.ttl_ms = ack.ttl_ms;
            st.allowed_tools = Some(ack.allowed_tools.clone());
            st.initialized = true;
            st.connected = ack.status == "connected";
        }
        let allowed = ack.allowed_tools;
        let filtered: Vec<Value> = tools::schema()
            .into_iter()
            .filter(|t| {
                t.get("name")
                    .and_then(Value::as_str)
                    .is_some_and(|name| allowed.iter().any(|a| a == name))
            })
            .collect();
        ok_response(id, json!({ "tools": filtered }))
    }

    /// `tools/call`: локальная валидация → ensure daemon → прокси в daemon.
    async fn handle_tools_call(&self, id: Option<Value>, params: Value) -> Value {
        let Some(name) = params
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return error_response(id, -32602, "Invalid params: missing tool 'name'", None);
        };
        let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
        if !args.is_object() {
            return error_response(
                id,
                -32602,
                "Invalid params: 'arguments' must be an object",
                None,
            );
        }
        if !tools::is_known_tool(name) {
            return error_response(id, -32602, &format!("Unknown tool: {name}"), None);
        }
        // Жёсткое локальное требование явного meeting_id — до любого похода в daemon.
        if let Err(message) = tools::validate_arguments(name, &args) {
            return ok_response(id, tools::tool_error_envelope(message));
        }

        let attribution = self.attribution();
        if let Err(err) = self.daemon.ensure_daemon_running().await {
            return error_response(
                id,
                ERR_DAEMON_UNAVAILABLE,
                &format!("callega daemon unavailable: {err}"),
                None,
            );
        }
        match self.daemon.call_tool(name, &args, &attribution).await {
            Ok(result) => ok_response(id, result),
            Err(err) => error_response(
                id,
                ERR_DAEMON_UNAVAILABLE,
                &format!("callega daemon call failed: {err}"),
                None,
            ),
        }
    }

    /// `resources/list`: ресурсы всех активных встреч (graceful empty если daemon недоступен).
    async fn handle_resources_list(&self) -> Value {
        let attribution = self.attribution();
        let farm = match self.daemon.ensure_daemon_running().await {
            Ok(()) => self.daemon.call_tool("callega_farm_list", &json!({}), &attribution).await,
            Err(err) => Err(err),
        };
        let farm = match farm {
            Ok(result) => result,
            Err(err) => {
                crate::log_stderr(&format!("resources/list: daemon unavailable: {err}"));
                return json!({ "resources": [] });
            }
        };
        let meeting_ids = resources::meeting_ids_from_farm_result(&farm);
        let mut all: Vec<Value> = Vec::new();
        for meeting_id in &meeting_ids {
            all.extend(resources::resources_for_meeting(meeting_id));
        }
        json!({ "resources": all })
    }

    /// `resources/read`: `meeting://<id>/transcript|screens|summary`.
    async fn handle_resources_read(&self, id: Option<Value>, params: Value) -> Value {
        let Some(uri) = params
            .get("uri")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return error_response(id, -32602, "Invalid params: missing resource 'uri'", None);
        };
        let Some((meeting_id, kind)) = resources::parse_meeting_uri(uri) else {
            return error_response(
                id,
                -32602,
                &format!(
                    "Invalid resource URI '{uri}': expected meeting://<meeting_id>/transcript|screens|summary"
                ),
                None,
            );
        };
        let attribution = self.attribution();
        if let Err(err) = self.daemon.ensure_daemon_running().await {
            return error_response(
                id,
                ERR_DAEMON_UNAVAILABLE,
                &format!("callega daemon unavailable: {err}"),
                None,
            );
        }
        let args = json!({ "meeting_id": meeting_id });
        let tool = kind.tool_name();
        match self.daemon.call_tool(tool, &args, &attribution).await {
            Ok(result) => {
                let payload = result
                    .get("structuredContent")
                    .cloned()
                    .unwrap_or(result);
                let text = serde_json::to_string_pretty(&payload)
                    .unwrap_or_else(|_| "{}".to_string());
                ok_response(
                    id,
                    json!({
                        "contents": [
                            {
                                "uri": uri,
                                "mimeType": "application/json",
                                "text": text,
                            }
                        ]
                    }),
                )
            }
            Err(err) => error_response(
                id,
                ERR_DAEMON_UNAVAILABLE,
                &format!("callega daemon resource read failed: {err}"),
                None,
            ),
        }
    }

    /// `prompts/get`: статические промпты с явным meeting_id.
    fn handle_prompts_get(&self, id: Option<Value>, params: &Value) -> Value {
        match prompts::get(params) {
            Ok(result) => ok_response(id, result),
            Err(message) => {
                error_response(id, -32602, &format!("Invalid params: {message}"), None)
            }
        }
    }
}

fn serialize(response: &Value) -> String {
    serde_json::to_string(response).unwrap_or_else(|_| {
        "{\"jsonrpc\":\"2.0\",\"id\":null,\"error\":{\"code\":-32603,\"message\":\"Internal error\"}}"
            .to_string()
    })
}

fn ok_response(id: Option<Value>, result: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id.unwrap_or(Value::Null),
        "result": result,
    })
}

fn error_response(id: Option<Value>, code: i64, message: &str, data: Option<Value>) -> Value {
    let mut error = json!({ "code": code, "message": message });
    if let Some(data) = data {
        error["data"] = data;
    }
    json!({
        "jsonrpc": "2.0",
        "id": id.unwrap_or(Value::Null),
        "error": error,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Сервер с daemon-клиентом на мёртвый порт — для методов, не ходящих в daemon.
    fn offline_server() -> McpServer {
        McpServer::new(
            DaemonClient::new("http://127.0.0.1:1").unwrap(),
            Attribution::default(),
        )
    }

    #[tokio::test]
    async fn parse_error_returns_32700() {
        let server = offline_server();
        let resp = server.handle_line("this is not json").await.unwrap();
        let v: Value = serde_json::from_str(&resp).unwrap();
        assert_eq!(v["error"]["code"], json!(-32700));
        assert!(v["id"].is_null());
    }

    #[tokio::test]
    async fn invalid_jsonrpc_version_rejected() {
        let server = offline_server();
        let resp = server
            .handle_line(r#"{"jsonrpc":"1.0","id":7,"method":"ping"}"#)
            .await
            .unwrap();
        let v: Value = serde_json::from_str(&resp).unwrap();
        assert_eq!(v["error"]["code"], json!(-32600));
        assert_eq!(v["id"], json!(7));
    }

    #[tokio::test]
    async fn unknown_method_returns_32601_and_notifications_are_silent() {
        let server = offline_server();
        let resp = server
            .handle_line(r#"{"jsonrpc":"2.0","id":"abc","method":"no/such"}"#)
            .await
            .unwrap();
        let v: Value = serde_json::from_str(&resp).unwrap();
        assert_eq!(v["error"]["code"], json!(-32601));
        assert_eq!(v["id"], json!("abc"));

        assert!(server
            .handle_line(r#"{"jsonrpc":"2.0","method":"no/such"}"#)
            .await
            .is_none());
        // notifications/initialized и пустые строки — тоже молчание.
        assert!(server
            .handle_line(r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#)
            .await
            .is_none());
        assert!(server.handle_line("   ").await.is_none());
    }

    #[tokio::test]
    async fn ping_returns_empty_result() {
        let server = offline_server();
        let resp = server.handle_line(r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#).await.unwrap();
        let v: Value = serde_json::from_str(&resp).unwrap();
        assert_eq!(v["id"], json!(1));
        assert_eq!(v["result"], json!({}));
        assert!(v.get("error").is_none());
    }

    #[tokio::test]
    async fn initialize_advertises_capabilities_and_remember_client() {
        let server = offline_server();
        let resp = server
            .handle_line(
                r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"clientInfo":{"name":"hermes-agent","version":"5.3"}}}"#,
            )
            .await
            .unwrap();
        let v: Value = serde_json::from_str(&resp).unwrap();
        assert_eq!(v["result"]["protocolVersion"], json!(PROTOCOL_VERSION));
        assert_eq!(v["result"]["serverInfo"]["name"], json!(SERVER_NAME));
        for cap in ["tools", "resources", "prompts"] {
            assert!(
                v["result"]["capabilities"][cap].is_object(),
                "missing capability {cap}"
            );
        }
        assert_eq!(server.attribution().effective_agent_name(), "hermes-agent");
        assert_eq!(server.attribution().client_version.as_deref(), Some("5.3"));
    }
}
