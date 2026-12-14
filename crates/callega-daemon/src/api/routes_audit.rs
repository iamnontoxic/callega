//! REST-роуты Agent Audit Trail, Bearer-токенов и 1-click MCP snippets
//! для Hermes (`config.yaml`), Claude Desktop и Cursor.

use std::sync::Arc;

use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use axum::Json;
use callega_protocol::{AgentAuditEventType, Transport};
use serde::Deserialize;

use crate::api::ApiError;
use crate::db::AuditListFilter;
use crate::AppState;

#[derive(Debug, Deserialize, Default)]
pub struct AuditQuery {
    pub meeting_id: Option<String>,
    pub agent_session_id: Option<String>,
    pub event_type: Option<AgentAuditEventType>,
    #[serde(default)]
    pub limit: usize,
}

#[derive(Debug, Deserialize)]
pub struct CreateTokenBody {
    pub label: String,
    #[serde(default)]
    pub scopes: Vec<String>,
}

/// `GET /api/v1/audit`
pub async fn list_audit(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<AuditQuery>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = state.security.authenticate_request(&headers, Transport::RestUi)?;
    if !caller.has_scope("read") {
        return Err(ApiError::forbidden("missing scope: read"));
    }
    let entries = state.db.list_audit(&AuditListFilter {
        meeting_id: q.meeting_id,
        agent_session_id: q.agent_session_id,
        event_type: q.event_type,
        limit: q.limit,
    })?;
    Ok(Json(serde_json::json!({
        "count": entries.len(),
        "entries": entries,
    })))
}

/// `GET /api/v1/tokens`
pub async fn list_tokens(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = state.security.authenticate_request(&headers, Transport::RestUi)?;
    if !caller.has_scope("admin") {
        return Err(ApiError::forbidden("missing scope: admin"));
    }
    let tokens = state.security.list_tokens()?;
    Ok(Json(serde_json::json!({
        "count": tokens.len(),
        "tokens": tokens,
    })))
}

/// `POST /api/v1/tokens`
pub async fn create_token(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<CreateTokenBody>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = state.security.authenticate_request(&headers, Transport::RestUi)?;
    if !caller.has_scope("admin") {
        return Err(ApiError::forbidden("missing scope: admin"));
    }
    if body.label.trim().is_empty() {
        return Err(ApiError::bad_request("token label must not be empty"));
    }
    let created = state.security.create_token(body.label, body.scopes)?;
    Ok(Json(serde_json::to_value(created).unwrap_or_default()))
}

/// `DELETE /api/v1/tokens/{id}`
pub async fn revoke_token(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = state.security.authenticate_request(&headers, Transport::RestUi)?;
    if !caller.has_scope("admin") {
        return Err(ApiError::forbidden("missing scope: admin"));
    }
    let revoked = state.security.revoke_token(&id)?;
    if !revoked {
        return Err(ApiError::not_found(format!("token {id:?} not found or already revoked")));
    }
    Ok(Json(serde_json::json!({ "ok": true, "revoked_id": id })))
}

/// `GET /api/v1/mcp/snippets` — 1-click MCP конфиги (без секретов, с плейсхолдером токена).
pub async fn mcp_snippets(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = state.security.authenticate_request(&headers, Transport::RestUi)?;
    if !caller.has_scope("read") {
        return Err(ApiError::forbidden("missing scope: read"));
    }
    let port = state.security.daemon_port();
    let mcp_url = format!("http://127.0.0.1:{port}/mcp");

    let hermes_yaml = format!(
        "mcp_servers:
  callega:
    url: {mcp_url}
    headers:
      Authorization: \"Bearer ${{CALLEGA_MCP_TOKEN}}\"
      X-Callega-Agent-Name: hermes-agent
"
    );

    let claude_desktop_json = serde_json::json!({
        "mcpServers": {
            "callega": {
                "command": "callega-mcp",
                "args": ["--transport", "stdio"],
                "env": {
                    "CALLEGA_DAEMON_URL": format!("http://127.0.0.1:{port}")
                }
            }
        }
    });

    let cursor_json = serde_json::json!({
        "mcpServers": {
            "callega": {
                "url": mcp_url,
                "headers": {
                    "Authorization": "Bearer ${CALLEGA_MCP_TOKEN}",
                    "X-Callega-Agent-Name": "cursor"
                }
            }
        }
    });

    Ok(Json(serde_json::json!({
        "mcp_http_url": mcp_url,
        "hermes": {
            "target_file": "~/.hermes/config.yaml",
            "format": "yaml",
            "snippet": hermes_yaml
        },
        "claude_desktop": {
            "target_file": "%APPDATA%/Claude/claude_desktop_config.json",
            "format": "json",
            "snippet": serde_json::to_string_pretty(&claude_desktop_json).unwrap_or_default(),
            "config": claude_desktop_json
        },
        "cursor": {
            "target_file": ".cursor/mcp.json",
            "format": "json",
            "snippet": serde_json::to_string_pretty(&cursor_json).unwrap_or_default(),
            "config": cursor_json
        }
    })))
}
