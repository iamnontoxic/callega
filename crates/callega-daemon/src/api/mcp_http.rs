//! Встроенный Streamable HTTP JSON-RPC 2.0 MCP-эндпоинт (`POST /mcp`).
//!
//! Поддерживает 9 инструментов Bot Farm:
//! `callega_join`, `callega_status`, `callega_farm_list`, `callega_transcript`,
//! `callega_screens`, `callega_say`, `callega_dialogue`, `callega_summary`, `callega_leave`.
//!
//! Ключевые инварианты безопасности (аудит GPT-6.2):
//! * **Строгий явный `meeting_id`**: ни один инструмент не подставляет «последнюю»
//!   встречу при пропущенном или пустом `meeting_id`.
//! * **Полный Agent Audit Trail**: каждый вызов `tools/call` записывается в `agent_audit`
//!   с санитизированными аргументами и результатом (`ok` / `error` / `denied`).

use std::sync::Arc;
use std::time::Instant;

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use callega_protocol::{AgentAuditEventType, AuditResultStatus, Transport};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::hermes_bindings::HermesBindingManager;
use crate::security::{CallerContext, SecurityError};
use crate::supervisor::{DialogueControlRequest, JoinMeetingRequest};
use crate::AppState;

const MCP_PROTOCOL_VERSION: &str = "2025-03-26";

#[derive(Debug, Deserialize)]
pub struct JsonRpcRequest {
    pub jsonrpc: String,
    #[serde(default)]
    pub id: Option<Value>,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Debug, Serialize)]
pub struct JsonRpcResponse {
    pub jsonrpc: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<JsonRpcError>,
}

#[derive(Debug, Serialize)]
pub struct JsonRpcError {
    pub code: i64,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

impl JsonRpcResponse {
    fn ok(id: Option<Value>, result: Value) -> Self {
        Self {
            jsonrpc: "2.0",
            id,
            result: Some(result),
            error: None,
        }
    }

