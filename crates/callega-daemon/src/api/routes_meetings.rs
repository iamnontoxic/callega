//! REST-роуты Bot Farm, встреч, транскриптов, слайдов, сводок и FTS5-поиска.

use std::sync::Arc;
use std::time::Instant;

use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use axum::Json;
use callega_protocol::{
    AgentAuditEventType, AuditResultStatus, MeetingStatus, PlatformId, Transport,
};
use serde::Deserialize;

use crate::api::ApiError;
use crate::db::MeetingListFilter;
use crate::supervisor::{DialogueControlRequest, JoinMeetingRequest};
use crate::AppState;

#[derive(Debug, Deserialize, Default)]
pub struct MeetingsQuery {
    pub status: Option<MeetingStatus>,
    pub platform: Option<PlatformId>,
    #[serde(default)]
    pub limit: usize,
    #[serde(default)]
    pub offset: usize,
}

#[derive(Debug, Deserialize, Default)]
pub struct LeaveBody {
    pub reason: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct SayBody {
    pub text: String,
    #[serde(default)]
    pub voice: Option<String>,
    #[serde(default)]
    pub wait_finish: bool,
}

#[derive(Debug, Deserialize, Default)]
pub struct TranscriptQuery {
    pub since_seq: Option<u64>,
    pub speaker: Option<String>,
    #[serde(default)]
    pub limit: usize,
}

#[derive(Debug, Deserialize, Default)]
pub struct ScreensQuery {
    #[serde(default)]
    pub limit: usize,
}

#[derive(Debug, Deserialize)]
pub struct SearchQuery {
    pub q: String,
    pub meeting_id: Option<String>,
    #[serde(default)]
    pub limit: usize,
}

/// `GET /api/v1/farm` — живой статус фермы активных ботов.
pub async fn farm_status(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = state.security.authenticate_request(&headers, Transport::RestUi)?;
    if !caller.has_scope("read") {
        return Err(ApiError::forbidden("missing scope: read"));
    }
    let mut active = state.supervisor.farm_status().await;
    if let Some(binding) = caller.bound_binding() {
        let mut filtered = Vec::new();
        for bot in active.drain(..) {
            if let Ok(sess) = state.supervisor.get_meeting(&bot.id).await {
                if sess.owner_binding_id.as_deref() == Some(binding.id.as_str())
                    && sess.bot_profile_id == binding.callega_profile_id
                {
                    filtered.push(bot);
                }
            }
        }
        active = filtered;
    }
    Ok(Json(serde_json::json!({
        "active_count": active.len(),
        "bots": active,
    })))
}

/// `POST /api/v1/meetings/join`
pub async fn join_meeting(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(mut req): Json<JoinMeetingRequest>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let start = Instant::now();
    let caller = state.security.authenticate_request(&headers, Transport::RestUi)?;
    if !caller.has_scope("join") {
        state.security.record_audit(
            &caller.attribution.agent_session_id,
            None,
            AgentAuditEventType::ToolCall,
            "rest:meetings.join",
            &serde_json::json!({ "url": req.url }),
            AuditResultStatus::Denied,
            Some("missing scope: join".to_string()),
            Some(start.elapsed().as_millis() as u64),
        );
        return Err(ApiError::forbidden("missing scope: join"));
    }
    // Строгая scoped-авторизация для привязанного Hermes клиента.
    if let Some(binding) = caller.bound_binding() {
        if let Some(ref pid) = req.bot_profile_id {
            if pid != &binding.callega_profile_id {
                return Err(ApiError::new(
                    axum::http::StatusCode::FORBIDDEN,
                    "binding_scope_denied",
                    "bot_profile_id does not match Hermes binding",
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
            return Err(ApiError::new(
                axum::http::StatusCode::FORBIDDEN,
                "binding_scope_denied",
                "scoped Hermes binding cannot override force, auto_reply, guest_name, use_saved_auth, virtual_camera_avatar, or prompt",
            ));
        }
        req.bot_profile_id = Some(binding.callega_profile_id.clone());
        req.hermes_binding_id = Some(binding.id.clone());
    } else if let Some(ref bid) = req.hermes_binding_id {
        // Владелец UI может передать сессию только существующей активной привязке того же профиля.
        let b = state
            .hermes
            .get_binding(bid)?
            .ok_or_else(|| ApiError::not_found(format!("hermes binding {bid:?} not found")))?;
        let target_profile = req
            .bot_profile_id
            .as_deref()
            .unwrap_or("bot_hermes_default");
        if b.callega_profile_id != target_profile {
            return Err(ApiError::bad_request("hermes_binding_id belongs to a different bot_profile_id"));
        }
    }
    let audit_args = serde_json::json!({
        "url": req.url,
        "bot_profile_id": req.bot_profile_id,
        "force": req.force,
    });
    match state
        .supervisor
        .join_meeting(req, Some(caller.attribution.clone()))
        .await
    {
        Ok(session) => {
            state.security.record_audit(
                &caller.attribution.agent_session_id,
                Some(session.id.clone()),
                AgentAuditEventType::ToolCall,
                "rest:meetings.join",
                &audit_args,
                AuditResultStatus::Ok,
                None,
                Some(start.elapsed().as_millis() as u64),
            );
            Ok(Json(serde_json::to_value(session).unwrap_or_default()))
        }
        Err(err) => {
            state.security.record_audit(
                &caller.attribution.agent_session_id,
                None,
                AgentAuditEventType::ToolCall,
                "rest:meetings.join",
                &audit_args,
                AuditResultStatus::Error,
                Some(err.to_string()),
                Some(start.elapsed().as_millis() as u64),
            );
            Err(err.into())
        }
    }
}

/// `GET /api/v1/meetings`
pub async fn list_meetings(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<MeetingsQuery>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = state.security.authenticate_request(&headers, Transport::RestUi)?;
    if !caller.has_scope("read") {
        return Err(ApiError::forbidden("missing scope: read"));
    }
    let mut meetings = state.db.list_meetings(&MeetingListFilter {
        status: q.status,
        platform: q.platform,
        limit: q.limit,
        offset: q.offset,
    })?;
    if caller.bound_binding().is_some() {
        meetings.retain(|m| caller.can_access_meeting(m));
    }
    Ok(Json(serde_json::json!({
        "count": meetings.len(),
        "meetings": meetings,
    })))
}

/// `GET /api/v1/meetings/{id}`
pub async fn get_meeting(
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
    let dialogue_state = state.supervisor.dialogue_state(&id).await;
    Ok(Json(serde_json::json!({
        "meeting": session,
        "dialogue_state": dialogue_state,
    })))
}

/// `POST /api/v1/meetings/{id}/leave`
pub async fn leave_meeting(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Option<Json<LeaveBody>>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let start = Instant::now();
    let caller = state.security.authenticate_request(&headers, Transport::RestUi)?;
    if !caller.has_scope("join") {
        return Err(ApiError::forbidden("missing scope: join"));
    }
    if caller.bound_binding().is_some() {
        let sess = state.supervisor.get_meeting(&id).await?;
        if !caller.can_access_meeting(&sess) {
            return Err(ApiError::not_found(format!("meeting {id:?} not found")));
        }
    }
    let reason = body.and_then(|b| b.0.reason);
    let res = state.supervisor.leave_meeting(&id, reason.clone()).await;
    match res {
        Ok(session) => {
            state.security.record_audit(
                &caller.attribution.agent_session_id,
                Some(id),
                AgentAuditEventType::ToolCall,
                "rest:meetings.leave",
                &serde_json::json!({ "reason": reason }),
                AuditResultStatus::Ok,
                None,
                Some(start.elapsed().as_millis() as u64),
            );
            Ok(Json(serde_json::to_value(session).unwrap_or_default()))
        }
        Err(err) => {
            state.security.record_audit(
                &caller.attribution.agent_session_id,
                Some(id),
                AgentAuditEventType::ToolCall,
                "rest:meetings.leave",
                &serde_json::json!({ "reason": reason }),
                AuditResultStatus::Error,
                Some(err.to_string()),
                Some(start.elapsed().as_millis() as u64),
            );
            Err(err.into())
        }
    }
}

/// `POST /api/v1/meetings/{id}/say`
pub async fn say_in_meeting(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<SayBody>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let start = Instant::now();
    let caller = state.security.authenticate_request(&headers, Transport::RestUi)?;
    if !caller.has_scope("speak") {
        state.security.record_audit(
            &caller.attribution.agent_session_id,
            Some(id),
            AgentAuditEventType::BotSpeak,
            "rest:meetings.say",
            &serde_json::json!({ "text_len": body.text.len() }),
            AuditResultStatus::Denied,
            Some("missing scope: speak".to_string()),
            Some(start.elapsed().as_millis() as u64),
        );
        return Err(ApiError::forbidden("missing scope: speak"));
    }
    if caller.bound_binding().is_some() {
        let sess = state.supervisor.get_meeting(&id).await?;
        if !caller.can_access_meeting(&sess) {
            return Err(ApiError::not_found(format!("meeting {id:?} not found")));
        }
    }
    let idem_key = headers
        .get("idempotency-key")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let text_len = body.text.len();
    let phase = if body.wait_finish { "completed" } else { "started" };
    match state
        .supervisor
        .say_with_idempotency(
            &id,
            body.text,
            body.voice,
            body.wait_finish,
            Some(&caller.attribution.agent_session_id),
            idem_key,
        )
        .await
    {
        Ok(request_id) => {
            state.security.record_audit(
                &caller.attribution.agent_session_id,
                Some(id.clone()),
                AgentAuditEventType::BotSpeak,
                "rest:meetings.say",
                &serde_json::json!({ "text_len": text_len, "request_id": request_id, "phase": phase }),
                AuditResultStatus::Ok,
                None,
                Some(start.elapsed().as_millis() as u64),
            );
            Ok(Json(serde_json::json!({
                "ok": true,
                "meeting_id": id,
                "request_id": request_id,
                "phase": phase,
            })))
        }
        Err(err) => {
            state.security.record_audit(
                &caller.attribution.agent_session_id,
                Some(id),
                AgentAuditEventType::BotSpeak,
                "rest:meetings.say",
                &serde_json::json!({ "text_len": text_len }),
                AuditResultStatus::Error,
                Some(err.to_string()),
                Some(start.elapsed().as_millis() as u64),
            );
            Err(err.into())
        }
    }
}

/// `POST /api/v1/meetings/{id}/dialogue`
pub async fn set_dialogue(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<DialogueControlRequest>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let start = Instant::now();
    let caller = state.security.authenticate_request(&headers, Transport::RestUi)?;
    if !caller.has_scope("speak") {
        return Err(ApiError::forbidden("missing scope: speak"));
    }
    if caller.bound_binding().is_some() {
        let sess = state.supervisor.get_meeting(&id).await?;
        if !caller.can_access_meeting(&sess) {
            return Err(ApiError::not_found(format!("meeting {id:?} not found")));
        }
        // Scoped Hermes может только поставить на паузу (enabled=false), без смены prompt/voice/model.
        if body.enabled
            || body.system_prompt.is_some()
            || body.voice.is_some()
            || body.model.is_some()
        {
            return Err(ApiError::new(
                axum::http::StatusCode::FORBIDDEN,
                "binding_scope_denied",
                "scoped Hermes binding can only pause dialogue (enabled=false)",
            ));
        }
    }
    let enabled = body.enabled;
    let request_id = state.supervisor.set_dialogue(&id, body).await?;
    state.security.record_audit(
        &caller.attribution.agent_session_id,
        Some(id.clone()),
        AgentAuditEventType::DialogueToggle,
        "rest:meetings.dialogue",
        &serde_json::json!({ "enabled": enabled, "request_id": request_id }),
        AuditResultStatus::Ok,
        None,
        Some(start.elapsed().as_millis() as u64),
    );
    Ok(Json(serde_json::json!({
        "ok": true,
        "meeting_id": id,
        "request_id": request_id,
    })))
}

/// `POST /api/v1/meetings/{id}/screen-capture`
pub async fn capture_screen(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let start = Instant::now();
    let caller = state.security.authenticate_request(&headers, Transport::RestUi)?;
    if !caller.has_scope("read") {
        return Err(ApiError::forbidden("missing scope: read"));
    }
    let request_id = state.supervisor.capture_screen(&id).await?;
    state.security.record_audit(
        &caller.attribution.agent_session_id,
        Some(id.clone()),
        AgentAuditEventType::ToolCall,
        "rest:meetings.screen_capture",
        &serde_json::json!({ "request_id": request_id }),
        AuditResultStatus::Ok,
        None,
        Some(start.elapsed().as_millis() as u64),
    );
    Ok(Json(serde_json::json!({
        "ok": true,
        "meeting_id": id,
        "request_id": request_id,
    })))
}

/// `GET /api/v1/meetings/{id}/transcript` — чистое чтение без побочных эффектов.
pub async fn get_transcript(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(q): Query<TranscriptQuery>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = state.security.authenticate_request(&headers, Transport::RestUi)?;
    if !caller.has_scope("read") {
        return Err(ApiError::forbidden("missing scope: read"));
    }
    let sess = state.supervisor.get_meeting(&id).await?;
    if !caller.can_access_meeting(&sess) {
        return Err(ApiError::not_found(format!("meeting {id:?} not found")));
    }
    let utterances = state
        .db
        .list_utterances(&id, q.since_seq, q.speaker.as_deref(), q.limit)?;
    Ok(Json(serde_json::json!({
        "meeting_id": id,
        "count": utterances.len(),
        "utterances": utterances,
    })))
}

/// `GET /api/v1/meetings/{id}/screens` — чистое чтение без побочных эффектов.
pub async fn get_screens(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(q): Query<ScreensQuery>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = state.security.authenticate_request(&headers, Transport::RestUi)?;
    let required = if caller.bound_binding().is_some() { "screen" } else { "read" };
    if !caller.has_scope(required) {
        return Err(ApiError::forbidden(format!("missing scope: {required}")));
    }
    let sess = state.supervisor.get_meeting(&id).await?;
    if !caller.can_access_meeting(&sess) {
        return Err(ApiError::not_found(format!("meeting {id:?} not found")));
    }
    let screens = state.db.list_screen_frames(&id, q.limit)?;
    Ok(Json(serde_json::json!({
        "meeting_id": id,
        "count": screens.len(),
        "screens": screens,
    })))
}

/// `POST /api/v1/meetings/{id}/summary` — генерация и сохранение Proactive Summary.
pub async fn generate_summary(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let start = Instant::now();
    let caller = state.security.authenticate_request(&headers, Transport::RestUi)?;
    let required = if caller.bound_binding().is_some() { "summary" } else { "read" };
    if !caller.has_scope(required) {
        return Err(ApiError::forbidden(format!("missing scope: {required}")));
    }
    let sess = state.supervisor.get_meeting(&id).await?;
    if !caller.can_access_meeting(&sess) {
        return Err(ApiError::not_found(format!("meeting {id:?} not found")));
    }
    let summary = state.supervisor.generate_summary(&id).await?;
    state.security.record_audit(
        &caller.attribution.agent_session_id,
        Some(id),
        AgentAuditEventType::ArtifactCreated,
        "rest:meetings.summary.generate",
        &serde_json::json!({ "action_items": summary.action_plan.len() }),
        AuditResultStatus::Ok,
        None,
        Some(start.elapsed().as_millis() as u64),
    );
    Ok(Json(serde_json::to_value(summary).unwrap_or_default()))
}

/// `GET /api/v1/meetings/{id}/summary`
pub async fn get_summary(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = state.security.authenticate_request(&headers, Transport::RestUi)?;
    let required = if caller.bound_binding().is_some() { "summary" } else { "read" };
    if !caller.has_scope(required) {
        return Err(ApiError::forbidden(format!("missing scope: {required}")));
    }
    let sess = state.supervisor.get_meeting(&id).await?;
    if !caller.can_access_meeting(&sess) {
        return Err(ApiError::not_found(format!("meeting {id:?} not found")));
    }
    let summary = state
        .db
        .get_summary(&id)?
        .ok_or_else(|| ApiError::not_found(format!("summary for meeting {id:?} not generated yet")))?;
    Ok(Json(serde_json::to_value(summary).unwrap_or_default()))
}

/// `GET /api/v1/search?q=...` — полнотекстовый FTS5-поиск по транскриптам.
pub async fn search_transcripts(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<SearchQuery>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = state.security.authenticate_request(&headers, Transport::RestUi)?;
    if !caller.has_scope("read") {
        return Err(ApiError::forbidden("missing scope: read"));
    }
    let hits = state
        .db
        .search_utterances(&q.q, q.meeting_id.as_deref(), q.limit)?;
    Ok(Json(serde_json::json!({
        "query": q.q,
        "count": hits.len(),
        "hits": hits,
    })))
}
