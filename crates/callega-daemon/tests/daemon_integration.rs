//! Интеграционные тесты `callega-daemon`: REST API (`tower::ServiceExt::oneshot`),
//! Bot Farm (N встреч, URL allowlist & dedup), CE Sandbox fail-closed,
//! SQLite FTS5 поиск, Services, Security (Origin/Host + SHA-256 Bearer + Audit),
//! и встроенный `/mcp` Streamable HTTP JSON-RPC 2.0.

use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::http::{header, Method, Request, StatusCode};
use axum::Router;
use callega_daemon::api::build_router;
use callega_daemon::db::Database;
use callega_daemon::hermes_bindings::MockHermesCli;
use callega_daemon::supervisor::{MockWorkerSpawner, ProcessWorkerSpawner};
use callega_daemon::AppState;
use callega_protocol::{BotMode, BotProfile, SandboxPolicy, VoiceModeConfig};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use tower::ServiceExt;

fn test_app() -> (tempfile::TempDir, Arc<AppState>, Router) {
    let tmp = tempfile::tempdir().expect("tempdir");
    let db = Arc::new(Database::open(tmp.path().join("callega.db")).expect("open sqlite"));
    let spawner = Arc::new(MockWorkerSpawner::new());
    let state = AppState::build(db, tmp.path().to_path_buf(), 47821, spawner).expect("state");
    let router = build_router(state.clone());
    (tmp, state, router)
}

async fn send_json(
    app: &Router,
    method: Method,
    uri: &str,
    body: Option<Value>,
    extra_headers: &[(&str, &str)],
) -> (StatusCode, Value) {
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .header(header::HOST, "127.0.0.1:47821");
    for (k, v) in extra_headers {
        builder = builder.header(*k, *v);
    }
    let req = match body {
        Some(val) => builder
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(val.to_string()))
            .expect("req"),
        None => builder.body(Body::empty()).expect("req"),
    };
    let resp = app.clone().oneshot(req).await.expect("oneshot");
    let status = resp.status();
    let bytes = resp.into_body().collect().await.expect("body").to_bytes();
    let json_val: Value = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap_or_else(|_| json!({ "raw": String::from_utf8_lossy(&bytes) }))
    };
    (status, json_val)
}

#[test]
fn startup_reconciles_stale_meetings() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("callega.db");
    let db = Arc::new(Database::open(&path).unwrap());
    let conn = rusqlite::Connection::open(path).unwrap();
    let old_end = "2025-01-02T00:00:00Z";
    for status in ["in_call", "joining", "lobby", "leaving", "error"] {
        conn.execute(
            "INSERT INTO meetings (id, url, normalized_url, platform, bot_profile_id, status,
                                   started_at, ended_at, artifacts_dir)
             VALUES (?1, 'url', 'url', 'google_meet', 'bot', ?1, '2025-01-01T00:00:00Z', ?2, 'dir')",
            rusqlite::params![status, (status == "leaving").then_some(old_end)],
        ).unwrap();
    }
    let before = chrono::Utc::now();
    let _state = AppState::build(db, tmp.path().to_owned(), 47821, Arc::new(MockWorkerSpawner::new())).unwrap();
    let row = |id: &str| -> (String, Option<String>) {
        conn.query_row("SELECT status, ended_at FROM meetings WHERE id = ?1", [id], |r| {
            Ok((r.get(0)?, r.get(1)?))
        }).unwrap()
    };
    for id in ["in_call", "joining", "lobby"] {
        let (status, end) = row(id);
        assert_eq!(status, "ended", "{id}");
        let end = chrono::DateTime::parse_from_rfc3339(&end.unwrap()).unwrap();
        assert!(end >= before && end <= chrono::Utc::now());
    }
    assert_eq!(row("leaving"), ("ended".into(), Some(old_end.into())));
    assert_eq!(row("error"), ("error".into(), None));
}

