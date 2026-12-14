//! REST-роуты 1-click интеграции с Hermes Agent:
//! * `GET /api/v1/hermes/status` — локальный discovery Hermes CLI + список привязок
//! * `GET /api/v1/hermes/bindings?bot_profile_id=...`
//! * `GET /api/v1/hermes/bindings/{id}`
//! * `POST /api/v1/hermes/bindings` — 1-click подключение (или pending-фаза broker)
//! * `POST /api/v1/hermes/bindings/{id}/commit`
//! * `POST /api/v1/hermes/bindings/{id}/probe-result`
//! * `DELETE /api/v1/hermes/bindings/{id}` — отзыв доступа и очистка записи Hermes
//! * `POST /api/v1/hermes/runtime` — подтверждённый MCP handshake/heartbeat от `callega-mcp`

use std::sync::Arc;

use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::Json;
use callega_protocol::{HermesTarget, Transport};
use serde::Deserialize;
use uuid::Uuid;

use crate::api::ApiError;
use crate::hermes_bindings::HermesRuntimePhase;
use crate::AppState;

#[derive(Debug, Deserialize, Default)]
pub struct BindingsQuery {
    pub bot_profile_id: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct CreateBindingBody {
    pub callega_profile_id: String,
    #[serde(default)]
    pub target: Option<HermesTarget>,
    #[serde(default)]
    pub operation_id: Option<String>,
    #[serde(default)]
    pub requested_scopes: Vec<String>,
    /// Если `true` — выполнить только фазу 1 (broker two-phase `pending`);
    /// по умолчанию `false` — выполнить 1-click подключение (`config set` + readback + commit).
    #[serde(default)]
    pub pending_only: bool,
}

#[derive(Debug, Deserialize)]
pub struct CommitBindingBody {
    pub operation_id: String,
    pub server_name: String,
    pub expected_config_digest: String,
}

#[derive(Debug, Deserialize)]
pub struct ProbeResultBody {
    pub ok: bool,
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct RuntimeHeartbeatBody {
    pub binding_id: String,
    pub mcp_instance_id: String,
    pub phase: HermesRuntimePhase,
    #[serde(default)]
    pub daemon_epoch: Option<String>,
    #[serde(default)]
    pub protocol_version: Option<String>,
}

/// `GET /api/v1/hermes/status` — статус локального Hermes CLI, доступные профили и привязки.
pub async fn hermes_status(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = state.security.authenticate_request(&headers, Transport::RestUi)?;
    if !caller.is_owner() {
        return Err(ApiError::forbidden("owner access required"));
    }
    let discovery = state.hermes.discover();
    let bindings = state.hermes.list_bindings(None)?;
    Ok(Json(serde_json::json!({
        "discovery": discovery,
        "daemon_epoch": state.event_bus.daemon_epoch(),
        "count": bindings.len(),
        "bindings": bindings,
    })))
}

/// `GET /api/v1/hermes/bindings?bot_profile_id=...`
pub async fn list_bindings(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<BindingsQuery>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = state.security.authenticate_request(&headers, Transport::RestUi)?;
    if !caller.is_owner() {
        return Err(ApiError::forbidden("owner access required"));
    }
    let bindings = state.hermes.list_bindings(q.bot_profile_id.as_deref())?;
    Ok(Json(serde_json::json!({
        "count": bindings.len(),
        "bindings": bindings,
    })))
}

/// `GET /api/v1/hermes/bindings/{id}`
pub async fn get_binding(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = state.security.authenticate_request(&headers, Transport::RestUi)?;
    if !caller.is_owner() {
        return Err(ApiError::forbidden("owner access required"));
    }
    let binding = state
        .hermes
        .get_binding(&id)?
        .ok_or_else(|| ApiError::not_found(format!("hermes binding {id:?} not found")))?;
    Ok(Json(serde_json::json!({ "binding": binding })))
}

/// `POST /api/v1/hermes/bindings` — 1-click привязка профиля Callega к Hermes Agent (owner/broker-only).
pub async fn create_binding(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<CreateBindingBody>,
) -> Result<(StatusCode, Json<serde_json::Value>), ApiError> {
    let caller = state.security.authenticate_request(&headers, Transport::RestUi)?;
    if !caller.is_owner() {
        return Err(ApiError::forbidden("owner/broker capability required"));
    }
    let target = body.target.unwrap_or_else(|| HermesTarget {
        install_id: "local_default".to_string(),
        hermes_profile_id: "default".to_string(),
        label: "Hermes (default)".to_string(),
    });
    let operation_id = body
        .operation_id
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("op_{}", Uuid::new_v4().simple()));

