//! REST-роуты профилей ботов (`GET/POST/PUT/DELETE /api/v1/bots`)
//! с принудительной fail-closed проверкой CE Sandbox для `CallegaBuiltIn`.

use std::sync::Arc;

use axum::extract::{Path, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use callega_protocol::{suggest_wake_phrase, BotProfile, Transport, VoiceModeConfig};

use crate::api::ApiError;
use crate::AppState;

fn parse_if_match_revision(headers: &HeaderMap) -> Option<u64> {
    let raw = headers.get(header::IF_MATCH)?.to_str().ok()?.trim();
    let cleaned = raw
        .trim_start_matches("W/")
        .trim_matches('"')
        .trim();
    cleaned.parse::<u64>().ok()
}

fn json_with_etag(body: serde_json::Value, rev: u64) -> Response {
    let mut resp = Json(body).into_response();
    if let Ok(val) = HeaderValue::from_str(&format!("\"{rev}\"")) {
        resp.headers_mut().insert(header::ETAG, val);
    }
    resp
}

/// `GET /api/v1/bots`
pub async fn list_bots(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = state.security.authenticate_request(&headers, Transport::RestUi)?;
    if !caller.has_scope("read") {
        return Err(ApiError::forbidden("missing scope: read"));
    }
    let profiles = state.db.list_bot_profiles()?;
    let items: Vec<serde_json::Value> = profiles
        .into_iter()
        .map(|p| {
            let verification = state.sandbox.verify_profile_policy(&p).ok();
            serde_json::json!({
                "profile": p,
                "sandbox_verification": verification,
            })
        })
        .collect();
    Ok(Json(serde_json::json!({
        "count": items.len(),
        "bots": items,
    })))
}

/// `GET /api/v1/bots/{id}`
pub async fn get_bot(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let caller = state.security.authenticate_request(&headers, Transport::RestUi)?;
    if !caller.has_scope("read") {
        return Err(ApiError::forbidden("missing scope: read"));
    }
    let profile = state
        .db
        .get_bot_profile(&id)?
        .ok_or_else(|| ApiError::not_found(format!("bot profile {id:?} not found")))?;
    let rev = profile.profile_revision.max(1);
    let verification = state.sandbox.verify_profile_policy(&profile).ok();
    Ok(json_with_etag(
        serde_json::json!({
            "profile": profile,
            "sandbox_verification": verification,
        }),
        rev,
    ))
}

/// `POST /api/v1/bots` — создаёт профиль и провижинит CE Sandbox (fail-closed!).
pub async fn create_bot(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(raw_body): Json<serde_json::Value>,
) -> Result<Response, ApiError> {
    let caller = state.security.authenticate_request(&headers, Transport::RestUi)?;
    if !caller.is_owner() && !caller.has_scope("join") {
        return Err(ApiError::forbidden("missing scope: admin or join"));
    }
    if caller.bound_binding().is_some() {
        return Err(ApiError::forbidden("scoped Hermes binding cannot create bot profiles"));
    }
    let has_explicit_voice = raw_body.get("voice_config").is_some();
    let has_legacy_voice = raw_body.get("voice_enabled").is_some() || raw_body.get("barge_in_enabled").is_some();
    let mut profile: BotProfile = serde_json::from_value(raw_body)
        .map_err(|e| ApiError::bad_request(format!("invalid bot profile JSON: {e}")))?;
    if profile.id.trim().is_empty() {
        profile.id = BotProfile::generate_id();
    }
    if !has_explicit_voice && !has_legacy_voice {
        let defaults = state.db.get_voice_defaults()?;
        let suggested = suggest_wake_phrase(&profile.display_name).into_iter().collect();
        profile.voice_config = VoiceModeConfig::from_preset(defaults.default_preset_id, suggested);
    } else if !has_explicit_voice && has_legacy_voice {
        let mut cfg = VoiceModeConfig::quiet_secretary();
        cfg.output_enabled = profile.voice_enabled;
        cfg.barge_in.enabled = profile.barge_in_enabled;
        profile.voice_config = cfg;
    }
    profile.voice_enabled = profile.voice_config.output_enabled;
    profile.barge_in_enabled = profile.voice_config.barge_in.enabled;
    if let Err(errs) = profile.voice_config.validate_and_normalize() {
        return Err(ApiError::unprocessable("invalid voice_config", errs));
    }
    profile.profile_revision = 1;
    // Fail-closed проверка и создание файлов bot.yaml / instructions.md / tools.json.
    let provisioned = state.db.upsert_bot_profile_with(&profile, || {
        state.sandbox.provision_profile(&profile).map_err(ApiError::from)
    })?;
    let rev = profile.profile_revision;
    Ok(json_with_etag(
        serde_json::json!({
            "profile": profile,
            "sandbox_verification": provisioned.verification,
        }),
        rev,
    ))
}

/// `PUT /api/v1/bots` — обновление по `id` из тела запроса.
pub async fn update_bot_body(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(profile): Json<BotProfile>,
) -> Result<Response, ApiError> {
    if profile.id.trim().is_empty() {
        return Err(ApiError::bad_request("profile.id is required"));
    }
    let id = profile.id.clone();
    update_bot_inner(state, headers, id, profile).await
}

/// `PUT /api/v1/bots/{id}`
pub async fn update_bot_by_id(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(mut profile): Json<BotProfile>,
) -> Result<Response, ApiError> {
    profile.id = id.clone();
    update_bot_inner(state, headers, id, profile).await
}

async fn update_bot_inner(
    state: Arc<AppState>,
    headers: HeaderMap,
    id: String,
    mut profile: BotProfile,
) -> Result<Response, ApiError> {
    let caller = state.security.authenticate_request(&headers, Transport::RestUi)?;
    if !caller.is_owner() && !caller.has_scope("join") {
        return Err(ApiError::forbidden("missing scope: admin or join"));
    }
    if caller.bound_binding().is_some() {
        return Err(ApiError::forbidden("scoped Hermes binding cannot modify bot profiles"));
    }
    let existing = state.db.get_bot_profile(&id)?;
    if let Some(expected_rev) = parse_if_match_revision(&headers) {
        let actual_rev = existing.as_ref().map(|p| p.profile_revision.max(1)).unwrap_or(0);
        if actual_rev != expected_rev {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "revision_conflict",
                format!("profile revision mismatch: If-Match={expected_rev}, actual={actual_rev}"),
            ));
        }
    }
    profile.voice_enabled = profile.voice_config.output_enabled;
    profile.barge_in_enabled = profile.voice_config.barge_in.enabled;
    if let Err(errs) = profile.voice_config.validate_and_normalize() {
        return Err(ApiError::unprocessable("invalid voice_config", errs));
    }
    profile.profile_revision = existing
        .as_ref()
        .map(|p| p.profile_revision.max(1) + 1)
        .unwrap_or(1);
    let provisioned = state.db.upsert_bot_profile_with(&profile, || {
        state.sandbox.provision_profile(&profile).map_err(ApiError::from)
    })?;
    let rev = profile.profile_revision;
    Ok(json_with_etag(
        serde_json::json!({
            "id": id,
            "profile": profile,
            "sandbox_verification": provisioned.verification,
        }),
        rev,
    ))
}

/// `DELETE /api/v1/bots/{id}`
pub async fn delete_bot(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = state.security.authenticate_request(&headers, Transport::RestUi)?;
    if !caller.is_owner() && !caller.has_scope("join") {
        return Err(ApiError::forbidden("missing scope: admin or join"));
    }
    if caller.bound_binding().is_some() {
        return Err(ApiError::forbidden("scoped Hermes binding cannot delete bot profiles"));
    }
    if state.supervisor.has_active_meetings_for_profile(&id).await {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "profile_in_use",
            format!("bot profile {id:?} has active meeting sessions; leave them before deleting"),
        ));
    }
    let _ = state
        .hermes
        .revoke_all_for_profile(&id, &caller.attribution.agent_session_id);
    let deleted = state.db.delete_bot_profile(&id)?;
    if !deleted {
        return Err(ApiError::not_found(format!("bot profile {id:?} not found")));
    }
    Ok(Json(serde_json::json!({ "ok": true, "deleted_id": id })))
}