#[tokio::test]
async fn rest_api_full_meeting_lifecycle_farm_dedup_and_fts5_search() {
    let (_tmp, _state, app) = test_app();

    // 1. GET /health
    let (st, health) = send_json(&app, Method::GET, "/health", None, &[]).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(health["status"], "ok");
    assert_eq!(health["active_meetings"], 0);

    // 2. Allowlist отклоняет чужой домен и http://
    let (st, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/meetings/join",
        Some(json!({ "url": "https://meet.google.com.evil.com/abc-defg-hij" })),
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    let (st, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/meetings/join",
        Some(json!({ "url": "http://meet.google.com/abc-defg-hij" })),
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // 3. Подключаем 2 одновременные встречи (Google Meet + Yandex Telemost)
    let (st, m1) = send_json(
        &app,
        Method::POST,
        "/api/v1/meetings/join",
        Some(json!({ "url": "https://meet.google.com/abc-defg-hij", "title": "Архитектура Callega" })),
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let m1_id = m1["id"].as_str().expect("m1 id").to_string();

    let (st, m2) = send_json(
        &app,
        Method::POST,
        "/api/v1/meetings/join",
        Some(json!({ "url": "https://telemost.yandex.ru/j/555444333" })),
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let m2_id = m2["id"].as_str().expect("m2 id").to_string();

    // 4. Дедупликация по нормализованному URL без force -> 409 Conflict
    let (st, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/meetings/join",
        Some(json!({ "url": "https://MEET.GOOGLE.COM/ABC-DEFG-HIJ?authuser=0" })),
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);

    // 5. GET /api/v1/farm показывает обе активные встречи
    let (st, farm) = send_json(&app, Method::GET, "/api/v1/farm", None, &[]).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(farm["active_count"], 2);

    // 6. Say, Dialogue, Screen Capture в m1
    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/meetings/{m1_id}/say"),
        Some(json!({ "text": "Решили выпустить квантовый релиз Callega до пятницы." })),
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/meetings/{m1_id}/dialogue"),
        Some(json!({ "enabled": true, "standby": false })),
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/meetings/{m1_id}/screen-capture"),
        None,
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Даём mock-воркеру обработать команды
    tokio::time::sleep(Duration::from_millis(80)).await;

    // 7. Чтение транскрипта, слайдов и FTS5-поиск
    let (st, tr) = send_json(
        &app,
        Method::GET,
        &format!("/api/v1/meetings/{m1_id}/transcript"),
        None,
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(tr["count"], 1);

    let (st, sc) = send_json(
        &app,
        Method::GET,
        &format!("/api/v1/meetings/{m1_id}/screens"),
        None,
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(sc["count"], 1);

    let (st, search) = send_json(
        &app,
        Method::GET,
        "/api/v1/search?q=Callega",
        None,
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(search["count"], 1);
    assert_eq!(search["hits"][0]["utterance"]["meeting_id"], m1_id);

    // 8. Генерация и чтение Proactive Summary
    let (st, sum_post) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/meetings/{m1_id}/summary"),
        None,
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(sum_post["meeting_id"], m1_id);
    assert!(!sum_post["key_decisions"].as_array().unwrap().is_empty());

    let (st, sum_get) = send_json(
        &app,
        Method::GET,
        &format!("/api/v1/meetings/{m1_id}/summary"),
        None,
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(sum_get["meeting_id"], m1_id);

    // 9. Leave обе встречи
    let (st, left1) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/meetings/{m1_id}/leave"),
        Some(json!({ "reason": "test_complete" })),
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(left1["status"], "ended");

    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/meetings/{m2_id}/leave"),
        None,
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, list) = send_json(&app, Method::GET, "/api/v1/meetings", None, &[]).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(list["count"], 2);
}

#[tokio::test]
async fn duplicate_bot_name_returns_conflict_on_create_and_rename() {
    let (tmp, state, app) = test_app();
    let mut bot = BotProfile::new("second", "Второй", BotMode::CallegaBuiltIn);
    bot.id = "bot_second".into();
    let existing_name = state.db.list_bot_profiles().unwrap()[0].name.clone();
    let mut duplicate = bot.clone();
    duplicate.name = existing_name;
    let yaml = tmp.path().join("bots").join(&bot.id).join("bot.yaml");
    let assert_conflict = |(status, body): (StatusCode, Value)| {
        assert_eq!(status, StatusCode::CONFLICT, "{body}");
        assert_eq!(body["code"], "bot_name_conflict");
        assert_eq!(body["error"], "Бот с таким именем/идентификатором уже существует");
    };
    assert_conflict(send_json(&app, Method::POST, "/api/v1/bots", Some(json!(duplicate)), &[]).await);
    assert!(!yaml.exists());

    let (status, _) = send_json(&app, Method::POST, "/api/v1/bots", Some(json!(bot)), &[]).await;
    assert_eq!(status, StatusCode::OK);
    let original = std::fs::read(&yaml).unwrap();
    assert_conflict(send_json(&app, Method::PUT, "/api/v1/bots/bot_second", Some(json!(duplicate)), &[]).await);
    assert_eq!(std::fs::read(&yaml).unwrap(), original);
    assert_eq!(state.db.get_bot_profile(&bot.id).unwrap().unwrap().name, bot.name);
}

#[tokio::test]
async fn bots_crud_enforces_fail_closed_ce_sandbox_and_rejects_traversal() {
    let (tmp, state, app) = test_app();

    // 1. Дефолтные профили уже просидированы
    let (st, list) = send_json(&app, Method::GET, "/api/v1/bots", None, &[]).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(list["count"], 2);

    // 2. Ослабленный CallegaBuiltIn с allow_shell=true -> 403 Forbidden (fail-closed!)
    let mut unsafe_bot = BotProfile::built_in_default();
    unsafe_bot.id = "bot_unsafe_shell".to_string();
    unsafe_bot.name = "unsafe-shell".to_string();
    unsafe_bot.sandbox = SandboxPolicy {
        isolated_to_config_dir: true,
        allowed_tools: vec!["meeting_read".to_string()],
        allow_host_fs: false,
        allow_shell: true,
    };
    let (st, err_body) = send_json(
        &app,
        Method::POST,
        "/api/v1/bots",
        Some(serde_json::to_value(&unsafe_bot).unwrap()),
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    assert_eq!(err_body["code"], "sandbox_policy_violation");
    assert!(state.db.get_bot_profile(&unsafe_bot.id).unwrap().is_none());

    // 3. Path traversal в bot.id -> 400 Bad Request
    let mut traversal_bot = BotProfile::built_in_default();
    traversal_bot.id = "../../evil".to_string();
    traversal_bot.name = "evil-path".to_string();
    let (st, err_body) = send_json(
        &app,
        Method::POST,
        "/api/v1/bots",
        Some(serde_json::to_value(&traversal_bot).unwrap()),
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    assert_eq!(err_body["code"], "sandbox_path_rejected");

    // 4. Валидный CallegaBuiltIn создаёт bot.yaml / instructions.md / tools.json
    let mut valid_bot = BotProfile::new("standup-ce", "Каллега Стенд-ап", BotMode::CallegaBuiltIn);
    valid_bot.id = "bot_standup_ce".to_string();
    valid_bot.instructions = "Фиксируй блокеры команды.".to_string();
    let (st, created) = send_json(
        &app,
        Method::POST,
        "/api/v1/bots",
        Some(serde_json::to_value(&valid_bot).unwrap()),
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(created["sandbox_verification"]["enforced"], true);
    assert!(tmp.path().join("bots").join("bot_standup_ce").join("bot.yaml").exists());
    assert!(tmp.path().join("bots").join("bot_standup_ce").join("instructions.md").exists());
    assert!(tmp.path().join("bots").join("bot_standup_ce").join("tools.json").exists());

    // 5. PUT + DELETE профиля
    valid_bot.display_name = "Каллега v2".to_string();
    let (st, updated) = send_json(
        &app,
        Method::PUT,
        "/api/v1/bots/bot_standup_ce",
        Some(serde_json::to_value(&valid_bot).unwrap()),
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(updated["profile"]["display_name"], "Каллега v2");

    let (st, _) = send_json(&app, Method::DELETE, "/api/v1/bots/bot_standup_ce", None, &[]).await;
    assert_eq!(st, StatusCode::OK);
}

#[tokio::test]
async fn security_origin_host_bearer_scopes_and_mcp_snippets() {
    let (_tmp, _state, app) = test_app();

    // 1. Запрещённые Origin и Host отклоняются с 403
    let (st, _) = send_json(
        &app,
        Method::GET,
        "/health",
        None,
        &[("origin", "https://evil.example")],
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, _) = send_json(&app, Method::GET, "/health", None, &[("origin", "null")]).await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let req = Request::builder()
        .method(Method::GET)
        .uri("/health")
        .header(header::HOST, "attacker.local:47821")
        .body(Body::empty())
        .unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::FORBIDDEN);

    // 2. Доверенный Origin Tauri разрешён
    let (st, _) = send_json(
        &app,
        Method::GET,
        "/health",
        None,
        &[("origin", "tauri://localhost")],
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // 3. Создание read-only Bearer-токена и проверка скоупов
    let (st, tok) = send_json(
        &app,
        Method::POST,
        "/api/v1/tokens",
        Some(json!({ "label": "readonly-agent", "scopes": ["read"] })),
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let token_id = tok["token_id"].as_str().unwrap().to_string();
    let bearer = format!("Bearer {}", tok["plaintext_once"].as_str().unwrap());

    // Чтение с read-only токеном -> 200 OK
    let (st, _) = send_json(
        &app,
        Method::GET,
        "/api/v1/farm",
        None,
        &[("authorization", &bearer)],
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Join с read-only токеном -> 403 Forbidden + запись denied в аудите
    let (st, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/meetings/join",
        Some(json!({ "url": "https://meet.google.com/abc-defg-hij" })),
        &[("authorization", &bearer)],
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Отзыв токена -> 401 Unauthorized
    let (st, _) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/v1/tokens/{token_id}"),
        None,
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = send_json(
        &app,
        Method::GET,
        "/api/v1/farm",
        None,
        &[("authorization", &bearer)],
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    // 4. 1-click MCP snippets
    let (st, snippets) = send_json(&app, Method::GET, "/api/v1/mcp/snippets", None, &[]).await;
    assert_eq!(st, StatusCode::OK);
    assert!(snippets["hermes"]["snippet"].as_str().unwrap().contains("mcp_servers:"));
    assert!(snippets["claude_desktop"]["snippet"].as_str().unwrap().contains("callega-mcp"));
    assert!(snippets["cursor"]["snippet"].as_str().unwrap().contains("http://127.0.0.1:47821/mcp"));
}

#[tokio::test]
async fn tailscale_management_rejects_even_admin_tokens() {
    let (_tmp, state, app) = test_app();
    let admin = state.security.create_token("admin", vec!["admin".into()]).unwrap();
    let auth = format!("Bearer {}", admin.plaintext_once);
    for (method, action) in [
        (Method::GET, "status"),
        (Method::POST, "enable"),
        (Method::POST, "disable"),
    ] {
        let uri = format!("/api/v1/remote/tailscale/{action}");
        let (status, _) = send_json(&app, method.clone(), &uri, None, &[("authorization", &auth)]).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let (status, _) = send_json(&app, method, &uri, None, &[("x-forwarded-for", "192.0.2.1")]).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
    }
    assert_eq!(state.security.list_tokens().unwrap().len(), 1);
}

#[tokio::test]
async fn remote_pairing_is_local_only_and_tokens_are_scoped() {
    use axum::extract::ConnectInfo;
    let (_tmp, state, app) = test_app();
    let uri = "/api/v1/remote/pairing";
    let (status, pair) = send_json(&app, Method::POST, uri, None, &[]).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(pair["scopes"], json!(["read", "join", "speak"]));
    assert_eq!(pair["local_url"], "http://127.0.0.1:47821");
    assert!(pair["lan_urls"].is_array());
    assert!(pair["telegram_webapp_hint"].is_string());
    let token = pair["token"].as_str().unwrap();
    let record = state.security.verify_bearer(token).unwrap();
    assert_eq!(record.id, pair["token_id"]);
    assert_eq!(record.scopes, ["read", "join", "speak"]);
    let bearer = format!("Bearer {token}");
    assert_eq!(send_json(&app, Method::POST, uri, None, &[("authorization", &bearer)]).await.0,
        StatusCode::FORBIDDEN);
    let peer = ConnectInfo("192.0.2.10:45678".parse::<std::net::SocketAddr>().unwrap());
    for (path, auth, expected) in [
        ("/health", None, StatusCode::UNAUTHORIZED),
        ("/api/v1/farm", Some("Basic invalid"), StatusCode::UNAUTHORIZED),
        ("/api/v1/farm", Some(bearer.as_str()), StatusCode::OK),
        ("/mcp", None, StatusCode::UNAUTHORIZED),
        ("/ws/v1/events", None, StatusCode::UNAUTHORIZED),
        (uri, None, StatusCode::UNAUTHORIZED),
        (uri, Some(bearer.as_str()), StatusCode::FORBIDDEN),
    ] {
        let mut req = Request::builder().uri(path).header(header::HOST, "localhost:47821")
            .extension(peer);
        if path == uri || path == "/mcp" { req = req.method(Method::POST); }
        if let Some(auth) = auth { req = req.header(header::AUTHORIZATION, auth); }
        let resp = app.clone().oneshot(req.body(Body::empty()).unwrap()).await.unwrap();
        assert_eq!(resp.status(), expected, "{path}");
    }
    assert_eq!(state.security.list_tokens().unwrap().len(), 1);
}

#[tokio::test]
async fn stt_catalog_selects_only_known_models_and_persists_in_sqlite() {
    let (tmp, state, app) = test_app();
    assert_eq!(send_json(&app, Method::GET, "/v1/models", None, &[]).await.0, StatusCode::SERVICE_UNAVAILABLE);
    let uri = "/api/v1/services/stt/models";
    let select = "/api/v1/services/stt/models/select";
    let (status, catalog) = send_json(&app, Method::GET, uri, None, &[]).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(catalog["selected_model_id"], "gigaam-v4");
    let models = catalog["models"].as_array().unwrap();
    assert_eq!(models.len(), 4);
    assert_eq!(models[0], json!({
        "id":"gigaam-v4", "name":"GigaAM v4", "ru_quality":"Отлично (SOTA RU)",
        "speed_tier":"Очень быстро", "size_mb":243, "languages":"RU / EN",
        "runtime":"transcribe_cpp", "default":true, "recommended":true,
        "installed":false,"downloading":false,"download_progress_pct":0,
        "downloaded_bytes":0,"total_bytes":255_076_352,"error":null
    }));
    let reader = state.security.create_token("reader", vec!["read".into()]).unwrap();
    let auth = format!("Bearer {}", reader.plaintext_once);
    let headers = [("authorization", auth.as_str())];
    let choice = Some(json!({"model_id":"whisper-small"}));
    assert_eq!(send_json(&app, Method::POST, select, choice, &headers).await.0, StatusCode::FORBIDDEN);
    for id in ["whisper-small", "whisper-large-v3-turbo", "parakeet-tdt-v3"] {
        let choice = Some(json!({"model_id":id}));
        let (status, updated) = send_json(&app, Method::POST, select, choice, &[]).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(updated["selected_model_id"], id);
        assert_eq!(updated["models"], catalog["models"]);
    }
    let invalid = Some(json!({"model_id":"unknown"}));
    assert_eq!(send_json(&app, Method::POST, select, invalid, &[]).await.0, StatusCode::BAD_REQUEST);
    let reopened = Database::open(tmp.path().join("callega.db")).unwrap();
    let cfg = reopened.get_service_config().unwrap();
    assert_eq!(cfg.stt.model.as_deref(), Some("parakeet-tdt-v3"));
    let (status, current) = send_json(&app, Method::GET, uri, None, &headers).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(current["selected_model_id"], "parakeet-tdt-v3");
}

#[tokio::test]
async fn manual_dictation_accepts_read_or_speak_only() {
    let (_tmp, state, app) = test_app();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/v1", listener.local_addr().unwrap());
    let mock = Router::new().route("/v1/audio/transcriptions", axum::routing::post(
        |body: axum::body::Bytes| async move {
            assert!(String::from_utf8_lossy(&body).contains("whisper-1"));
            axum::Json(json!({"text":"ok"}))
        }));
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap(); });
    let mut config = state.services.get_config().unwrap();
    config.stt.mode = callega_protocol::SttMode::Manual;
    config.stt.model = Some("whisper-1".into());
    config.stt.endpoint = Some(endpoint);
    state.services.update_config(config).unwrap();
    for (scope, expected) in [("read", StatusCode::OK), ("speak", StatusCode::OK), ("join", StatusCode::FORBIDDEN)] {
        let token = state.security.create_token(scope, vec![scope.into()]).unwrap();
        let mut wav = vec![0u8; 64];
        wav[..4].copy_from_slice(b"RIFF");
        wav[8..12].copy_from_slice(b"WAVE");
        let req = Request::post("/api/v1/dictation/transcribe?postprocess=false")
            .header(header::AUTHORIZATION, format!("Bearer {}", token.plaintext_once))
            .body(Body::from(wav)).unwrap();
        let resp = app.clone().oneshot(req).await.unwrap();
        assert_eq!(resp.status(), expected);
    }
}

#[tokio::test]
async fn cloud_api_masks_preserves_and_protects_stt_key() {
    let (_tmp, state, app) = test_app();
    let uri = "/api/v1/services/config";
    let config = json!({"stt":{"mode":"cloud_api", "provider":"openai", "api_key":"test-key",
        "endpoint":"https://example.org/v1", "model":"whisper-1"}});
    let (status, saved) = send_json(&app, Method::PUT, uri, Some(config), &[]).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(saved["stt"]["api_key"], "***");
    let (_, mut fetched) = send_json(&app, Method::GET, uri, None, &[]).await;
    assert_eq!(fetched["stt"]["api_key"], "***");
    for omit in [false, true] {
        if omit { fetched["stt"].as_object_mut().unwrap().remove("api_key"); }
        let (status, _) = send_json(&app, Method::PUT, uri, Some(fetched.clone()), &[]).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(state.services.get_config().unwrap().stt.api_key.as_deref(), Some("test-key"));
    }
    let scoped = state.security.create_token("phone", vec!["join".into()]).unwrap();
    fetched["stt"]["endpoint"] = json!("https://other.example");
    let (status, _) = send_json(&app, Method::PUT, uri, Some(fetched),
        &[("authorization", &format!("Bearer {}", scoped.plaintext_once))]).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn services_config_health_and_install_dry_run() {
    let (_tmp, _state, app) = test_app();

    // PUT /api/v1/services/config с маскированием api_key
    let (st, saved) = send_json(
        &app,
        Method::PUT,
        "/api/v1/services/config",
        Some(json!({
            "stt": { "mode": "manual", "endpoint": "http://127.0.0.1:8765", "model": "gigaam-v4" },
            "tts": { "mode": "local_one_click", "voice": "ru_m5" },
            "llm": { "endpoint": "http://127.0.0.1:8000/v1", "model": "qwen3", "api_key": "sk-secret-key" }
        })),
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(saved["llm"]["api_key"], "***");
    assert_eq!(saved["stt"]["mode"], "manual");

    let (st, fetched) = send_json(&app, Method::GET, "/api/v1/services/config", None, &[]).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(fetched["llm"]["api_key"], "***");

    // POST /api/v1/services/install-local-stt (dry_run)
    let (st, prov) = send_json(
        &app,
        Method::POST,
        "/api/v1/services/install-local-stt",
        Some(json!({ "dry_run": true })),
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(prov["compose_file"].as_str().unwrap().contains("docker-compose.local-speech.yml"));
}

#[tokio::test]
async fn mcp_jsonrpc_tools_list_and_strict_explicit_meeting_id_calls() {
    let (_tmp, _state, app) = test_app();

    // 1. initialize
    let (st, init) = send_json(
        &app,
        Method::POST,
        "/mcp",
        Some(json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": { "clientInfo": { "name": "hermes-test" } }
        })),
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(init["result"]["serverInfo"]["name"], "callega-daemon");

    // 2. tools/list содержит все 9 тулов
    let (st, list) = send_json(
        &app,
        Method::POST,
        "/mcp",
        Some(json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} })),
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let tools = list["result"]["tools"].as_array().expect("tools array");
    let names: Vec<&str> = tools.iter().filter_map(|t| t["name"].as_str()).collect();
    for expected in [
        "callega_join",
        "callega_status",
        "callega_farm_list",
        "callega_transcript",
        "callega_screens",
        "callega_say",
        "callega_dialogue",
        "callega_summary",
        "callega_leave",
    ] {
        assert!(names.contains(&expected), "missing MCP tool {expected}");
    }

    // 3. callega_join через /mcp
    let (st, joined) = send_json(
        &app,
        Method::POST,
        "/mcp",
        Some(json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {
                "name": "callega_join",
                "arguments": { "url": "https://meet.google.com/mcp-test-xyz" }
            }
        })),
        &[("x-callega-agent-name", "hermes-agent")],
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(joined["result"]["isError"], false);
    let mid = joined["result"]["structuredContent"]["id"]
        .as_str()
        .expect("meeting_id")
        .to_string();

    // 4. Отказ при пропущенном meeting_id в callega_say и callega_leave (никакой автоподстановки!)
    let (st, missing_say) = send_json(
        &app,
        Method::POST,
        "/mcp",
        Some(json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {
                "name": "callega_say",
                "arguments": { "text": "Без id" }
            }
        })),
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(missing_say["result"]["isError"], true);

    let (st, missing_leave) = send_json(
        &app,
        Method::POST,
        "/mcp",
        Some(json!({
            "jsonrpc": "2.0",
            "id": 5,
            "method": "tools/call",
            "params": {
                "name": "callega_leave",
                "arguments": {}
            }
        })),
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(missing_leave["result"]["isError"], true);

    // 5. callega_say + callega_transcript + callega_summary + callega_leave с явным meeting_id
    let (st, say_ok) = send_json(
        &app,
        Method::POST,
        "/mcp",
        Some(json!({
            "jsonrpc": "2.0",
            "id": 6,
            "method": "tools/call",
            "params": {
                "name": "callega_say",
                "arguments": { "meeting_id": mid, "text": "Договорились внедрить MCP сервер завтра." }
            }
        })),
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(say_ok["result"]["isError"], false);

    tokio::time::sleep(Duration::from_millis(60)).await;

    let (st, tr) = send_json(
        &app,
        Method::POST,
        "/mcp",
        Some(json!({
            "jsonrpc": "2.0",
            "id": 7,
            "method": "tools/call",
            "params": {
                "name": "callega_transcript",
                "arguments": { "meeting_id": mid }
            }
        })),
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(tr["result"]["structuredContent"]["count"], 1);

    let (st, sum) = send_json(
        &app,
        Method::POST,
        "/mcp",
        Some(json!({
            "jsonrpc": "2.0",
            "id": 8,
            "method": "tools/call",
            "params": {
                "name": "callega_summary",
                "arguments": { "meeting_id": mid }
            }
        })),
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(sum["result"]["isError"], false);
    assert!(!sum["result"]["structuredContent"]["key_decisions"]
        .as_array()
        .unwrap()
        .is_empty());

    let (st, left) = send_json(
        &app,
        Method::POST,
        "/mcp",
        Some(json!({
            "jsonrpc": "2.0",
            "id": 9,
            "method": "tools/call",
            "params": {
                "name": "callega_leave",
                "arguments": { "meeting_id": mid }
            }
        })),
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(left["result"]["structuredContent"]["status"], "ended");

    // 6. Проверяем, что все MCP-вызовы попали в GET /api/v1/audit
    let (st, audit) = send_json(&app, Method::GET, "/api/v1/audit", None, &[]).await;
    assert_eq!(st, StatusCode::OK);
    assert!(audit["count"].as_u64().unwrap() >= 6);
}

#[tokio::test]
async fn cors_preflight_and_headers_allow_trusted_and_reject_untrusted_origins() {
    let (_tmp, state, app) = test_app();

    // 1. OPTIONS preflight для доверенного Vite dev origin -> 204 No Content + CORS headers (без *)
    let req = Request::builder()
        .method(Method::OPTIONS)
        .uri("/api/v1/meetings/join")
        .header(header::HOST, "127.0.0.1:47821")
        .header(header::ORIGIN, "http://127.0.0.1:1420")
        .header("access-control-request-method", "POST")
        .header("access-control-request-headers", "content-type, x-callega-agent-name")
        .body(Body::empty())
        .unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::NO_CONTENT);
    assert_eq!(
        resp.headers()
            .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
            .and_then(|v| v.to_str().ok()),
        Some("http://127.0.0.1:1420")
    );
    let allow_methods = resp
        .headers()
        .get(header::ACCESS_CONTROL_ALLOW_METHODS)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    assert!(allow_methods.contains("POST") && allow_methods.contains("OPTIONS"));
    let allow_headers = resp
        .headers()
        .get(header::ACCESS_CONTROL_ALLOW_HEADERS)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    assert!(allow_headers.contains("Authorization") && allow_headers.contains("X-Callega-Agent-Name"));
    assert_eq!(
        resp.headers().get(header::VARY).and_then(|v| v.to_str().ok()),
        Some("Origin")
    );

    // 2. OPTIONS preflight для tauri://localhost -> 204 No Content
    let req_tauri = Request::builder()
        .method(Method::OPTIONS)
        .uri("/api/v1/farm")
        .header(header::HOST, "127.0.0.1:47821")
        .header(header::ORIGIN, "tauri://localhost")
        .body(Body::empty())
        .unwrap();
    let resp_tauri = app.clone().oneshot(req_tauri).await.unwrap();
    assert_eq!(resp_tauri.status(), StatusCode::NO_CONTENT);
    assert_eq!(
        resp_tauri
            .headers()
            .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
            .and_then(|v| v.to_str().ok()),
        Some("tauri://localhost")
    );

    // 3. OPTIONS preflight с чужого origin -> 403 Forbidden без Access-Control-Allow-Origin
    let req_evil = Request::builder()
        .method(Method::OPTIONS)
        .uri("/api/v1/meetings/join")
        .header(header::HOST, "127.0.0.1:47821")
        .header(header::ORIGIN, "https://evil.example")
        .body(Body::empty())
        .unwrap();
    let resp_evil = app.clone().oneshot(req_evil).await.unwrap();
    assert_eq!(resp_evil.status(), StatusCode::FORBIDDEN);
    assert!(resp_evil.headers().get(header::ACCESS_CONTROL_ALLOW_ORIGIN).is_none());

    // 4. Обычный GET /health с доверенным Origin -> 200 OK + CORS headers + daemon_epoch
    let req_get = Request::builder()
        .method(Method::GET)
        .uri("/health")
        .header(header::HOST, "127.0.0.1:47821")
        .header(header::ORIGIN, "http://127.0.0.1:1420")
        .body(Body::empty())
        .unwrap();
    let resp_get = app.clone().oneshot(req_get).await.unwrap();
    assert_eq!(resp_get.status(), StatusCode::OK);
    assert_eq!(
        resp_get
            .headers()
            .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
            .and_then(|v| v.to_str().ok()),
        Some("http://127.0.0.1:1420")
    );
    assert_eq!(
        resp_get.headers().get(header::VARY).and_then(|v| v.to_str().ok()),
        Some("Origin")
    );
    let bytes = resp_get.into_body().collect().await.unwrap().to_bytes();
    let health: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(health["daemon_epoch"].as_str(), Some(state.event_bus.daemon_epoch()));
    assert!(!state.event_bus.daemon_epoch().is_empty());
}

#[tokio::test]
async fn real_process_worker_dry_run_end_to_end_lifecycle() {
    let worker_bin = ProcessWorkerSpawner::discover_worker_bin();
    assert!(
        std::path::Path::new(&worker_bin).is_file() || worker_bin == "callega-worker",
        "discovered worker binary should exist: {worker_bin}"
    );

    let tmp = tempfile::tempdir().expect("tempdir");
    let db = Arc::new(Database::open(tmp.path().join("callega.db")).expect("open sqlite"));
    let spawner = Arc::new(ProcessWorkerSpawner::new(
        worker_bin,
        vec!["--dry-run".to_string()],
    ));
    let state = AppState::build(db, tmp.path().to_path_buf(), 47821, spawner).expect("state");
    let app = build_router(state.clone());

    // 1. Сохраняем ServiceConfig (с секретным api_key) — проверяем pass-through без утечек
    let (st, saved_cfg) = send_json(
        &app,
        Method::PUT,
        "/api/v1/services/config",
        Some(json!({
            "stt": { "mode": "manual", "endpoint": "http://127.0.0.1:8765", "model": "gigaam-v4" },
            "tts": { "mode": "manual", "endpoint": "http://127.0.0.1:8774", "voice": "ru_f1" },
            "llm": { "endpoint": "http://127.0.0.1:8000/v1", "model": "qwen3", "api_key": "sk-e2e-secret-do-not-leak" }
        })),
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(saved_cfg["llm"]["api_key"], "***");

    // 2. Join -> реальный процесс callega-worker --dry-run (Join -> Ready -> InCall)
    let (st, joined) = send_json(
        &app,
        Method::POST,
        "/api/v1/meetings/join",
        Some(json!({
            "url": "https://meet.google.com/abc-defg-hij",
            "title": "Real Process E2E"
        })),
        &[("origin", "http://127.0.0.1:1420")],
    )
    .await;
    assert_eq!(st, StatusCode::OK, "join response: {joined}");
    let mid = joined["id"].as_str().expect("meeting id").to_string();
    assert!(joined["worker_pid"].as_u64().unwrap_or(0) > 0);

    // Ждём события MeetingStatus(InCall) от реального Python-воркера
    let mut in_call = false;
    for _ in 0..40 {
        let (st, m) = send_json(&app, Method::GET, &format!("/api/v1/meetings/{mid}"), None, &[]).await;
        assert_eq!(st, StatusCode::OK);
        if m["meeting"]["status"] == "in_call" {
            assert!(!m["meeting"]["participants"].as_array().unwrap().is_empty());
            in_call = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(in_call, "real worker did not reach in_call status in time");

    // 3. Say -> ждёт реальный WorkerEvent::CommandResult { ok: true } от Python-воркера
    let (st, say_resp) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/meetings/{mid}/say"),
        Some(json!({ "text": "Привет из реального процесса callega-worker!" })),
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::OK, "say response: {say_resp}");
    assert_eq!(say_resp["ok"], true);

    // 4. Dialogue + CaptureScreen -> реальные CommandResult ACK
    let (st, dlg_resp) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/meetings/{mid}/dialogue"),
        Some(json!({ "enabled": true, "standby": false })),
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::OK, "dialogue response: {dlg_resp}");

    let (st, cap_resp) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/meetings/{mid}/screen-capture"),
        None,
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::OK, "screen-capture response: {cap_resp}");

    // 5. Реплика от Say должна сохраниться в SQLite через WorkerEvent::Utterance
    let mut saw_utterance = false;
    for _ in 0..30 {
        let (st, tr) = send_json(
            &app,
            Method::GET,
            &format!("/api/v1/meetings/{mid}/transcript"),
            None,
            &[],
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        if tr["count"].as_u64().unwrap_or(0) >= 1 {
            let text = tr["utterances"][0]["text"].as_str().unwrap_or_default();
            assert!(text.contains("Привет из реального процесса"));
            assert_eq!(tr["utterances"][0]["source"], "bot_say");
            saw_utterance = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(saw_utterance, "utterance from real worker was not persisted");

    // 6. Проверяем, что секрет api_key не утёк ни в одно событие EventBus
    let bus_dump = serde_json::to_string(&state.event_bus.replay_since(0, None)).unwrap();
    assert!(!bus_dump.contains("sk-e2e-secret-do-not-leak"));

    // 7. CE Sandbox runtime enforcement через реальный процесс: бот без meeting_say должен вернуть ошибку
    let mut readonly_bot = BotProfile::new("readonly-e2e", "Readonly Bot", BotMode::CallegaBuiltIn);
    readonly_bot.id = "bot_readonly_e2e".to_string();
    readonly_bot.sandbox = SandboxPolicy {
        isolated_to_config_dir: true,
        allowed_tools: vec!["meeting_read".to_string()],
        allow_host_fs: false,
        allow_shell: false,
    };
    let (st, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/bots",
        Some(serde_json::to_value(&readonly_bot).unwrap()),
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, joined_ro) = send_json(
        &app,
        Method::POST,
        "/api/v1/meetings/join",
        Some(json!({
            "url": "https://telemost.yandex.ru/j/9988776655",
            "bot_profile_id": "bot_readonly_e2e"
        })),
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::OK, "readonly join: {joined_ro}");
    let ro_id = joined_ro["id"].as_str().unwrap().to_string();

    let (st, denied_say) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/meetings/{ro_id}/say"),
        Some(json!({ "text": "Это запрещено политикой CE Sandbox" })),
        &[],
    )
    .await;
    assert_ne!(st, StatusCode::OK, "readonly bot must NOT succeed on say: {denied_say}");
    assert!(denied_say.to_string().contains("meeting_say"), "expected meeting_say denial, got: {denied_say}");

    // 7b. Voice Mode v1 live configure & emergency stop на реальном Python-процессе
    let (st, v_cur) = send_json(&app, Method::GET, &format!("/api/v1/meetings/{mid}/voice"), None, &[]).await;
    assert_eq!(st, StatusCode::OK, "get voice: {v_cur}");
    let rev = v_cur["effective_voice"]["voice_revision"].as_u64().unwrap_or(1);
    let on_call_cfg = VoiceModeConfig::on_call(vec!["Гермес".to_string()]);
    let (st, v_upd) = send_json(
        &app,
        Method::PUT,
        &format!("/api/v1/meetings/{mid}/voice"),
        Some(json!({
            "expected_voice_revision": rev,
            "config": on_call_cfg,
            "suspended": false
        })),
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::OK, "put voice: {v_upd}");
    assert_eq!(v_upd["effective_voice"]["config"]["preset_id"], "on_call");
    assert_eq!(v_upd["effective_voice"]["config"]["active_window_ms"], 10_000);

    let (st, v_stop) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/meetings/{mid}/voice/stop"),
        None,
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::OK, "voice stop: {v_stop}");
    assert_eq!(v_stop["emergency_muted"], true);

    // 8. Leave обеих встреч -> Ended + active_meetings == 0
    let (st, left1) = send_json(&app, Method::POST, &format!("/api/v1/meetings/{mid}/leave"), None, &[]).await;
    assert_eq!(st, StatusCode::OK, "leave 1: {left1}");
    assert_eq!(left1["status"], "ended");

    let (st, left2) = send_json(&app, Method::POST, &format!("/api/v1/meetings/{ro_id}/leave"), None, &[]).await;
    assert_eq!(st, StatusCode::OK, "leave 2: {left2}");
    assert_eq!(left2["status"], "ended");

    let (st, health) = send_json(&app, Method::GET, "/health", None, &[]).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(health["active_meetings"], 0);
}

#[tokio::test]
async fn voice_mode_presets_defaults_multi_bot_room_roster_and_floor_policy() {
    let (_tmp, state, app) = test_app();

    // 1. 3 канонических пресета + глобальные дефолты с optimistic concurrency
    let (st, presets) = send_json(&app, Method::GET, "/api/v1/voice/presets", None, &[]).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(presets["presets"].as_array().unwrap().len(), 3);

    let (st, defs) = send_json(&app, Method::GET, "/api/v1/voice/defaults", None, &[]).await;
    assert_eq!(st, StatusCode::OK);
    let rev = defs["revision"].as_u64().unwrap();
    let (st, defs2) = send_json(
        &app,
        Method::PUT,
        "/api/v1/voice/defaults",
        Some(json!({ "expected_revision": rev, "default_preset_id": "on_call" })),
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(defs2["default_preset_id"], "on_call");
    assert_eq!(defs2["revision"], rev + 1);

    // 2. Создаём два профиля с разными wake-фразами и один open_dialogue
    let mut bot_a = BotProfile::new("bot-hermes", "Гермес Бот", BotMode::CallegaBuiltIn);
    bot_a.id = "bot_hermes".to_string();
    bot_a.voice_config = VoiceModeConfig::on_call(vec!["Гермес".to_string()]);
    let (st, _) = send_json(&app, Method::POST, "/api/v1/bots", Some(serde_json::to_value(&bot_a).unwrap()), &[]).await;
    assert_eq!(st, StatusCode::OK);

    let mut bot_b = BotProfile::new("bot-boris", "Борис Секретарь", BotMode::CallegaBuiltIn);
    bot_b.id = "bot_boris".to_string();
    bot_b.voice_config = VoiceModeConfig::on_call(vec!["Борис".to_string()]);
    let (st, _) = send_json(&app, Method::POST, "/api/v1/bots", Some(serde_json::to_value(&bot_b).unwrap()), &[]).await;
    assert_eq!(st, StatusCode::OK);

    let mut bot_open1 = BotProfile::new("bot-open1", "Опен Один", BotMode::CallegaBuiltIn);
    bot_open1.id = "bot_open1".to_string();
    bot_open1.voice_config = VoiceModeConfig::open_dialogue();
    let (st, _) = send_json(&app, Method::POST, "/api/v1/bots", Some(serde_json::to_value(&bot_open1).unwrap()), &[]).await;
    assert_eq!(st, StatusCode::OK);

    let mut bot_open2 = BotProfile::new("bot-open2", "Опен Два", BotMode::CallegaBuiltIn);
    bot_open2.id = "bot_open2".to_string();
    bot_open2.voice_config = VoiceModeConfig::open_dialogue();
    let (st, _) = send_json(&app, Method::POST, "/api/v1/bots", Some(serde_json::to_value(&bot_open2).unwrap()), &[]).await;
    assert_eq!(st, StatusCode::OK);

    // 3. Два бота с разными wake-фразами заходят в одну комнату Telemost (force=true)
    let (st, j1) = send_json(
        &app,
        Method::POST,
        "/api/v1/meetings/join",
        Some(json!({ "url": "https://telemost.yandex.ru/j/777888999", "bot_profile_id": "bot_hermes" })),
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::OK, "j1: {j1}");
    let m1 = j1["id"].as_str().unwrap().to_string();

    let (st, j2) = send_json(
        &app,
        Method::POST,
        "/api/v1/meetings/join",
        Some(json!({
            "url": "https://telemost.360.yandex.ru/j/777888999",
            "bot_profile_id": "bot_boris",
            "force": true
        })),
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::OK, "j2: {j2}");
    let m2 = j2["id"].as_str().unwrap().to_string();

    // Оба бота находятся в одной комнате и видят друг друга в ростерe комнаты
    let (st, v1) = send_json(&app, Method::GET, &format!("/api/v1/meetings/{m1}/voice"), None, &[]).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(v1["room_bots"].as_array().unwrap().len(), 2, "room_bots: {v1}");

    // 4. Один open_dialogue разрешён, а второй open_dialogue в той же комнате отклоняется (409 room_open_conflict)
    let (st, j_open1) = send_json(
        &app,
        Method::POST,
        "/api/v1/meetings/join",
        Some(json!({
            "url": "https://telemost.yandex.ru/j/777888999",
            "bot_profile_id": "bot_open1",
            "force": true
        })),
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::OK, "j_open1: {j_open1}");
    let m_open1 = j_open1["id"].as_str().unwrap().to_string();

    let (st, j_open2) = send_json(
        &app,
        Method::POST,
        "/api/v1/meetings/join",
        Some(json!({
            "url": "https://telemost.yandex.ru/j/777888999",
            "bot_profile_id": "bot_open2",
            "force": true
        })),
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT, "second open bot must fail: {j_open2}");
    assert_eq!(j_open2["code"], "room_open_conflict");

    // 5. Emergency stop + resume-output
    let (st, _) = send_json(&app, Method::POST, &format!("/api/v1/meetings/{m1}/voice/stop"), None, &[]).await;
    assert_eq!(st, StatusCode::OK);
    // Пока latched emergency_muted -> say отбивается 409 emergency_muted
    let (st, blocked) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/meetings/{m1}/say"),
        Some(json!({ "text": "Не должен говорить" })),
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT, "say while emergency muted: {blocked}");
    assert_eq!(blocked["code"], "emergency_muted");

    let (st, resumed) = send_json(&app, Method::POST, &format!("/api/v1/meetings/{m1}/voice/resume-output"), None, &[]).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(resumed["emergency_muted"], false);

    // 6. Проверяем, что FloorChanged и VoiceState события публикуются в EventBus
    let _ = send_json(&app, Method::POST, &format!("/api/v1/meetings/{m1}/say"), Some(json!({ "text": "Проверка floor" })), &[]).await;
    let events_json = serde_json::to_string(&state.event_bus.replay_since(0, None)).unwrap();
    assert!(events_json.contains("voice_state"));

    // Cleanup
    for id in [m1, m2, m_open1] {
        let (st, _) = send_json(&app, Method::POST, &format!("/api/v1/meetings/{id}/leave"), None, &[]).await;
        assert_eq!(st, StatusCode::OK);
    }
}

#[tokio::test]
async fn hermes_one_click_binding_lifecycle_runtime_handshake_and_scoped_mcp() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let db = Arc::new(Database::open(tmp.path().join("callega.db")).expect("open sqlite"));
    let spawner = Arc::new(MockWorkerSpawner::new());
    let mock_cli = Arc::new(MockHermesCli::ready());
    let state = AppState::build_with_hermes_cli(
        db,
        tmp.path().to_path_buf(),
        47821,
        spawner,
        mock_cli.clone(),
    )
    .expect("state");
    let app = build_router(state.clone());

    // 1. GET /api/v1/hermes/status показывает локальный Hermes CLI = ready
    let (st, status) = send_json(&app, Method::GET, "/api/v1/hermes/status", None, &[]).await;
    assert_eq!(st, StatusCode::OK, "status: {status}");
    assert_eq!(status["discovery"]["status"], "ready");

    // 2. Создаём CallegaBuiltIn профиль и подключаем его в 1 клик (работает для любого BotMode!)
    let mut builtin = BotProfile::new("builtin-notes", "Секретарь Встреч", BotMode::CallegaBuiltIn);
    builtin.id = "bot_builtin_notes".to_string();
    // CE Sandbox оставляет только meeting_read и summary_create (без meeting_say!)
    builtin.sandbox = SandboxPolicy {
        isolated_to_config_dir: true,
        allowed_tools: vec!["meeting_read".to_string(), "summary_create".to_string()],
        allow_host_fs: false,
        allow_shell: false,
    };
    let (st, _) = send_json(&app, Method::POST, "/api/v1/bots", Some(serde_json::to_value(&builtin).unwrap()), &[]).await;
    assert_eq!(st, StatusCode::OK);

    // Запрос с admin-scope должен быть отклонён (422 invalid_scope)
    let (st, bad_scope) = send_json(
        &app,
        Method::POST,
        "/api/v1/hermes/bindings",
        Some(json!({
            "callega_profile_id": "bot_builtin_notes",
            "requested_scopes": ["read", "admin"]
        })),
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY, "bad_scope: {bad_scope}");

    // 1-click привязка без ручной правки YAML (запрашиваем read, join, speak, summary)
    let (st, created) = send_json(
        &app,
        Method::POST,
        "/api/v1/hermes/bindings",
        Some(json!({
            "callega_profile_id": "bot_builtin_notes",
            "requested_scopes": ["read", "join", "speak", "summary"]
        })),
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "created: {created}");
    let binding_id = created["binding"]["id"].as_str().unwrap().to_string();
    let server_name = created["binding"]["server_name"].as_str().unwrap().to_string();
    let raw_token = created["credential_once"].as_str().unwrap().to_string();
    assert_eq!(created["binding"]["status"], "configured");
    // Конфиг-запись Hermes НЕ содержит секретный токен и имеет sampling/elicitation disabled
    let cfg_entry = mock_cli
        .entries
        .lock()
        .unwrap()
        .get(&("default".to_string(), server_name.clone()))
        .cloned()
        .expect("entry written via hermes CLI");
    assert!(!cfg_entry.to_string().contains(&raw_token));
    assert_eq!(cfg_entry["sampling"]["enabled"], false);
    assert_eq!(cfg_entry["elicitation"]["enabled"], false);
    // CE Sandbox пересечение: meeting_say запрещён в профиле -> callega_say не включён!
    let inc_tools = cfg_entry["tools"]["include"].as_array().unwrap();
    assert!(!inc_tools.iter().any(|t| t == "callega_say"), "inc_tools: {inc_tools:?}");

    // 3. /api/v1/hermes/runtime без Bearer-токена отбивается fail-closed 401
    let (st, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/hermes/runtime",
        Some(json!({
            "binding_id": binding_id,
            "mcp_instance_id": "mcp_1",
            "phase": "initialized"
        })),
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    let auth_header = format!("Bearer {raw_token}");
    let auth = [("authorization", auth_header.as_str())];

    // Probe НЕ переводит в connected
    let (st, probe_ack) = send_json(
        &app,
        Method::POST,
        "/api/v1/hermes/runtime",
        Some(json!({
            "binding_id": binding_id,
            "mcp_instance_id": "mcp_probe",
            "phase": "probe"
        })),
        &auth,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(probe_ack["status"], "configured");

    // Реальный MCP handshake: initialized -> tools_listed переводит статус в connected
    let (st, init_ack) = send_json(
        &app,
        Method::POST,
        "/api/v1/hermes/runtime",
        Some(json!({
            "binding_id": binding_id,
            "mcp_instance_id": "mcp_live_1",
            "phase": "initialized"
        })),
        &auth,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "init_ack: {init_ack}");
    assert_eq!(init_ack["status"], "configured");

    let (st, tl_ack) = send_json(
        &app,
        Method::POST,
        "/api/v1/hermes/runtime",
        Some(json!({
            "binding_id": binding_id,
            "mcp_instance_id": "mcp_live_1",
            "phase": "tools_listed"
        })),
        &auth,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "tl_ack: {tl_ack}");
    assert_eq!(tl_ack["status"], "connected");

    // 4. Scoped MCP /mcp: tools/list не содержит callega_say, а вызов callega_say отбивается!
    let (st, list_resp) = send_json(
        &app,
        Method::POST,
        "/mcp",
        Some(json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" })),
        &auth,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let listed = list_resp["result"]["tools"].as_array().unwrap();
    assert!(!listed.iter().any(|t| t["name"] == "callega_say"));
    assert!(listed.iter().any(|t| t["name"] == "callega_transcript"));

    let (st, call_denied) = send_json(
        &app,
        Method::POST,
        "/mcp",
        Some(json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": { "name": "callega_say", "arguments": { "meeting_id": "m_any", "text": "Запрещено" } }
        })),
        &auth,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(call_denied["result"]["isError"], true);

    // Scoped Hermes binding НЕ может переопределить virtual_camera_avatar ни через REST, ни через /mcp.
    let (st, rest_cam_denied) = send_json(
        &app,
        Method::POST,
        "/api/v1/meetings/join",
        Some(json!({
            "url": "https://meet.google.com/abc-defg-hij",
            "virtual_camera_avatar": false
        })),
        &auth,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN, "rest_cam_denied: {rest_cam_denied}");
    assert_eq!(rest_cam_denied["code"], "binding_scope_denied");
    assert!(
        rest_cam_denied["error"]
            .as_str()
            .unwrap_or_default()
            .contains("virtual_camera_avatar"),
        "rest_cam_denied: {rest_cam_denied}"
    );

    let (st, mcp_cam_denied) = send_json(
        &app,
        Method::POST,
        "/mcp",
        Some(json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {
                "name": "callega_join",
                "arguments": {
                    "url": "https://meet.google.com/abc-defg-hij",
                    "virtual_camera_avatar": false
                }
            }
        })),
        &auth,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "mcp_cam_denied: {mcp_cam_denied}");
    assert_eq!(mcp_cam_denied["result"]["isError"], true);
    assert!(
        mcp_cam_denied["result"].to_string().contains("binding_scope_denied")
            && mcp_cam_denied["result"].to_string().contains("virtual_camera_avatar"),
        "mcp_cam_denied: {mcp_cam_denied}"
    );

    // 5. DELETE /api/v1/hermes/bindings/{id} отзывает токен и удаляет запись из Hermes CLI
    let (st, revoked) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/v1/hermes/bindings/{binding_id}"),
        None,
        &[],
    )
    .await;
    assert_eq!(st, StatusCode::OK, "revoked: {revoked}");
    assert_eq!(revoked["binding"]["status"], "revoked");
    assert!(!mock_cli
        .entries
        .lock()
        .unwrap()
        .contains_key(&("default".to_string(), server_name)));

    // Отозванный токен немедленно получает 401
    let (st, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/hermes/runtime",
        Some(json!({
            "binding_id": binding_id,
            "mcp_instance_id": "mcp_live_1",
            "phase": "heartbeat"
        })),
        &auth,
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);
}
