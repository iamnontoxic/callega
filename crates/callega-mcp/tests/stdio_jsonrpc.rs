//! In-process stdio JSON-RPC 2.0 интеграционные тесты `callega-mcp`
//! против mock-`callega-daemon` (axum), повторяющего контракты
//! `POST /mcp`, `GET /health` и REST-роутов реального daemon.

use std::sync::{Arc, Mutex};

use axum::extract::State;
use axum::http::HeaderMap;
use axum::response::Json;
use axum::routing::{get, post};
use axum::Router;
use serde_json::{json, Value};

use callega_mcp::attribution::Attribution;
use callega_mcp::daemon_client::{DaemonClient, DaemonError};
use callega_mcp::server::McpServer;
use callega_mcp::tools::tool_ok_envelope;

/// Записанный запрос в mock-daemon.
#[derive(Debug, Clone)]
struct Recorded {
    path: String,
    headers: Vec<(String, String)>,
    body: Value,
}

impl Recorded {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

type Log = Arc<Mutex<Vec<Recorded>>>;

fn record(log: &Log, path: &str, headers: &HeaderMap, body: Value) {
    let headers = headers
        .iter()
        .map(|(k, v)| (k.as_str().to_string(), v.to_str().unwrap_or("").to_string()))
        .collect();
    log.lock().unwrap().push(Recorded {
        path: path.to_string(),
        headers,
        body,
    });
}

/// Поднимает mock-daemon на случайном loopback-порту.
/// `with_mcp: false` — вариант «старого» daemon без `POST /mcp` (для REST fallback).
async fn spawn_mock(with_mcp: bool) -> (String, Log) {
    let log: Log = Arc::new(Mutex::new(Vec::new()));
    let mut router = Router::new()
        .route("/health", get(|| async { Json(json!({ "status": "ok", "service": "callega-daemon" })) }))
        .route("/api/v1/farm", get(farm_rest))
        .route("/api/v1/meetings/join", post(join_rest))
        .route("/api/v1/meetings/{id}/transcript", get(transcript_rest))
        .route("/api/v1/meetings/{id}/summary", get(summary_rest))
        .route("/api/v1/meetings/{id}/say", post(say_rest));
    if with_mcp {
        router = router.route("/mcp", post(mcp_handler));
    }
    let app = router.with_state(log.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    (format!("http://{addr}"), log)
}

async fn mcp_handler(State(log): State<Log>, headers: HeaderMap, Json(req): Json<Value>) -> Json<Value> {
    record(&log, "/mcp", &headers, req.clone());
    let id = req.get("id").cloned().unwrap_or(Value::Null);
    let name = req.pointer("/params/name").and_then(Value::as_str).unwrap_or("");
    let args = req
        .pointer("/params/arguments")
        .cloned()
        .unwrap_or_else(|| json!({}));
    let mid = args
        .get("meeting_id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let payload = match name {
        "callega_farm_list" => json!({
            "active_count": 2,
            "bots": [
                { "id": "mtg_aaa", "url": "https://meet.google.com/abc-defg-hij", "platform": "google_meet", "status": "active" },
                { "id": "mtg_bbb", "url": "https://telemost.yandex.ru/12345", "platform": "yandex_telemost", "status": "active" },
            ]
        }),
        "callega_transcript" => json!({
            "meeting_id": mid,
            "count": 1,
            "utterances": [ { "seq": 1, "speaker": "Alice", "text": "Привет, начинаем встречу." } ]
        }),
        "callega_summary" => json!({
            "meeting_id": mid,
            "summary": "Договорились о релизе в пятницу.",
            "action_plan": [ { "text": "Подготовить PR", "owner": "Bob", "priority": "high" } ]
        }),
        "callega_status" => json!({ "meeting": { "id": mid, "status": "active" }, "dialogue_state": "idle" }),
        "callega_say" => json!({ "ok": true, "meeting_id": mid, "request_id": "req_1" }),
        "callega_join" => json!({ "id": "mtg_new", "status": "joining", "url": args.get("url") }),
        _ => json!({ "echo": name }),
    };
    Json(json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": tool_ok_envelope(payload),
    }))
}

async fn farm_rest(State(log): State<Log>, headers: HeaderMap) -> Json<Value> {
    record(&log, "/api/v1/farm", &headers, json!({}));
    Json(json!({ "active_count": 1, "bots": [ { "id": "mtg_rest", "status": "active" } ] }))
}