    let created = if body.pending_only {
        state.hermes.create_pending_binding(
            &body.callega_profile_id,
            target,
            &operation_id,
            &body.requested_scopes,
            &caller.attribution.agent_session_id,
        )?
    } else {
        state.hermes.connect_one_click(
            &body.callega_profile_id,
            target,
            &operation_id,
            &body.requested_scopes,
            &caller.attribution.agent_session_id,
        )?
    };
    Ok((StatusCode::CREATED, Json(serde_json::to_value(created).unwrap_or_default())))
}

/// `POST /api/v1/hermes/bindings/{id}/commit` — подтверждение записи конфига (`pending` -> `configured`).
pub async fn commit_binding(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<CommitBindingBody>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = state.security.authenticate_request(&headers, Transport::RestUi)?;
    if !caller.is_owner() {
        return Err(ApiError::forbidden("owner/broker capability required"));
    }
    let updated = state.hermes.commit_binding(
        &id,
        &body.operation_id,
        &body.server_name,
        &body.expected_config_digest,
        &caller.attribution.agent_session_id,
    )?;
    Ok(Json(serde_json::json!({ "binding": updated })))
}

/// `POST /api/v1/hermes/bindings/{id}/probe-result` — обновление диагностики (`last_checked_at`, не `connected`).
pub async fn probe_result(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<ProbeResultBody>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = state.security.authenticate_request(&headers, Transport::RestUi)?;
    if !caller.is_owner() {
        return Err(ApiError::forbidden("owner/broker capability required"));
    }
    let updated = state.hermes.record_probe_result(&id, body.ok, body.reason)?;
    Ok(Json(serde_json::json!({ "binding": updated })))
}

/// `DELETE /api/v1/hermes/bindings/{id}` — отзыв токена и очистка записи в Hermes CLI.
pub async fn revoke_binding(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = state.security.authenticate_request(&headers, Transport::RestUi)?;
    if !caller.is_owner() {
        return Err(ApiError::forbidden("owner/broker capability required"));
    }
    let revoked = state
        .hermes
        .revoke_binding(&id, &caller.attribution.agent_session_id)?;
    Ok(Json(serde_json::json!({ "binding": revoked })))
}

/// `POST /api/v1/hermes/runtime` — подтверждённый MCP handshake/heartbeat от `callega-mcp`.
/// Требует обязательный bound Bearer token (никогда не fallback на anonymous REST).
pub async fn hermes_runtime(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<RuntimeHeartbeatBody>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = state.security.authenticate_request(&headers, Transport::McpStdio)?;
    let Some(token) = caller.authenticated_token.as_ref() else {
        return Err(ApiError::new(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "bound Bearer token is required for /api/v1/hermes/runtime",
        ));
    };
    if let Some(ref req_epoch) = body.daemon_epoch {
        if !req_epoch.is_empty() && req_epoch != state.event_bus.daemon_epoch() {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "daemon_epoch_mismatch",
                "daemon restarted; re-run initialize -> tools/list",
            ));
        }
    }
    let resp = state.hermes.handle_runtime(
        &body.binding_id,
        &token.id,
        &body.mcp_instance_id,
        body.phase,
    )?;
    Ok(Json(serde_json::to_value(resp).unwrap_or_default()))
}
