//! In-memory WAV dictation for trusted UI and read/speak clients. Only explicit
//! cloud mode sends audio outside loopback. Never persist or log audio, keys or text.

use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::body::Bytes;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::Json;
use callega_protocol::{
    build_gigaam_multipart_body, clean_dictation_text, is_valid_wav_header,
    DictationTranscribeResponse, SttConfig, SttMode, SttModelCatalog, Transport,
    DEFAULT_LOCAL_STT_MODEL,
};
use serde::Deserialize;
use uuid::Uuid;

use crate::api::ApiError;
use crate::services::{valid_stt_url, SttTarget};
use crate::AppState;

pub(super) const NOT_INSTALLED: &str =
    "Локальная модель не установлена — нажмите «Включить на ПК» в настройках.";
const DEFAULT_STT_URL: &str = "http://127.0.0.1:8765/v1/audio/transcriptions";
const DEFAULT_POSTPROCESS_URL: &str = "http://127.0.0.1:8767/postprocess";
const STT_TIMEOUT_SECS: u64 = 15;
const POSTPROCESS_TIMEOUT_SECS: u64 = 3;
const MAX_WAV_BYTES: usize = 8 * 1024 * 1024;

#[derive(Debug, Deserialize, Default)]
pub struct DictationTranscribeQuery {
    #[serde(default = "default_true")]
    pub postprocess: bool,
}

fn default_true() -> bool {
    true
}

/// Проверяет, что URL указывает строго на локальный loopback HTTP-сервис (`127.0.0.1` или `localhost`).
pub fn is_loopback_http_url(url: &str) -> bool {
    valid_stt_url(url.trim(), false)
}

fn dictation_target(stt: &SttConfig) -> Result<SttTarget, ApiError> {
    if stt.mode == SttMode::LocalOneClick {
        return Ok(SttTarget {
            url: resolve_loopback_url("CALLEGA_DICTATION_STT_URL", DEFAULT_STT_URL)?,
            model: SttModelCatalog::local(stt).selected_model_id,
            key: None,
        });
    }
    SttTarget::configured(stt)
        .ok_or_else(|| ApiError::bad_request("invalid STT endpoint for selected mode"))
}

fn transcription_request(
    http: &reqwest::Client,
    target: &SttTarget,
    wav: &[u8],
) -> reqwest::RequestBuilder {
    let boundary = format!("----CallegaDictation{}", Uuid::new_v4().simple());
    // Auto-detect language; in particular GigaAM rejects even an empty language field.
    let body = build_gigaam_multipart_body(wav, "dictation.wav", &target.model, &boundary);
    let mut req = http
        .post(&target.url)
        .header(
            reqwest::header::CONTENT_TYPE,
            format!("multipart/form-data; boundary={boundary}"),
        )
        .header(reqwest::header::ACCEPT, "application/json")
        .body(body);
    if let Some(key) = &target.key {
        req = req.bearer_auth(key);
    }
    req
}

fn resolve_loopback_url(env_key: &str, default_url: &str) -> Result<String, ApiError> {
    let candidate = std::env::var(env_key)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| default_url.to_string());
    if !is_loopback_http_url(&candidate) {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "non_loopback_stt_rejected",
            "Диктовка допускает только локальный loopback STT-сервис (127.0.0.1).",
        ));
    }
    Ok(candidate)
}

/// `POST /api/v1/dictation/transcribe`
pub async fn transcribe_dictation(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<DictationTranscribeQuery>,
    body: Bytes,
) -> Result<Json<DictationTranscribeResponse>, ApiError> {
    let caller = state
        .security
        .authenticate_request(&headers, Transport::RestUi)?;
    if !caller.has_scope("read") && !caller.has_scope("speak") {
        return Err(ApiError::forbidden("missing scope: read or speak"));
    }
    let stt = state.services.get_config()?.stt;
    let pp_url = if query.postprocess {
        Some(resolve_loopback_url(
            "CALLEGA_DICTATION_POSTPROCESS_URL",
            DEFAULT_POSTPROCESS_URL,
        )?)
    } else {
        None
    };

    if stt.mode == SttMode::LocalOneClick {
        let model_id = SttModelCatalog::local(&stt).selected_model_id;
        if state.stt_engine.installed(&model_id) {
            let started = Instant::now();
            let raw = state.stt_engine.transcribe_wav(&body, &model_id).await?;
            return finish_dictation(&raw, &model_id, pp_url.as_deref(), started)
                .await
                .map(Json);
        }
    }
    let target = dictation_target(&stt)?;
    match transcribe_wav_bytes(&body, &target, pp_url.as_deref()).await {
        Err(e)
            if stt.mode == SttMode::LocalOneClick
                && matches!(e.code, "stt_unavailable" | "stt_timeout") =>
        {
            Err(ApiError::new(
                StatusCode::SERVICE_UNAVAILABLE,
                "stt_not_installed",
                NOT_INSTALLED,
            ))
        }
        result => result.map(Json),
    }
}