async fn join_rest(
    State(log): State<Log>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    record(&log, "/api/v1/meetings/join", &headers, body);
    Json(json!({ "id": "mtg_rest_join", "status": "joining" }))
}

async fn transcript_rest(
    State(log): State<Log>,
    axum::extract::Path(id): axum::extract::Path<String>,
    headers: HeaderMap,
) -> Json<Value> {
    record(&log, "/api/v1/meetings/{id}/transcript", &headers, json!({}));
    Json(json!({
        "meeting_id": id,
        "count": 1,
        "utterances": [ { "seq": 1, "speaker": "Rest", "text": "REST-транскрипт." } ]
    }))
}

async fn summary_rest(
    State(log): State<Log>,
    axum::extract::Path(id): axum::extract::Path<String>,
    headers: HeaderMap,
) -> Json<Value> {
    record(&log, "/api/v1/meetings/{id}/summary", &headers, json!({}));
    Json(json!({ "meeting_id": id, "summary": "REST summary." }))
}

async fn say_rest(
    State(log): State<Log>,
    axum::extract::Path(id): axum::extract::Path<String>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    record(&log, "/api/v1/meetings/{id}/say", &headers, body);
    Json(json!({ "ok": true, "meeting_id": id, "request_id": "req_rest" }))
}

fn make_server(daemon_url: &str, attribution: Attribution) -> McpServer {
    McpServer::new(DaemonClient::new(daemon_url).unwrap(), attribution)
}

async fn call(server: &McpServer, request: Value) -> Value {
    let line = serde_json::to_string(&request).unwrap();
    let response = server.handle_line(&line).await.expect("expected a response");
    serde_json::from_str(&response).unwrap()
}

fn request(id: Value, method: &str, params: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params })
}

/// env-переменные глобальны — сериализуем тесты, которые их трогают.
static ENV_MUTEX: Mutex<()> = Mutex::new(());

