//! Axum REST + WebSocket + встроенный `/mcp` Streamable HTTP JSON-RPC 2.0 API.

pub mod mcp_http;
mod remote;
pub mod routes_audit;
pub mod routes_bots;
pub mod routes_dictation;
pub mod routes_hermes;
pub mod routes_meetings;
pub mod routes_services;
pub mod routes_voice;
pub mod ws;

use std::sync::Arc;

use axum::extract::State;
use axum::http::StatusCode;
use axum::middleware;
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use callega_protocol::FieldValidationError;
use chrono::Utc;

use crate::db::DbError;
use crate::hermes_bindings::HermesError;
use crate::sandbox::SandboxError;
use crate::security::{origin_host_middleware, SecurityError};
use crate::services::ServiceError;
use crate::supervisor::SupervisorError;
use crate::AppState;

/// Единый тип HTTP-ошибки для REST-роутов.
#[derive(Debug)]
pub struct ApiError {
    pub status: StatusCode,
    pub code: &'static str,
    pub message: String,
    pub field_errors: Option<Vec<FieldValidationError>>,
}

impl ApiError {
    pub fn new(status: StatusCode, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status,
            code,
            message: message.into(),
            field_errors: None,
        }
    }

    pub fn bad_request(message: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, "bad_request", message)
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new(StatusCode::NOT_FOUND, "not_found", message)
    }

    pub fn forbidden(message: impl Into<String>) -> Self {
        Self::new(StatusCode::FORBIDDEN, "forbidden", message)
    }

    pub fn unprocessable(
        message: impl Into<String>,
        field_errors: Vec<FieldValidationError>,
    ) -> Self {
        Self {
            status: StatusCode::UNPROCESSABLE_ENTITY,
            code: "validation_error",
            message: message.into(),
            field_errors: Some(field_errors),
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let mut body = serde_json::json!({
            "error": self.message,
            "code": self.code,
        });
        if let Some(errs) = self.field_errors {
            body["field_errors"] = serde_json::to_value(errs).unwrap_or_default();
        }
        (self.status, Json(body)).into_response()
    }
}

impl From<DbError> for ApiError {
    fn from(err: DbError) -> Self {
        if let DbError::Sqlite(rusqlite::Error::SqliteFailure(code, Some(message))) = &err {
            if code.extended_code == rusqlite::ffi::SQLITE_CONSTRAINT_UNIQUE
                && message == "UNIQUE constraint failed: bot_profiles.name"
            {
                return Self::new(
                    StatusCode::CONFLICT,
                    "bot_name_conflict",
                    "Бот с таким именем/идентификатором уже существует",
                );
            }
        }
        Self::new(StatusCode::INTERNAL_SERVER_ERROR, "db_error", err.to_string())
    }
}

impl From<SandboxError> for ApiError {
    fn from(err: SandboxError) -> Self {
        match err {
            SandboxError::PolicyViolation(_) => {
                Self::new(StatusCode::FORBIDDEN, "sandbox_policy_violation", err.to_string())
            }
            SandboxError::InvalidBotId(_) | SandboxError::PathEscape(_) => {
                Self::new(StatusCode::BAD_REQUEST, "sandbox_path_rejected", err.to_string())
            }
            _ => Self::new(StatusCode::INTERNAL_SERVER_ERROR, "sandbox_error", err.to_string()),
        }
    }
}

impl From<SecurityError> for ApiError {
    fn from(err: SecurityError) -> Self {
        match err {
            SecurityError::Unauthorized => {
                Self::new(StatusCode::UNAUTHORIZED, "unauthorized", err.to_string())
            }
            SecurityError::ForbiddenScope(_) => {
                Self::new(StatusCode::FORBIDDEN, "forbidden_scope", err.to_string())
            }
            SecurityError::ForbiddenOrigin(_) | SecurityError::ForbiddenHost(_) => {
                Self::new(StatusCode::FORBIDDEN, "forbidden_origin_or_host", err.to_string())
            }
            SecurityError::Db(e) => e.into(),
        }
    }
}

impl From<ServiceError> for ApiError {
    fn from(err: ServiceError) -> Self {
        match err {
            ServiceError::UnknownModel => Self::bad_request(err.to_string()),
            ServiceError::SttBusy => Self::new(StatusCode::CONFLICT, "stt_busy", err.to_string()),
            _ => Self::new(StatusCode::INTERNAL_SERVER_ERROR, "service_error", err.to_string()),
        }
    }
}

impl From<crate::stt::SttError> for ApiError {
    fn from(err: crate::stt::SttError) -> Self {
        match err {
            crate::stt::SttError::Invalid(msg) => Self::bad_request(msg),
            crate::stt::SttError::Backend(msg) => Self::new(StatusCode::SERVICE_UNAVAILABLE, "stt_backend", msg),
        }
    }
}

