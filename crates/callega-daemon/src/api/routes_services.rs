//! REST-роуты конфигурации и healthcheck STT/TTS/LLM сервисов + 1-click provision.

use std::sync::Arc;

use axum::extract::{Multipart, Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::Json;
use callega_protocol::{SelectSttModelRequest, ServiceConfig, SttModelCatalog, Transport};

use crate::api::ApiError;
use crate::services::InstallLocalSttRequest;
use crate::AppState;

fn masked(mut cfg: ServiceConfig) -> Json<ServiceConfig> {
    for key in [&mut cfg.llm.api_key, &mut cfg.stt.api_key] {
        if key.as_ref().is_some_and(|k| !k.is_empty()) {
            *key = Some("***".to_string());
        }
    }
    Json(cfg)
}

/// `GET /api/v1/services/config`
pub async fn get_config(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<ServiceConfig>, ApiError> {
    let caller = state
        .security
        .authenticate_request(&headers, Transport::RestUi)?;
    if !caller.has_scope("read") {
        return Err(ApiError::forbidden("missing scope: read"));
    }
    Ok(masked(state.services.get_config()?))
}

/// `PUT /api/v1/services/config`
pub async fn put_config(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(mut cfg): Json<ServiceConfig>,
) -> Result<Json<ServiceConfig>, ApiError> {
    let caller = state
        .security
        .authenticate_request(&headers, Transport::RestUi)?;
    // Scoped clients must not redirect stored keys to a different provider.
    if !caller.is_owner() {
        return Err(ApiError::forbidden("missing scope: admin"));
    }
    let prev = state.services.get_config()?;
    if cfg.llm.api_key.as_deref() == Some("***") {
        cfg.llm.api_key = prev.llm.api_key;
    }
    if matches!(cfg.stt.api_key.as_deref(), None | Some("***")) {
        cfg.stt.api_key = prev.stt.api_key;
    }
    Ok(masked(state.services.update_config(cfg)?))
}

/// Local catalog only: never serialize provider credentials alongside model metadata.
pub async fn stt_models(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<SttModelCatalog>, ApiError> {
    let caller = state
        .security
        .authenticate_request(&headers, Transport::RestUi)?;
    if !caller.has_scope("read") {
        return Err(ApiError::forbidden("missing scope: read"));
    }
    catalog(&state)
}

fn catalog(state: &AppState) -> Result<Json<SttModelCatalog>, ApiError> {
    Ok(Json(
        state.stt_engine.catalog(&state.services.get_config()?.stt),
    ))
}

fn require_owner(state: &AppState, headers: &HeaderMap) -> Result<(), ApiError> {
    let caller = state
        .security
        .authenticate_request(headers, Transport::RestUi)?;
    if !caller.is_owner() {
        return Err(ApiError::forbidden("missing scope: admin"));
    }
    Ok(())
}

pub async fn select_stt_model(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<SelectSttModelRequest>,
) -> Result<Json<SttModelCatalog>, ApiError> {
    require_owner(&state, &headers)?;
    state.stt_engine.start(&req.model_id, false)?;
    catalog(&state)
}

pub async fn download_stt_model(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<SelectSttModelRequest>,
) -> Result<Json<SttModelCatalog>, ApiError> {
    require_owner(&state, &headers)?;
    state.stt_engine.start(&req.model_id, true)?;
    catalog(&state)
}

pub async fn delete_stt_model(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<SttModelCatalog>, ApiError> {
    require_owner(&state, &headers)?;
    state.stt_engine.delete(&id).await?;
    catalog(&state)
}

fn native_model(state: &AppState, headers: &HeaderMap) -> Result<String, ApiError> {
    let caller = state
        .security
        .authenticate_request(headers, Transport::RestUi)?;
    if !caller.has_scope("read") {
        return Err(ApiError::forbidden("missing scope: read"));
    }
    let id = SttModelCatalog::local(&state.services.get_config()?.stt).selected_model_id;
    if !state.stt_engine.installed(&id) {
        return Err(ApiError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "stt_not_installed",
            super::routes_dictation::NOT_INSTALLED,
        ));
    }
    Ok(id)
}

pub async fn openai_models(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, ApiError> {
    let id = native_model(&state, &headers)?;
    Ok(Json(
        serde_json::json!({"object":"list","data":[{"id":id,"object":"model"}]}),
    ))
}

pub async fn openai_transcriptions(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    mut form: Multipart,
) -> Result<Json<serde_json::Value>, ApiError> {
    let id = native_model(&state, &headers)?;
    let invalid = |e: axum::extract::multipart::MultipartError| {
        ApiError::new(e.status(), "invalid_multipart", e.body_text())
    };
    while let Some(field) = form.next_field().await.map_err(invalid)? {
        if field.name() == Some("file") {
            let wav = field.bytes().await.map_err(invalid)?;
            let text = state.stt_engine.transcribe_wav(&wav, &id).await?;
            return Ok(Json(serde_json::json!({"text":text})));
        }
    }
    Err(ApiError::bad_request("missing WAV file"))
}

/// `GET /api/v1/services/health`
pub async fn probe_health(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = state
        .security
        .authenticate_request(&headers, Transport::RestUi)?;
    if !caller.has_scope("read") {
        return Err(ApiError::forbidden("missing scope: read"));
    }
    let services = state.services.probe_health().await;
    Ok(Json(serde_json::json!({
        "count": services.len(),
        "services": services,
    })))
}

/// `POST /api/v1/services/install-local-stt`
pub async fn install_local_stt(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Option<Json<InstallLocalSttRequest>>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = state
        .security
        .authenticate_request(&headers, Transport::RestUi)?;
    if !caller.is_owner() {
        return Err(ApiError::forbidden("missing scope: admin"));
    }
    let req = body.map(|b| b.0).unwrap_or_default();
    let status = state.services.install_local_stt(req).await;
    Ok(Json(serde_json::to_value(status).unwrap_or_default()))
}