/// Выполняет локальную транскрибацию WAV в памяти через GigaAM-v4 (без `language`) + опциональный postprocess.
pub async fn transcribe_wav_bytes_local(
    wav_bytes: &[u8],
    stt_url: &str,
    postprocess_url: Option<&str>,
) -> Result<DictationTranscribeResponse, ApiError> {
    if !is_loopback_http_url(stt_url) {
        return Err(ApiError::bad_request("STT endpoint must be loopback"));
    }
    let target = SttTarget {
        url: stt_url.into(),
        model: DEFAULT_LOCAL_STT_MODEL.into(),
        key: None,
    };
    transcribe_wav_bytes(wav_bytes, &target, postprocess_url).await
}

async fn transcribe_wav_bytes(
    wav_bytes: &[u8],
    target: &SttTarget,
    postprocess_url: Option<&str>,
) -> Result<DictationTranscribeResponse, ApiError> {
    let started = Instant::now();
    if wav_bytes.is_empty() || wav_bytes.len() > MAX_WAV_BYTES {
        return Err(ApiError::bad_request("invalid wav payload size"));
    }
    if !is_valid_wav_header(wav_bytes) {
        return Err(ApiError::bad_request(
            "payload must be a valid RIFF/WAVE audio file",
        ));
    }

    let http = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(3))
        .timeout(Duration::from_secs(STT_TIMEOUT_SECS))
        .build()
        .map_err(|e| {
            ApiError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "http_client_error",
                format!("http client init failed: {e}"),
            )
        })?;

    let resp = transcription_request(&http, target, wav_bytes)
        .send()
        .await
        .map_err(|err| {
            if err.is_timeout() {
                ApiError::new(
                    StatusCode::GATEWAY_TIMEOUT,
                    "stt_timeout",
                    "Распознавание не ответило вовремя.",
                )
            } else {
                ApiError::new(
                    StatusCode::BAD_GATEWAY,
                    "stt_unavailable",
                    "Модель распознавания недоступна.",
                )
            }
        })?;

    if !resp.status().is_success() {
        return Err(ApiError::new(
            StatusCode::BAD_GATEWAY,
            "stt_http_error",
            format!("Сервис распознавания вернул HTTP {}", resp.status()),
        ));
    }

    let parsed: serde_json::Value = resp.json().await.map_err(|_| {
        ApiError::new(
            StatusCode::BAD_GATEWAY,
            "stt_invalid_response",
            "Некорректный JSON-ответ распознавания.",
        )
    })?;

    let raw_text = parsed.get("text").and_then(|v| v.as_str()).ok_or_else(|| {
        ApiError::new(
            StatusCode::BAD_GATEWAY,
            "stt_invalid_response",
            "В ответе распознавания отсутствует текстовое поле.",
        )
    })?;

    finish_dictation(raw_text, &target.model, postprocess_url, started).await
}

