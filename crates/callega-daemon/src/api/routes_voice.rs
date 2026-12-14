//! REST-роуты Voice Mode v1:
//! * `GET /api/v1/voice/presets`
//! * `GET/PUT /api/v1/voice/defaults`
//! * `GET/PUT /api/v1/meetings/{id}/voice`
//! * `POST /api/v1/meetings/{id}/voice/stop`
//! * `POST /api/v1/meetings/{id}/voice/resume-output`

use std::sync::Arc;
use std::time::Instant;

use axum::extract::{Path, State};
use axum::http::HeaderMap;
use axum::Json;
use callega_protocol::{
    AgentAuditEventType, AuditResultStatus, Transport, VoiceDefaultsV1, VoiceModeConfig,
    VoicePresetId, VOICE_SCHEMA_VERSION,
};
use serde::Deserialize;

use crate::api::ApiError;
use crate::AppState;

#[derive(Debug, Deserialize)]
pub struct UpdateVoiceDefaultsBody {
    pub expected_revision: u64,
    pub default_preset_id: VoicePresetId,
}

#[derive(Debug, Deserialize)]
pub struct UpdateMeetingVoiceBody {
    pub expected_voice_revision: u64,
    pub config: VoiceModeConfig,
    #[serde(default)]
    pub suspended: bool,
}

/// `GET /api/v1/voice/presets` — 3 канонических пресета голосового режима.
pub async fn get_voice_presets(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = state.security.authenticate_request(&headers, Transport::RestUi)?;
    if !caller.has_scope("read") {
        return Err(ApiError::forbidden("missing scope: read"));
    }
    let presets = VoiceModeConfig::presets_catalog();
    Ok(Json(serde_json::json!({
        "schema_version": VOICE_SCHEMA_VERSION,
        "presets": presets,
    })))
}

/// `GET /api/v1/voice/defaults` — глобальный дефолтный голосовой пресет для новых профилей.
pub async fn get_voice_defaults(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<VoiceDefaultsV1>, ApiError> {
    let caller = state.security.authenticate_request(&headers, Transport::RestUi)?;
    if !caller.is_owner() {
        return Err(ApiError::forbidden("owner access required"));
    }
    let defaults = state.db.get_voice_defaults()?;
    Ok(Json(defaults))
}

/// `PUT /api/v1/voice/defaults` — обновить дефолтный пресет с optimistic concurrency (`expected_revision`).
pub async fn put_voice_defaults(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<UpdateVoiceDefaultsBody>,
) -> Result<Json<VoiceDefaultsV1>, ApiError> {
    let caller = state.security.authenticate_request(&headers, Transport::RestUi)?;
    if !caller.is_owner() {
        return Err(ApiError::forbidden("owner access required"));
    }
    if body.default_preset_id == VoicePresetId::Custom {
        return Err(ApiError::unprocessable(
            "default_preset_id must be one of quiet_secretary, on_call, open_dialogue",
            vec![callega_protocol::FieldValidationError::new(
                "default_preset_id",
                "invalid_preset",
                "default_preset_id cannot be custom",
            )],
        ));
    }
    let cur = state.db.get_voice_defaults()?;
    if cur.revision != body.expected_revision {
        return Err(ApiError::new(
            axum::http::StatusCode::CONFLICT,
            "revision_conflict",
            format!("expected revision {}, actual {}", body.expected_revision, cur.revision),
        ));
    }
    let next = VoiceDefaultsV1 {
        revision: cur.revision + 1,
        default_preset_id: body.default_preset_id,
    };
    state.db.save_voice_defaults(&next)?;
    state.security.record_audit(
        &caller.attribution.agent_session_id,
        None,
        AgentAuditEventType::VoiceConfigChange,
        "rest:voice.defaults.update",
        &serde_json::json!({
            "default_preset_id": next.default_preset_id,
            "revision": next.revision,
        }),
        AuditResultStatus::Ok,
        None,
        None,
    );
    Ok(Json(next))
}

/// `GET /api/v1/meetings/{id}/voice` — текущий голосовой снимок встречи.
pub async fn get_meeting_voice(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = state.security.authenticate_request(&headers, Transport::RestUi)?;
    if !caller.has_scope("read") {
        return Err(ApiError::forbidden("missing scope: read"));
    }
    let session = state.supervisor.get_meeting(&id).await?;
    if !caller.can_access_meeting(&session) {
        return Err(ApiError::not_found(format!("meeting {id:?} not found")));
    }
    let snap = state.supervisor.get_voice_snapshot(&id).await?;
    Ok(Json(serde_json::to_value(snap).unwrap_or_default()))
}

/// `PUT /api/v1/meetings/{id}/voice` — применить настройки голоса к живой встрече (owner-only).
pub async fn put_meeting_voice(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<UpdateMeetingVoiceBody>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let start = Instant::now();
    let caller = state.security.authenticate_request(&headers, Transport::RestUi)?;
    if !caller.is_owner() {
        return Err(ApiError::forbidden("owner access required to modify meeting voice config"));
    }
    let snap = state
        .supervisor
        .configure_voice(&id, body.expected_voice_revision, body.config, body.suspended)
        .await?;
    state.security.record_audit(
        &caller.attribution.agent_session_id,
        Some(id),
        AgentAuditEventType::VoiceConfigChange,
        "rest:meetings.voice.update",
        &serde_json::json!({
            "voice_revision": snap.effective_voice.voice_revision,
            "activation": snap.effective_voice.config.activation,
            "suspended": snap.effective_voice.suspended,
        }),
        AuditResultStatus::Ok,
        None,
        Some(start.elapsed().as_millis() as u64),
    );
    Ok(Json(serde_json::to_value(snap).unwrap_or_default()))
}

/// `POST /api/v1/meetings/{id}/voice/stop` — экстренная остановка речи с latched mute (owner-only).
pub async fn voice_stop(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let start = Instant::now();
    let caller = state.security.authenticate_request(&headers, Transport::RestUi)?;
    if !caller.is_owner() {
        return Err(ApiError::forbidden("owner access required for emergency stop"));
    }
    let request_id = state.supervisor.voice_stop(&id).await?;
    state.security.record_audit(
        &caller.attribution.agent_session_id,
        Some(id.clone()),
        AgentAuditEventType::VoiceConfigChange,
        "rest:meetings.voice.stop",
        &serde_json::json!({ "request_id": request_id, "emergency_muted": true }),
        AuditResultStatus::Ok,
        None,
        Some(start.elapsed().as_millis() as u64),
    );
    Ok(Json(serde_json::json!({
        "ok": true,
        "meeting_id": id,
        "request_id": request_id,
        "emergency_muted": true,
    })))
}

/// `POST /api/v1/meetings/{id}/voice/resume-output` — явное снятие latched mute (owner-only).
pub async fn voice_resume_output(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let start = Instant::now();
    let caller = state.security.authenticate_request(&headers, Transport::RestUi)?;
    if !caller.is_owner() {
        return Err(ApiError::forbidden("owner access required to resume voice output"));
    }
    let snap = state.supervisor.voice_resume_output(&id).await?;
    state.security.record_audit(
        &caller.attribution.agent_session_id,
        Some(id.clone()),
        AgentAuditEventType::VoiceConfigChange,
        "rest:meetings.voice.resume_output",
        &serde_json::json!({ "emergency_muted": snap.emergency_muted }),
        AuditResultStatus::Ok,
        None,
        Some(start.elapsed().as_millis() as u64),
    );
    Ok(Json(serde_json::to_value(snap).unwrap_or_default()))
}