    fn err(id: Option<Value>, code: i64, message: impl Into<String>, data: Option<Value>) -> Self {
        Self {
            jsonrpc: "2.0",
            id,
            result: None,
            error: Some(JsonRpcError {
                code,
                message: message.into(),
                data,
            }),
        }
    }
}

/// `POST /mcp` — Streamable HTTP JSON-RPC 2.0 MCP endpoint.
pub async fn handle_mcp_post(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<JsonRpcRequest>,
) -> Response {
    let caller = match state
        .security
        .authenticate_request(&headers, Transport::McpHttp)
    {
        Ok(c) => c,
        Err(SecurityError::Unauthorized) => {
            return (
                StatusCode::UNAUTHORIZED,
                Json(JsonRpcResponse::err(
                    req.id,
                    -32001,
                    "unauthorized: valid Bearer token required",
                    None,
                )),
            )
                .into_response();
        }
        Err(err) => {
            return (
                StatusCode::FORBIDDEN,
                Json(JsonRpcResponse::err(req.id, -32003, err.to_string(), None)),
            )
                .into_response();
        }
    };

    if req.jsonrpc != "2.0" {
        return (
            StatusCode::BAD_REQUEST,
            Json(JsonRpcResponse::err(
                req.id,
                -32600,
                "Invalid Request: jsonrpc must be '2.0'",
                None,
            )),
        )
            .into_response();
    }

    let response = match req.method.as_str() {
        "initialize" => JsonRpcResponse::ok(
            req.id,
            json!({
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "capabilities": {
                    "tools": { "listChanged": false }
                },
                "serverInfo": {
                    "name": "callega-daemon",
                    "version": env!("CARGO_PKG_VERSION")
                }
            }),
        ),
        "notifications/initialized" => {
            return StatusCode::ACCEPTED.into_response();
        }
        "ping" => JsonRpcResponse::ok(req.id, json!({})),
        "tools/list" => {
            let tools = if let Some(binding) = caller.bound_binding() {
                if let Ok(Some(profile)) = state.db.get_bot_profile(&binding.callega_profile_id) {
                    let allowed = HermesBindingManager::allowed_tools_for(&binding.scopes, &profile);
                    mcp_tools_schema()
                        .into_iter()
                        .filter(|t| {
                            t.get("name")
                                .and_then(Value::as_str)
                                .map(|n| allowed.iter().any(|a| a == n))
                                .unwrap_or(false)
                        })
                        .collect()
                } else {
                    Vec::new()
                }
            } else {
                mcp_tools_schema()
            };
            JsonRpcResponse::ok(req.id, json!({ "tools": tools }))
        }
        "tools/call" => handle_tools_call(&state, &caller, req.id, req.params).await,
        other => JsonRpcResponse::err(
            req.id,
            -32601,
            format!("Method not found: {other}"),
            None,
        ),
    };

    (StatusCode::OK, Json(response)).into_response()
}

async fn handle_tools_call(
    state: &Arc<AppState>,
    caller: &CallerContext,
    id: Option<Value>,
    params: Value,
) -> JsonRpcResponse {
    let start = Instant::now();
    let Some(name) = params.get("name").and_then(Value::as_str) else {
        return JsonRpcResponse::err(id, -32602, "Invalid params: missing tool 'name'", None);
    };
    let args = params
        .get("arguments")
        .cloned()
        .unwrap_or_else(|| json!({}));

    // Проверяем требуемый скоуп токена и CE Sandbox allowlist до исполнения.
    let is_bound = caller.bound_binding().is_some();
    let required_scope = match name {
        "callega_join" | "callega_leave" => "join",
        "callega_say" | "callega_dialogue" => "speak",
        "callega_screens" if is_bound => "screen",
        "callega_summary" if is_bound => "summary",
        "callega_status" | "callega_farm_list" | "callega_transcript" | "callega_screens"
        | "callega_summary" => "read",
        _ => "read",
    };

    let audit_meeting_id = args
        .get("meeting_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let audit_event_type = match name {
        "callega_say" => AgentAuditEventType::BotSpeak,
        "callega_dialogue" => AgentAuditEventType::DialogueToggle,
        "callega_summary" => AgentAuditEventType::ArtifactCreated,
        _ => AgentAuditEventType::ToolCall,
    };

    if !caller.has_scope(required_scope) {
        let msg = format!("access denied: token lacks required scope '{required_scope}' for {name}");
        state.security.record_audit(
            &caller.attribution.agent_session_id,
            audit_meeting_id,
            audit_event_type,
            name,
            &args,
            AuditResultStatus::Denied,
            Some(msg.clone()),
            Some(start.elapsed().as_millis() as u64),
        );
        return JsonRpcResponse::ok(id, mcp_tool_error_code("binding_scope_denied", msg));
    }

    // Для scoped Hermes binding пересекаем scope токена с CE Sandbox allowlist профиля.
    if let Some(binding) = caller.bound_binding() {
        let allowed_ok = state
            .db
            .get_bot_profile(&binding.callega_profile_id)
            .ok()
            .flatten()
            .map(|profile| {
                HermesBindingManager::allowed_tools_for(&binding.scopes, &profile)
                    .iter()
                    .any(|t| t == name)
            })
            .unwrap_or(false);
        if !allowed_ok {
            let msg = format!("access denied: tool '{name}' is not allowed by binding scope or CE sandbox policy");
            state.security.record_audit(
                &caller.attribution.agent_session_id,
                audit_meeting_id,
                audit_event_type,
                name,
                &args,
                AuditResultStatus::Denied,
                Some(msg.clone()),
                Some(start.elapsed().as_millis() as u64),
            );
            return JsonRpcResponse::ok(id, mcp_tool_error_code("binding_scope_denied", msg));
        }
    }

    let exec_result: Result<(Option<String>, Value), (Option<&'static str>, String)> = match name {
        "callega_join" => exec_callega_join(state, caller, &args).await,
        "callega_farm_list" => exec_callega_farm_list(state, caller).await,
        "callega_status" => exec_callega_status(state, caller, &args).await,
        "callega_transcript" => exec_callega_transcript(state, caller, &args).await,
        "callega_screens" => exec_callega_screens(state, caller, &args).await,
        "callega_say" => exec_callega_say(state, caller, &args).await,
        "callega_dialogue" => exec_callega_dialogue(state, caller, &args).await,
        "callega_summary" => exec_callega_summary(state, caller, &args).await,
        "callega_leave" => exec_callega_leave(state, caller, &args).await,
        unknown => {
            return JsonRpcResponse::err(id, -32602, format!("Unknown tool: {unknown}"), None);
        }
    };

    let latency = start.elapsed().as_millis() as u64;
    match exec_result {
        Ok((resolved_mid, payload)) => {
            state.security.record_audit(
                &caller.attribution.agent_session_id,
                resolved_mid.or(audit_meeting_id),
                audit_event_type,
                name,
                &args,
                AuditResultStatus::Ok,
                None,
                Some(latency),
            );
            JsonRpcResponse::ok(id, mcp_tool_ok(payload))
        }
        Err((err_code, err_msg)) => {
            state.security.record_audit(
                &caller.attribution.agent_session_id,
                audit_meeting_id,
                audit_event_type,
                name,
                &args,
                AuditResultStatus::Error,
                Some(err_msg.clone()),
                Some(latency),
            );
            JsonRpcResponse::ok(
                id,
                mcp_tool_error_code(err_code.unwrap_or("tool_error"), err_msg),
            )
        }
    }
}

type ToolExecResult = Result<(Option<String>, Value), (Option<&'static str>, String)>;

fn sup_err_to_tool(err: crate::supervisor::SupervisorError) -> (Option<&'static str>, String) {
    use crate::supervisor::SupervisorError;
    let code = match &err {
        SupervisorError::InvalidUrl(_) | SupervisorError::MissingMeetingId => "invalid_request",
        SupervisorError::MeetingNotFound(_) | SupervisorError::BotProfileNotFound(_) => "not_found",
        SupervisorError::MeetingNotActive(_) => "meeting_not_active",
        SupervisorError::DuplicateMeeting { .. } => "duplicate_meeting",
        SupervisorError::Floor(fe) => fe.code(),
        SupervisorError::VoiceConfigInvalid(_) => "validation_error",
        SupervisorError::RevisionConflict { .. } => "revision_conflict",
        SupervisorError::EmergencyMuted => "emergency_muted",
        SupervisorError::VoiceDisabled => "voice_disabled",
        SupervisorError::IncompatibleWorker(_) => "incompatible_worker",
        SupervisorError::WorkerAckTimeout(_) => "worker_ack_timeout",
        SupervisorError::CapacityLimit(_) => "capacity_limit",
        SupervisorError::Sandbox(_) => "sandbox_policy_violation",
        SupervisorError::Worker(_) => "worker_error",
        SupervisorError::Db(_) => "db_error",
    };
    (Some(code), err.to_string())
}

/// Строгое извлечение явного `meeting_id` — никакой автоподстановки последней встречи!
fn require_explicit_meeting_id(args: &Value) -> Result<String, (Option<&'static str>, String)> {
    let raw = args
        .get("meeting_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default();
    if raw.is_empty() {
        return Err((
            Some("invalid_request"),
            "explicit non-empty 'meeting_id' argument is required (Callega never guesses the latest meeting); call callega_farm_list first".to_string(),
        ));
    }
    Ok(raw.to_string())
}

async fn ensure_meeting_accessible(
    state: &Arc<AppState>,
    caller: &CallerContext,
    meeting_id: &str,
) -> Result<callega_protocol::MeetingSession, (Option<&'static str>, String)> {
    let session = state
        .supervisor
        .get_meeting(meeting_id)
        .await
        .map_err(sup_err_to_tool)?;
    if !caller.can_access_meeting(&session) {
        return Err((Some("not_found"), format!("meeting {meeting_id:?} not found")));
    }
    Ok(session)
}

async fn exec_callega_join(
    state: &Arc<AppState>,
    caller: &CallerContext,
    args: &Value,
) -> ToolExecResult {
    let mut req: JoinMeetingRequest = serde_json::from_value(args.clone())
        .map_err(|e| (Some("invalid_request"), format!("invalid callega_join arguments: {e}")))?;
    if let Some(binding) = caller.bound_binding() {
        if let Some(ref pid) = req.bot_profile_id {
            if pid != &binding.callega_profile_id {
                return Err((
                    Some("binding_scope_denied"),
                    "bot_profile_id does not match Hermes binding".to_string(),
                ));
            }
        }
        if req.force
            || req.auto_reply
            || req.use_saved_auth
            || req.guest_name.is_some()
            || req.dialogue_prompt.is_some()
            || req.activation_override.is_some()
            || req.virtual_camera_avatar.is_some()
        {
            return Err((
                Some("binding_scope_denied"),
                "scoped Hermes binding cannot override force, auto_reply, guest_name, use_saved_auth, virtual_camera_avatar, or dialogue_prompt".to_string(),
            ));
        }
        req.bot_profile_id = Some(binding.callega_profile_id.clone());
        req.hermes_binding_id = Some(binding.id.clone());
    }
    let session = state
        .supervisor
        .join_meeting(req, Some(caller.attribution.clone()))
        .await
        .map_err(sup_err_to_tool)?;
    let mid = session.id.clone();
    Ok((Some(mid), serde_json::to_value(session).unwrap_or_default()))
}

async fn exec_callega_farm_list(
    state: &Arc<AppState>,
    caller: &CallerContext,
) -> ToolExecResult {
    let mut bots = state.supervisor.farm_status().await;
    if let Some(binding) = caller.bound_binding() {
        let mut filtered = Vec::new();
        for bot in bots.drain(..) {
            if let Ok(sess) = state.supervisor.get_meeting(&bot.id).await {
                if sess.owner_binding_id.as_deref() == Some(binding.id.as_str())
                    && sess.bot_profile_id == binding.callega_profile_id
                {
                    filtered.push(bot);
                }
            }
        }
        bots = filtered;
    }
    Ok((
        None,
        json!({
            "active_count": bots.len(),
            "bots": bots,
        }),
    ))
}

async fn exec_callega_status(
    state: &Arc<AppState>,
    caller: &CallerContext,
    args: &Value,
) -> ToolExecResult {
    let meeting_id = require_explicit_meeting_id(args)?;
    let session = ensure_meeting_accessible(state, caller, &meeting_id).await?;
    let dialogue_state = state.supervisor.dialogue_state(&meeting_id).await;
    let voice = state.supervisor.get_voice_snapshot(&meeting_id).await.ok();
    Ok((
        Some(meeting_id),
        json!({
            "meeting": session,
            "dialogue_state": dialogue_state,
            "voice": voice,
        }),
    ))
}

async fn exec_callega_transcript(
    state: &Arc<AppState>,
    caller: &CallerContext,
    args: &Value,
) -> ToolExecResult {
    let meeting_id = require_explicit_meeting_id(args)?;
    let _ = ensure_meeting_accessible(state, caller, &meeting_id).await?;
    let since_seq = args.get("since_seq").and_then(Value::as_u64);
    let speaker = args.get("speaker").and_then(Value::as_str);
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(200) as usize;
    let utterances = state
        .db
        .list_utterances(&meeting_id, since_seq, speaker, limit)
        .map_err(|e| (Some("db_error"), e.to_string()))?;
    Ok((
        Some(meeting_id.clone()),
        json!({
            "meeting_id": meeting_id,
            "count": utterances.len(),
            "utterances": utterances,
        }),
    ))
}

async fn exec_callega_screens(
    state: &Arc<AppState>,
    caller: &CallerContext,
    args: &Value,
) -> ToolExecResult {
    let meeting_id = require_explicit_meeting_id(args)?;
    let _ = ensure_meeting_accessible(state, caller, &meeting_id).await?;
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(50) as usize;
    let screens = state
        .db
        .list_screen_frames(&meeting_id, limit)
        .map_err(|e| (Some("db_error"), e.to_string()))?;
    Ok((
        Some(meeting_id.clone()),
        json!({
            "meeting_id": meeting_id,
            "count": screens.len(),
            "screens": screens,
        }),
    ))
}

async fn exec_callega_say(
    state: &Arc<AppState>,
    caller: &CallerContext,
    args: &Value,
) -> ToolExecResult {
    let meeting_id = require_explicit_meeting_id(args)?;
    let _ = ensure_meeting_accessible(state, caller, &meeting_id).await?;
    let text = args
        .get("text")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    if text.trim().is_empty() {
        return Err((Some("invalid_request"), "non-empty 'text' argument is required".to_string()));
    }
    let voice = args
        .get("voice")
        .and_then(Value::as_str)
        .map(str::to_string);
    let wait_finish = args
        .get("wait_finish")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let idem_key = args.get("idempotency_key").and_then(Value::as_str);
    let request_id = state
        .supervisor
        .say_with_idempotency(
            &meeting_id,
            text,
            voice,
            wait_finish,
            Some(&caller.attribution.agent_session_id),
            idem_key,
        )
        .await
        .map_err(sup_err_to_tool)?;
    let phase = if wait_finish { "completed" } else { "started" };
    Ok((
        Some(meeting_id.clone()),
        json!({
            "ok": true,
            "meeting_id": meeting_id,
            "request_id": request_id,
            "phase": phase,
        }),
    ))
}

async fn exec_callega_dialogue(
    state: &Arc<AppState>,
    caller: &CallerContext,
    args: &Value,
) -> ToolExecResult {
    let meeting_id = require_explicit_meeting_id(args)?;
    let _ = ensure_meeting_accessible(state, caller, &meeting_id).await?;
    let enabled = args
        .get("enabled")
        .and_then(Value::as_bool)
        .ok_or_else(|| (Some("invalid_request"), "boolean 'enabled' argument is required".to_string()))?;
    let req = DialogueControlRequest {
        enabled,
        system_prompt: args
            .get("system_prompt")
            .and_then(Value::as_str)
            .map(str::to_string),
        voice: args
            .get("voice")
            .and_then(Value::as_str)
            .map(str::to_string),
        model: args
            .get("model")
            .and_then(Value::as_str)
            .map(str::to_string),
        standby: args.get("standby").and_then(Value::as_bool),
    };
    if caller.bound_binding().is_some()
        && (req.enabled || req.system_prompt.is_some() || req.voice.is_some() || req.model.is_some())
    {
        return Err((
            Some("binding_scope_denied"),
            "scoped Hermes binding can only pause dialogue (enabled=false)".to_string(),
        ));
    }
    let request_id = state
        .supervisor
        .set_dialogue(&meeting_id, req)
        .await
        .map_err(sup_err_to_tool)?;
    Ok((
        Some(meeting_id.clone()),
        json!({
            "ok": true,
            "meeting_id": meeting_id,
            "request_id": request_id,
        }),
    ))
}

async fn exec_callega_summary(
    state: &Arc<AppState>,
    caller: &CallerContext,
    args: &Value,
) -> ToolExecResult {
    let meeting_id = require_explicit_meeting_id(args)?;
    let _ = ensure_meeting_accessible(state, caller, &meeting_id).await?;
    let regenerate = args
        .get("regenerate")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let summary = if !regenerate {
        if let Some(existing) = state
            .db
            .get_summary(&meeting_id)
            .map_err(|e| (Some("db_error"), e.to_string()))?
        {
            existing
        } else {
            state
                .supervisor
                .generate_summary(&meeting_id)
                .await
                .map_err(sup_err_to_tool)?
        }
    } else {
        state
            .supervisor
            .generate_summary(&meeting_id)
            .await
            .map_err(sup_err_to_tool)?
    };
    Ok((
        Some(meeting_id),
        serde_json::to_value(summary).unwrap_or_default(),
    ))
}

async fn exec_callega_leave(
    state: &Arc<AppState>,
    caller: &CallerContext,
    args: &Value,
) -> ToolExecResult {
    let meeting_id = require_explicit_meeting_id(args)?;
    let _ = ensure_meeting_accessible(state, caller, &meeting_id).await?;
    let reason = args
        .get("reason")
        .and_then(Value::as_str)
        .map(str::to_string);
    let session = state
        .supervisor
        .leave_meeting(&meeting_id, reason)
        .await
        .map_err(sup_err_to_tool)?;
    Ok((
        Some(meeting_id),
        serde_json::to_value(session).unwrap_or_default(),
    ))
}

fn mcp_tool_ok(payload: Value) -> Value {
    let text = serde_json::to_string_pretty(&payload).unwrap_or_else(|_| "{}".to_string());
    json!({
        "content": [{
            "type": "text",
            "text": text,
        }],
        "structuredContent": payload,
        "isError": false,
    })
}

fn mcp_tool_error_code(code: &str, message: String) -> Value {
    json!({
        "content": [{
            "type": "text",
            "text": message,
        }],
        "structuredContent": {
            "code": code,
            "error": message,
        },
        "isError": true,
    })
}

/// Схемы 9 MCP-инструментов Callega для `tools/list`.
pub fn mcp_tools_schema() -> Vec<Value> {
    vec![
        json!({
            "name": "callega_join",
            "description": "Join a Google Meet or Yandex Telemost meeting by explicit allowlisted HTTPS URL.",
            "inputSchema": {
                "type": "object",
                "required": ["url"],
                "properties": {
                    "url": { "type": "string", "description": "Meeting URL (meet.google.com, telemost.yandex.ru, telemost.360.yandex.ru)" },
                    "bot_profile_id": { "type": "string" },
                    "guest_name": { "type": "string" },
                    "language": { "type": "string", "default": "ru" },
                    "force": { "type": "boolean", "default": false },
                    "auto_reply": { "type": "boolean", "default": false }
                }
            }
        }),
        json!({
            "name": "callega_farm_list",
            "description": "List all currently active bots across the Callega Bot Farm.",
            "inputSchema": { "type": "object", "properties": {} }
        }),
        json!({
            "name": "callega_status",
            "description": "Get detailed status for a specific meeting by explicit meeting_id.",
            "inputSchema": {
                "type": "object",
                "required": ["meeting_id"],
                "properties": {
                    "meeting_id": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "callega_transcript",
            "description": "Read transcript utterances for a specific meeting by explicit meeting_id.",
            "inputSchema": {
                "type": "object",
                "required": ["meeting_id"],
                "properties": {
                    "meeting_id": { "type": "string" },
                    "since_seq": { "type": "integer" },
                    "speaker": { "type": "string" },
                    "limit": { "type": "integer", "default": 200 }
                }
            }
        }),
        json!({
            "name": "callega_screens",
            "description": "List captured screen-share keyframes (Tier-1 digests) for a specific meeting.",
            "inputSchema": {
                "type": "object",
                "required": ["meeting_id"],
                "properties": {
                    "meeting_id": { "type": "string" },
                    "limit": { "type": "integer", "default": 50 }
                }
            }
        }),
        json!({
            "name": "callega_say",
            "description": "Speak text aloud via WebAudio micBus in a specific active meeting (explicit meeting_id required).",
            "inputSchema": {
                "type": "object",
                "required": ["meeting_id", "text"],
                "properties": {
                    "meeting_id": { "type": "string" },
                    "text": { "type": "string" },
                    "voice": { "type": "string" },
                    "wait_finish": { "type": "boolean", "default": false }
                }
            }
        }),
        json!({
            "name": "callega_dialogue",
            "description": "Enable, disable, or reconfigure live voice dialogue mode for a specific meeting.",
            "inputSchema": {
                "type": "object",
                "required": ["meeting_id", "enabled"],
                "properties": {
                    "meeting_id": { "type": "string" },
                    "enabled": { "type": "boolean" },
                    "system_prompt": { "type": "string" },
                    "voice": { "type": "string" },
                    "model": { "type": "string" },
                    "standby": { "type": "boolean" }
                }
            }
        }),
        json!({
            "name": "callega_summary",
            "description": "Get or generate the Proactive Summary and Action Plan for a specific meeting.",
            "inputSchema": {
                "type": "object",
                "required": ["meeting_id"],
                "properties": {
                    "meeting_id": { "type": "string" },
                    "regenerate": { "type": "boolean", "default": false }
                }
            }
        }),
        json!({
            "name": "callega_leave",
            "description": "Gracefully leave a specific meeting, finalize artifacts, and trigger summary generation.",
            "inputSchema": {
                "type": "object",
                "required": ["meeting_id"],
                "properties": {
                    "meeting_id": { "type": "string" },
                    "reason": { "type": "string" }
                }
            }
        }),
    ]
}