async fn finish_dictation(
    raw_text: &str,
    model: &str,
    postprocess_url: Option<&str>,
    started: Instant,
) -> Result<DictationTranscribeResponse, ApiError> {
    let cleaned = clean_dictation_text(raw_text);
    if cleaned.is_empty() {
        return Ok(DictationTranscribeResponse {
            text: String::new(),
            model: model.to_owned(),
            postprocessed: false,
            duration_ms: started.elapsed().as_millis() as u64,
        });
    }

    let mut final_text = cleaned;
    let mut postprocessed = false;

    if let Some(pp_url) = postprocess_url {
        if is_loopback_http_url(pp_url) {
            if let Ok(pp_client) = reqwest::Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(Duration::from_millis(800))
                .timeout(Duration::from_secs(POSTPROCESS_TIMEOUT_SECS))
                .build()
            {
                let pp_body = serde_json::json!({
                    "text": final_text,
                    "lang": "ru",
                });
                if let Ok(pp_resp) = pp_client.post(pp_url).json(&pp_body).send().await {
                    if pp_resp.status().is_success() {
                        if let Ok(pp_json) = pp_resp.json::<serde_json::Value>().await {
                            if let Some(polished) = pp_json.get("text").and_then(|v| v.as_str()) {
                                let clean_polished = clean_dictation_text(polished);
                                if !clean_polished.is_empty() {
                                    final_text = clean_polished;
                                    postprocessed = true;
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    Ok(DictationTranscribeResponse {
        text: final_text,
        model: model.to_owned(),
        postprocessed,
        duration_ms: started.elapsed().as_millis() as u64,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::routing::post;
    use axum::Router;
    use std::sync::atomic::{AtomicBool, Ordering};
    use tokio::net::TcpListener;

    fn make_valid_wav() -> Vec<u8> {
        let mut wav = vec![0u8; 64];
        wav[0..4].copy_from_slice(b"RIFF");
        wav[4..8].copy_from_slice(&(56u32.to_le_bytes()));
        wav[8..12].copy_from_slice(b"WAVE");
        wav[12..16].copy_from_slice(b"fmt ");
        wav[36..40].copy_from_slice(b"data");
        wav[40..44].copy_from_slice(&(20u32.to_le_bytes()));
        wav
    }

    #[test]
    fn stt_catalog_selection_reaches_local_dictation() {
        let cfg = SttConfig {
            model: Some("parakeet-tdt-v3".into()),
            ..Default::default()
        };
        let target = dictation_target(&cfg).unwrap();
        assert_eq!(target.model, "parakeet-tdt-v3");
        assert!(target.key.is_none());
    }

    #[test]
    fn cloud_dictation_forwards_bearer_without_gigaam_language() {
        for endpoint in [
            "https://stt.example/openai",
            "https://stt.example/openai/v1/",
        ] {
            let cfg = callega_protocol::SttConfig {
                mode: callega_protocol::SttMode::CloudApi,
                endpoint: Some(endpoint.into()),
                model: Some("GigaAM-v4".into()),
                api_key: Some("test-key".into()),
                ..Default::default()
            };
            let target = dictation_target(&cfg).unwrap();
            let req = transcription_request(&reqwest::Client::new(), &target, &make_valid_wav())
                .build()
                .unwrap();
            assert_eq!(
                req.url().as_str(),
                "https://stt.example/openai/v1/audio/transcriptions"
            );
            assert_eq!(req.headers()["authorization"], "Bearer test-key");
            let body = String::from_utf8_lossy(req.body().unwrap().as_bytes().unwrap());
            assert!(body.contains("GigaAM-v4"));
            assert!(!body.contains("name=\"language\""));
        }
    }

    #[test]
    fn cloud_dictation_rejects_unsafe_endpoints() {
        for endpoint in [
            "http://stt.example",
            "https://user:pass@stt.example",
            "https://stt.example?key=value",
            "https://",
        ] {
            let cfg = callega_protocol::SttConfig {
                mode: callega_protocol::SttMode::CloudApi,
                endpoint: Some(endpoint.into()),
                ..Default::default()
            };
            assert!(dictation_target(&cfg).is_err());
        }
        let cfg = callega_protocol::SttConfig {
            mode: callega_protocol::SttMode::Manual,
            endpoint: Some("http://localhost.evil:8765".into()),
            ..Default::default()
        };
        assert!(dictation_target(&cfg).is_err());
    }

    #[test]
    fn loopback_url_check_blocks_external_and_redirects() {
        assert!(is_loopback_http_url(
            "http://127.0.0.1:8765/v1/audio/transcriptions"
        ));
        assert!(is_loopback_http_url("http://localhost:8767/postprocess"));
        assert!(!is_loopback_http_url(
            "https://api.openai.com/v1/audio/transcriptions"
        ));
        assert!(!is_loopback_http_url("http://127.0.0.1@evil.com/v1"));
        assert!(!is_loopback_http_url("http://192.168.1.10:8765/v1"));
    }

    #[tokio::test]
    async fn transcribe_proxies_gigaam_without_language_and_postprocesses() {
        let saw_language = Arc::new(AtomicBool::new(false));
        let saw_language_clone = saw_language.clone();

        let mock_app = Router::new()
            .route(
                "/v1/audio/transcriptions",
                post(move |body: Bytes| {
                    let flag = saw_language_clone.clone();
                    async move {
                        let raw = String::from_utf8_lossy(&body);
                        if raw.contains("name=\"language\"") {
                            flag.store(true, Ordering::SeqCst);
                            return (
                                StatusCode::BAD_REQUEST,
                                Json(serde_json::json!({"error": "language forbidden"})),
                            );
                        }
                        (
                            StatusCode::OK,
                            Json(serde_json::json!({"text": "  привет мир  "})),
                        )
                    }
                }),
            )
            .route(
                "/postprocess",
                post(|Json(payload): Json<serde_json::Value>| async move {
                    let input = payload["text"].as_str().unwrap_or("");
                    (
                        StatusCode::OK,
                        Json(serde_json::json!({"text": format!("{input}.")})),
                    )
                }),
            );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, mock_app).await;
        });

        let stt_url = format!("http://{addr}/v1/audio/transcriptions");
        let pp_url = format!("http://{addr}/postprocess");
        let wav = make_valid_wav();

        let res = transcribe_wav_bytes_local(&wav, &stt_url, Some(&pp_url))
            .await
            .expect("transcribe ok");
        assert!(!saw_language.load(Ordering::SeqCst));
        assert_eq!(res.text, "привет мир.");
        assert!(res.postprocessed);
        assert_eq!(res.model, "gigaam-v4");

        // Без postprocess (или при недоступном порту) возвращается чистый ответ GigaAM-v4
        let res_raw = transcribe_wav_bytes_local(&wav, &stt_url, None)
            .await
            .expect("transcribe raw ok");
        assert_eq!(res_raw.text, "привет мир");
        assert!(!res_raw.postprocessed);
    }

    #[tokio::test]
    async fn transcribe_rejects_non_wav_payload() {
        let err = transcribe_wav_bytes_local(
            b"not a wav file at all but long enough to pass minimal length check 1234567890",
            "http://127.0.0.1:8765/v1/audio/transcriptions",
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(err.status, StatusCode::BAD_REQUEST);
    }
}