#[tokio::test]
async fn full_stdio_session_against_mock_daemon() {
    let (url, log) = spawn_mock(true).await;
    let server = make_server(
        &url,
        Attribution {
            token: Some("test-token-123".into()),
            session_id: "ags_itest".into(),
            ..Default::default()
        },
    );

    // --- initialize: клиент представился ---
    let resp = call(
        &server,
        request(
            json!(1),
            "initialize",
            json!({ "clientInfo": { "name": "hermes-agent", "version": "5.3" }, "protocolVersion": "2025-03-26" }),
        ),
    )
    .await;
    assert_eq!(resp["id"], json!(1));
    assert!(resp.get("error").is_none());
    assert_eq!(resp["result"]["protocolVersion"], json!("2025-03-26"));
    assert_eq!(resp["result"]["serverInfo"]["name"], json!("callega-mcp"));
    for cap in ["tools", "resources", "prompts"] {
        assert!(resp["result"]["capabilities"][cap].is_object());
    }

    // notifications/initialized — без ответа.
    assert!(server
        .handle_line(r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#)
        .await
        .is_none());

    // --- ping ---
    let resp = call(&server, request(json!(2), "ping", json!({}))).await;
    assert_eq!(resp["result"], json!({}));

    // --- tools/list: ровно 9 callega_* тулов ---
    let resp = call(&server, request(json!(3), "tools/list", json!({}))).await;
    let tools = resp["result"]["tools"].as_array().unwrap().clone();
    assert_eq!(tools.len(), 9);
    let names: Vec<&str> = tools
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    for expected in [
        "callega_join",
        "callega_farm_list",
        "callega_status",
        "callega_transcript",
        "callega_screens",
        "callega_say",
        "callega_dialogue",
        "callega_summary",
        "callega_leave",
    ] {
        assert!(names.contains(&expected), "missing {expected}");
    }

    // --- resources/list: 2 активных бота × 3 ресурса ---
    let resp = call(&server, request(json!(4), "resources/list", json!({}))).await;
    let resources = resp["result"]["resources"].as_array().unwrap().clone();
    assert_eq!(resources.len(), 6);
    let uris: Vec<&str> = resources.iter().filter_map(|r| r["uri"].as_str()).collect();
    for expected in [
        "meeting://mtg_aaa/transcript",
        "meeting://mtg_aaa/screens",
        "meeting://mtg_aaa/summary",
        "meeting://mtg_bbb/transcript",
        "meeting://mtg_bbb/screens",
        "meeting://mtg_bbb/summary",
    ] {
        assert!(uris.contains(&expected), "missing resource {expected}");
    }

    // --- prompts/list: 3 промпта ---
    let resp = call(&server, request(json!(5), "prompts/list", json!({}))).await;
    let prompts = resp["result"]["prompts"].as_array().unwrap().clone();
    assert_eq!(prompts.len(), 3);
    let prompt_names: Vec<&str> = prompts.iter().filter_map(|p| p["name"].as_str()).collect();
    for expected in ["meeting_minutes", "meeting_qa", "voice_assistant_brief"] {
        assert!(prompt_names.contains(&expected));
    }

    // --- prompts/get: voice_assistant_brief ---
    let resp = call(
        &server,
        request(
            json!(6),
            "prompts/get",
            json!({ "name": "voice_assistant_brief", "arguments": { "meeting_id": "mtg_aaa" } }),
        ),
    )
    .await;
    let text = resp
        .pointer("/result/messages/0/content/text")
        .and_then(Value::as_str)
        .unwrap();
    assert!(text.contains("mtg_aaa"));
    assert!(text.contains("Summary"));
    assert!(text.contains("Action Plan"));

    // --- tools/call через POST /mcp с заголовками атрибуции ---
    let resp = call(
        &server,
        request(
            json!(7),
            "tools/call",
            json!({ "name": "callega_farm_list", "arguments": {} }),
        ),
    )
    .await;
    assert!(resp.get("error").is_none(), "unexpected error: {resp}");
    assert_eq!(resp["id"], json!(7));
    assert_eq!(resp["result"]["isError"], json!(false));
    assert_eq!(resp["result"]["structuredContent"]["active_count"], json!(2));

    // Проверяем, что mock получил заголовки атрибуции Agent Audit Trail.
    let mcp_calls: Vec<Recorded> = log
        .lock()
        .unwrap()
        .iter()
        .filter(|r| r.path == "/mcp")
        .cloned()
        .collect();
    let farm_call = mcp_calls
        .iter()
        .find(|r| r.body.pointer("/params/name") == Some(&json!("callega_farm_list")))
        .expect("farm_list must go through POST /mcp");
    assert_eq!(farm_call.header("x-callega-agent"), Some("hermes-agent"));
    assert_eq!(farm_call.header("x-callega-agent-name"), Some("hermes-agent"));
    assert_eq!(farm_call.header("x-callega-client-version"), Some("5.3"));
    assert_eq!(farm_call.header("authorization"), Some("Bearer test-token-123"));
    assert_eq!(farm_call.header("x-callega-session-id"), Some("ags_itest"));

    // --- tools/call per-meeting тула через /mcp ---
    let resp = call(
        &server,
        request(
            json!(8),
            "tools/call",
            json!({ "name": "callega_transcript", "arguments": { "meeting_id": "mtg_aaa" } }),
        ),
    )
    .await;
    assert_eq!(resp["result"]["isError"], json!(false));
    assert_eq!(
        resp["result"]["structuredContent"]["utterances"][0]["speaker"],
        json!("Alice")
    );

    // --- resources/read: meeting://<id>/transcript ---
    let resp = call(
        &server,
        request(
            json!(9),
            "resources/read",
            json!({ "uri": "meeting://mtg_aaa/transcript" }),
        ),
    )
    .await;
    assert!(resp.get("error").is_none(), "unexpected error: {resp}");
    let contents = resp["result"]["contents"].as_array().unwrap().clone();
    assert_eq!(contents.len(), 1);
    assert_eq!(contents[0]["uri"], json!("meeting://mtg_aaa/transcript"));
    assert_eq!(contents[0]["mimeType"], json!("application/json"));
    let text = contents[0]["text"].as_str().unwrap();
    assert!(text.contains("Привет, начинаем встречу."));
    // resources/read дёргает callega_transcript с явным meeting_id.
    let transcript_calls: Vec<Recorded> = log
        .lock()
        .unwrap()
        .iter()
        .filter(|r| {
            r.path == "/mcp" && r.body.pointer("/params/name") == Some(&json!("callega_transcript"))
        })
        .cloned()
        .collect();
    assert!(transcript_calls.len() >= 2); // tools/call + resources/read
    assert_eq!(
        transcript_calls.last().unwrap().body.pointer("/params/arguments/meeting_id"),
        Some(&json!("mtg_aaa"))
    );
}

#[tokio::test]
async fn tools_call_requires_explicit_meeting_id_locally() {
    let (url, log) = spawn_mock(true).await;
    let server = make_server(&url, Attribution::default());

    // Отсутствует meeting_id → tool-error без похода в daemon.
    let resp = call(
        &server,
        request(
            json!(1),
            "tools/call",
            json!({ "name": "callega_status", "arguments": {} }),
        ),
    )
    .await;
    assert_eq!(resp["result"]["isError"], json!(true));
    let text = resp["result"]["content"][0]["text"].as_str().unwrap();
    assert!(text.contains("meeting_id"));
    assert!(text.contains("callega_farm_list"));

    // Пустой/пробельный meeting_id — то же самое.
    for bad in ["", "   "] {
        let resp = call(
            &server,
            request(
                json!(2),
                "tools/call",
                json!({ "name": "callega_leave", "arguments": { "meeting_id": bad } }),
            ),
        )
        .await;
        assert_eq!(resp["result"]["isError"], json!(true));
    }
    // В daemon не ходили.
    assert!(log.lock().unwrap().is_empty());
}

#[tokio::test]
async fn tools_call_unknown_tool_and_missing_name() {
    let (url, _log) = spawn_mock(true).await;
    let server = make_server(&url, Attribution::default());

    let resp = call(
        &server,
        request(
            json!(1),
            "tools/call",
            json!({ "name": "callega_teleport", "arguments": {} }),
        ),
    )
    .await;
    assert_eq!(resp["error"]["code"], json!(-32602));
    assert!(resp["error"]["message"].as_str().unwrap().contains("Unknown tool"));

    let resp = call(&server, request(json!(2), "tools/call", json!({}))).await;
    assert_eq!(resp["error"]["code"], json!(-32602));
}

#[tokio::test]
async fn resources_read_rejects_invalid_uri() {
    let (url, _log) = spawn_mock(true).await;
    let server = make_server(&url, Attribution::default());

    for bad in ["meeting://", "meeting://mtg_1", "meeting://mtg_1/chat", "file:///etc/passwd"] {
        let resp = call(
            &server,
            request(json!(1), "resources/read", json!({ "uri": bad })),
        )
        .await;
        assert_eq!(resp["error"]["code"], json!(-32602), "uri {bad}");
    }
    let resp = call(&server, request(json!(2), "resources/read", json!({}))).await;
    assert_eq!(resp["error"]["code"], json!(-32602));
}

#[tokio::test]
async fn prompts_get_requires_meeting_id() {
    let (url, _log) = spawn_mock(true).await;
    let server = make_server(&url, Attribution::default());

    let resp = call(
        &server,
        request(
            json!(1),
            "prompts/get",
            json!({ "name": "meeting_minutes", "arguments": {} }),
        ),
    )
    .await;
    assert_eq!(resp["error"]["code"], json!(-32602));
    assert!(resp["error"]["message"].as_str().unwrap().contains("meeting_id"));
}

#[tokio::test]
async fn tools_call_falls_back_to_rest_when_mcp_missing() {
    // «Старый» daemon: /health и REST есть, /mcp — нет.
    let (url, log) = spawn_mock(false).await;
    let server = make_server(
        &url,
        Attribution {
            token: Some("rest-token".into()),
            ..Default::default()
        },
    );

    let resp = call(
        &server,
        request(
            json!(1),
            "tools/call",
            json!({ "name": "callega_farm_list", "arguments": {} }),
        ),
    )
    .await;
    assert!(resp.get("error").is_none(), "unexpected error: {resp}");
    assert_eq!(resp["result"]["isError"], json!(false));
    assert_eq!(resp["result"]["structuredContent"]["bots"][0]["id"], json!("mtg_rest"));

    let calls = log.lock().unwrap().clone();
    assert!(
        calls.iter().any(|r| r.path == "/api/v1/farm"),
        "expected REST fallback to /api/v1/farm"
    );
    let farm = calls.iter().find(|r| r.path == "/api/v1/farm").unwrap();
    assert_eq!(farm.header("authorization"), Some("Bearer rest-token"));

    // Per-meeting тул через REST fallback: transcript.
    let resp = call(
        &server,
        request(
            json!(2),
            "tools/call",
            json!({ "name": "callega_transcript", "arguments": { "meeting_id": "mtg_rest" } }),
        ),
    )
    .await;
    assert_eq!(resp["result"]["isError"], json!(false));
    assert_eq!(
        resp["result"]["structuredContent"]["utterances"][0]["text"],
        json!("REST-транскрипт.")
    );
}

#[tokio::test]
async fn tools_call_join_proxies_to_mcp() {
    let (url, log) = spawn_mock(true).await;
    let server = make_server(&url, Attribution::default());
    let resp = call(
        &server,
        request(
            json!("join-1"),
            "tools/call",
            json!({
                "name": "callega_join",
                "arguments": { "url": "https://meet.google.com/abc-defg-hij" }
            }),
        ),
    )
    .await;
    assert_eq!(resp["id"], json!("join-1"));
    assert_eq!(resp["result"]["isError"], json!(false));
    assert_eq!(resp["result"]["structuredContent"]["id"], json!("mtg_new"));
    let calls = log.lock().unwrap().clone();
    let join = calls
        .iter()
        .find(|r| r.body.pointer("/params/name") == Some(&json!("callega_join")))
        .expect("join must be proxied to /mcp");
    assert_eq!(
        join.body.pointer("/params/arguments/url"),
        Some(&json!("https://meet.google.com/abc-defg-hij"))
    );
}

#[tokio::test]
async fn tools_call_fails_with_clear_error_when_daemon_unavailable() {
    // Порт 1 — никто не слушает; бинарь не указан и рядом с тестовым exe его нет.
    let _guard = ENV_MUTEX.lock().unwrap();
    let saved_bin = std::env::var("CALLEGA_DAEMON_BIN").ok();
    std::env::remove_var("CALLEGA_DAEMON_BIN");
    let server = make_server("http://127.0.0.1:1", Attribution::default());
    let resp = call(
        &server,
        request(
            json!(1),
            "tools/call",
            json!({ "name": "callega_farm_list", "arguments": {} }),
        ),
    )
    .await;
    assert_eq!(resp["error"]["code"], json!(-32050));
    let message = resp["error"]["message"].as_str().unwrap();
    assert!(
        message.contains("daemon") && (message.contains("not found") || message.contains("unavailable")),
        "unclear error message: {message}"
    );
    match saved_bin {
        Some(v) => std::env::set_var("CALLEGA_DAEMON_BIN", v),
        None => std::env::remove_var("CALLEGA_DAEMON_BIN"),
    }
}

#[tokio::test]
async fn ensure_daemon_running_ok_when_healthy() {
    let (url, _log) = spawn_mock(true).await;
    let client = DaemonClient::new(&url).unwrap();
    assert!(client.health().await);
    client.ensure_daemon_running().await.expect("daemon is healthy");
}

#[tokio::test]
async fn ensure_daemon_running_clear_error_when_binary_missing() {
    let _guard = ENV_MUTEX.lock().unwrap();
    let saved_bin = std::env::var("CALLEGA_DAEMON_BIN").ok();
    // Явный, но несуществующий путь → BinaryNotFound с подсказкой.
    std::env::set_var("CALLEGA_DAEMON_BIN", "C:/definitely/not/a/real/callega-daemon.exe");
    let client = DaemonClient::new("http://127.0.0.1:1").unwrap();
    let err = client.ensure_daemon_running().await.unwrap_err();
    match err {
        DaemonError::BinaryNotFound { hint } => {
            assert!(hint.contains("CALLEGA_DAEMON_BIN") || hint.contains("callega-daemon"));
        }
        other => panic!("expected BinaryNotFound, got: {other}"),
    }
    match saved_bin {
        Some(v) => std::env::set_var("CALLEGA_DAEMON_BIN", v),
        None => std::env::remove_var("CALLEGA_DAEMON_BIN"),
    }
}

#[tokio::test]
async fn resources_list_graceful_empty_when_daemon_down() {
    let _guard = ENV_MUTEX.lock().unwrap();
    let saved_bin = std::env::var("CALLEGA_DAEMON_BIN").ok();
    std::env::remove_var("CALLEGA_DAEMON_BIN");
    let server = make_server("http://127.0.0.1:1", Attribution::default());
    let resp = call(&server, request(json!(1), "resources/list", json!({}))).await;
    assert!(resp.get("error").is_none());
    assert_eq!(resp["result"]["resources"], json!([]));
    match saved_bin {
        Some(v) => std::env::set_var("CALLEGA_DAEMON_BIN", v),
        None => std::env::remove_var("CALLEGA_DAEMON_BIN"),
    }
}