impl From<HermesError> for ApiError {
    fn from(err: HermesError) -> Self {
        let code = err.code();
        let msg = err.to_string();
        match err {
            HermesError::ProfileNotFound(_) | HermesError::BindingNotFound(_) => {
                Self::new(StatusCode::NOT_FOUND, code, msg)
            }
            HermesError::InvalidScope(_) => Self::new(StatusCode::UNPROCESSABLE_ENTITY, code, msg),
            HermesError::StateConflict(_) => Self::new(StatusCode::CONFLICT, code, msg),
            HermesError::Unauthorized(_) => Self::new(StatusCode::UNAUTHORIZED, code, msg),
            HermesError::Cli(_) => Self::new(StatusCode::BAD_GATEWAY, code, msg),
            HermesError::Sandbox(se) => se.into(),
            HermesError::Security(se) => se.into(),
            HermesError::Db(de) => de.into(),
        }
    }
}

impl From<SupervisorError> for ApiError {
    fn from(err: SupervisorError) -> Self {
        match err {
            SupervisorError::InvalidUrl(_) | SupervisorError::MissingMeetingId => {
                Self::new(StatusCode::BAD_REQUEST, "invalid_request", err.to_string())
            }
            SupervisorError::MeetingNotFound(_) | SupervisorError::BotProfileNotFound(_) => {
                Self::new(StatusCode::NOT_FOUND, "not_found", err.to_string())
            }
            SupervisorError::MeetingNotActive(_) => {
                Self::new(StatusCode::CONFLICT, "meeting_not_active", err.to_string())
            }
            SupervisorError::DuplicateMeeting { .. } => {
                Self::new(StatusCode::CONFLICT, "duplicate_meeting", err.to_string())
            }
            SupervisorError::Floor(fe) => {
                let code = fe.code();
                Self::new(StatusCode::CONFLICT, code, fe.to_string())
            }
            SupervisorError::VoiceConfigInvalid(errs) => {
                Self::unprocessable("invalid voice_config", errs)
            }
            SupervisorError::RevisionConflict { .. } => {
                Self::new(StatusCode::CONFLICT, "revision_conflict", err.to_string())
            }
            SupervisorError::EmergencyMuted => {
                Self::new(StatusCode::CONFLICT, "emergency_muted", err.to_string())
            }
            SupervisorError::VoiceDisabled => {
                Self::new(StatusCode::FORBIDDEN, "voice_disabled", err.to_string())
            }
            SupervisorError::IncompatibleWorker(msg) => {
                Self::new(StatusCode::SERVICE_UNAVAILABLE, "incompatible_worker", msg)
            }
            SupervisorError::WorkerAckTimeout(msg) => {
                Self::new(StatusCode::GATEWAY_TIMEOUT, "worker_ack_timeout", msg)
            }
            SupervisorError::CapacityLimit(_) => {
                Self::new(StatusCode::TOO_MANY_REQUESTS, "capacity_limit", err.to_string())
            }
            SupervisorError::Sandbox(se) => se.into(),
            SupervisorError::Worker(msg) => Self::new(StatusCode::BAD_GATEWAY, "worker_error", msg),
            SupervisorError::Db(de) => de.into(),
        }
    }
}

/// Строит полный Axum `Router` для `callega-daemon`.
pub fn build_router(state: Arc<AppState>) -> Router {
    let routes = Router::new()
        // Health & Bot Farm
        .route("/health", get(health_handler))
        .route("/api/v1/health", get(health_handler))
        .route("/api/v1/farm", get(routes_meetings::farm_status))
        // Meetings & Search
        .route("/api/v1/meetings/join", post(routes_meetings::join_meeting))
        .route("/api/v1/meetings", get(routes_meetings::list_meetings))
        .route("/api/v1/meetings/{id}", get(routes_meetings::get_meeting))
        .route("/api/v1/meetings/{id}/leave", post(routes_meetings::leave_meeting))
        .route("/api/v1/meetings/{id}/say", post(routes_meetings::say_in_meeting))
        .route("/api/v1/meetings/{id}/dialogue", post(routes_meetings::set_dialogue))
        .route(
            "/api/v1/meetings/{id}/voice",
            get(routes_voice::get_meeting_voice).put(routes_voice::put_meeting_voice),
        )
        .route("/api/v1/meetings/{id}/voice/stop", post(routes_voice::voice_stop))
        .route(
            "/api/v1/meetings/{id}/voice/resume-output",
            post(routes_voice::voice_resume_output),
        )
        .route("/api/v1/meetings/{id}/screen-capture", post(routes_meetings::capture_screen))
        .route("/api/v1/meetings/{id}/transcript", get(routes_meetings::get_transcript))
        .route("/api/v1/meetings/{id}/screens", get(routes_meetings::get_screens))
        .route(
            "/api/v1/meetings/{id}/summary",
            post(routes_meetings::generate_summary).get(routes_meetings::get_summary),
        )
        .route("/api/v1/search", get(routes_meetings::search_transcripts))
        // Voice Mode v1 presets & defaults
        .route("/api/v1/voice/presets", get(routes_voice::get_voice_presets))
        .route(
            "/api/v1/voice/defaults",
            get(routes_voice::get_voice_defaults).put(routes_voice::put_voice_defaults),
        )
        // 1-click Hermes Agent Integration
        .route("/api/v1/hermes/status", get(routes_hermes::hermes_status))
        .route(
            "/api/v1/hermes/bindings",
            get(routes_hermes::list_bindings).post(routes_hermes::create_binding),
        )
        .route(
            "/api/v1/hermes/bindings/{id}",
            get(routes_hermes::get_binding).delete(routes_hermes::revoke_binding),
        )
        .route("/api/v1/hermes/bindings/{id}/commit", post(routes_hermes::commit_binding))
        .route(
            "/api/v1/hermes/bindings/{id}/probe-result",
            post(routes_hermes::probe_result),
        )
        .route("/api/v1/hermes/runtime", post(routes_hermes::hermes_runtime))
        // Bot Profiles (Hermes-connected & Callega Built-In with CE Sandbox)
        .route(
            "/api/v1/bots",
            get(routes_bots::list_bots)
                .post(routes_bots::create_bot)
                .put(routes_bots::update_bot_body),
        )
        .route(
            "/api/v1/bots/{id}",
            get(routes_bots::get_bot)
                .put(routes_bots::update_bot_by_id)
                .delete(routes_bots::delete_bot),
        )
        // Services (1-click local STT/TTS & manual config)
        .route(
            "/api/v1/services/config",
            get(routes_services::get_config).put(routes_services::put_config),
        )
        .route("/api/v1/services/stt/models", get(routes_services::stt_models))
        .route("/api/v1/services/stt/models/download", post(routes_services::download_stt_model))
        .route("/api/v1/services/stt/models/{id}", delete(routes_services::delete_stt_model))
        .route("/v1/models", get(routes_services::openai_models))
        .route("/v1/audio/transcriptions", post(routes_services::openai_transcriptions)
            .layer(axum::extract::DefaultBodyLimit::max(25 * 1024 * 1024)))
        .route("/api/v1/services/stt/models/select", post(routes_services::select_stt_model))
        .route("/api/v1/services/health", get(routes_services::probe_health))
        .route("/api/v1/services/install-local-stt", post(routes_services::install_local_stt))
        .route("/api/v1/remote/pairing", post(remote::pairing))
        .route("/api/v1/remote/tailscale/status", get(remote::tailscale::status))
        .route("/api/v1/remote/tailscale/enable", post(remote::tailscale::enable))
        .route("/api/v1/remote/tailscale/disable", post(remote::tailscale::disable))
        // Quick Dictation (read or speak; not exposed to MCP)
        .route(
            "/api/v1/dictation/transcribe",
            post(routes_dictation::transcribe_dictation)
                .layer(axum::extract::DefaultBodyLimit::max(8 * 1024 * 1024)),
        )
        // Audit, Tokens & 1-click MCP snippets
        .route("/api/v1/audit", get(routes_audit::list_audit))
        .route(
            "/api/v1/tokens",
            get(routes_audit::list_tokens).post(routes_audit::create_token),
        )
        .route("/api/v1/tokens/{id}", delete(routes_audit::revoke_token))
        .route("/api/v1/mcp/snippets", get(routes_audit::mcp_snippets))
        // WebSocket live streams
        .route("/ws", get(ws::ws_global_events))
        .route("/ws/v1/events", get(ws::ws_global_events))
        .route("/ws/v1/meetings/{id}/live", get(ws::ws_meeting_live))
        // Built-in Streamable HTTP MCP JSON-RPC 2.0
        .route("/mcp", post(mcp_http::handle_mcp_post))
        .layer(middleware::from_fn_with_state(state.clone(), origin_host_middleware))
        .with_state(state);
    remote::with_web_dist(routes)
}

async fn health_handler(State(state): State<Arc<AppState>>) -> Json<serde_json::Value> {
    let active_meetings = state.supervisor.active_count().await;
    let uptime_secs = (Utc::now() - state.started_at).num_seconds().max(0);
    Json(serde_json::json!({
        "status": "ok",
        "service": "callega-daemon",
        "version": env!("CARGO_PKG_VERSION"),
        "pid": std::process::id(),
        "daemon_epoch": state.event_bus.daemon_epoch(),
        "uptime_secs": uptime_secs,
        "active_meetings": active_meetings,
        "ws_clients": state.event_bus.subscriber_count(),
        "latest_event_seq": state.event_bus.latest_seq(),
    }))
}
