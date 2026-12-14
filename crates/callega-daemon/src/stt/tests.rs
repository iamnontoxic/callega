use super::*;
use crate::{api::build_router, supervisor::MockWorkerSpawner, AppState};
use axum::{routing::get, Router};
use callega_protocol::build_gigaam_multipart_body;
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpListener;

use axum::body::{Body, Bytes};
use sha2::{Digest, Sha256};
use tokio::sync::Notify;

pub(super) struct Fixture {
    pub runtime: (String, String),
    base: String,
}
impl Fixture {
    pub fn model(&self, id: &str) -> Option<Model> {
        let mut m = Model::pinned(id, 8)?;
        m.url = format!("{}/{}", self.base, m.filename);
        m.sha = format!("{:x}", Sha256::digest(b"GGUFtest"));
        Some(m)
    }
}

fn archive(lib: &[u8], malicious: bool) -> Vec<u8> {
    let mut tar = tar::Builder::new(flate2::write::GzEncoder::new(
        Vec::new(),
        flate2::Compression::fast(),
    ));
    let mut h = tar::Header::new_gnu();
    h.set_size(lib.len() as u64);
    h.set_mode(0o644);
    h.set_path(format!("package/{}", native::LIBRARY)).unwrap();
    h.set_cksum();
    tar.append(&h, lib).unwrap();
    if malicious {
        h.as_mut_bytes()[..100].fill(0);
        let name = b"package/../../escape";
        h.as_mut_bytes()[..name.len()].copy_from_slice(name);
        h.set_cksum();
        tar.append(&h, lib).unwrap();
    }
    h.set_entry_type(tar::EntryType::Symlink);
    h.set_size(0);
    h.set_path("package/link").unwrap();
    h.set_link_name("../../escape").unwrap();
    h.set_cksum();
    tar.append(&h, std::io::empty()).unwrap();
    tar.into_inner().unwrap().finish().unwrap()
}

#[test]
fn traversal_never_publishes_partial_runtime() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("stt");
    std::fs::create_dir(&root).unwrap();
    let file = root.join("bad.tgz");
    std::fs::write(&file, archive(b"bad", true)).unwrap();
    assert!(download::unpack(&root, &file).is_err());
    assert!(!root.join("runtime").exists());
    assert!(!tmp.path().join("escape").exists());
}

async fn wait_for(client: &reqwest::Client, models: &str, until: impl Fn(&Value) -> bool) -> Value {
    tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            let cat = client
                .get(models)
                .send()
                .await
                .unwrap()
                .json::<Value>()
                .await
                .unwrap();
            if until(&cat) {
                return cat;
            }
            assert_ne!(cat["engine_state"], "error", "{cat}");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap()
}

async fn serve(app: Router) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    format!("http://{addr}")
}

#[tokio::test]
async fn one_click_offline_pipeline() {
    let tmp = tempfile::tempdir().unwrap();
    let db = Arc::new(crate::db::Database::open_in_memory().unwrap());
    let state = AppState::build(
        db,
        tmp.path().to_path_buf(),
        47821,
        Arc::new(MockWorkerSpawner::new()),
    )
    .unwrap();
    let base = serve(build_router(state.clone())).await;
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let models = format!("{base}/api/v1/services/stt/models");
    assert_eq!(
        client
            .get(format!("{base}/v1/models"))
            .send()
            .await
            .unwrap()
            .status(),
        503
    );
    let auth = state
        .security
        .create_token("reader", vec!["read".into()])
        .unwrap()
        .plaintext_once;
    assert_eq!(
        client
            .post(format!("{models}/download"))
            .bearer_auth(&auth)
            .json(&json!({"model_id":"gigaam-v4"}))
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    assert_eq!(
        client
            .delete(format!("{models}/gigaam-v4"))
            .bearer_auth(&auth)
            .send()
            .await
            .unwrap()
            .status(),
        403
    );

    // Exercise the actual loader and C ABI with a tiny local cdylib. Never fetch
    // an executable or a multi-hundred-megabyte model from the internet in tests.
    let lib = tmp.path().join(native::LIBRARY);
    assert!(std::process::Command::new("rustc")
        .args([
            "--edition=2021",
            "--crate-type=cdylib",
            "tests/fixtures/transcribe.rs",
            "-o"
        ])
        .arg(&lib)
        .status()
        .unwrap()
        .success());
    let tgz = archive(&std::fs::read(&lib).unwrap(), false);
    let hash = format!("{:x}", Sha256::digest(&tgz));
    let release = Arc::new(Notify::new());
    let wait = release.clone();
    let mock = Router::new()
        .route("/tar", get(move || async move { tgz }))
        .route(
            "/gigaam-v4-e2e-rnnt-Q8_0.gguf",
            get(move || {
                let gate = wait.clone();
                async move {
                    let chunks = futures_util::stream::unfold(0, move |n| {
                        let gate = gate.clone();
                        async move {
                            let bytes = match n {
                                0 => b"GGUF",
                                1 => {
                                    gate.notified().await;
                                    b"test"
                                }
                                _ => return None,
                            };
                            Some((
                                Ok::<Bytes, std::io::Error>(Bytes::from_static(bytes)),
                                n + 1,
                            ))
                        }
                    });
                    Body::from_stream(chunks)
                }
            }),
        )
        .route("/whisper-small-Q8_0.gguf", get(|| async { "GGUFfake" }));
    let source = serve(mock).await;
    assert!(state
        .stt_engine
        .fixture
        .set(Fixture {
            runtime: (format!("{source}/tar"), hash),
            base: source
        })
        .is_ok());
    let install = format!("{base}/api/v1/services/install-local-stt");
    let status = client
        .post(&install)
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(status["ok"], true, "{status}");
    assert_eq!(status["state"], "downloading");
    assert_eq!(status["steps"][0]["name"], "native_runtime");
    assert_eq!(status["steps"][1]["name"], "model_download");
    let halfway = wait_for(&client, &models, |c| {
        c["models"][0]["downloaded_bytes"] == 4
    })
    .await;
    assert_eq!(halfway["models"][0]["download_progress_pct"], 50);
    assert_eq!(halfway["runtime_progress_pct"], 100);
    assert_eq!(halfway["engine_state"], "downloading");
    assert!(!state.data_dir.join("stt/runtime/link").exists());
    let download = format!("{models}/download");
    let same = client
        .post(&download)
        .json(&json!({"model_id":"gigaam-v4"}))
        .send()
        .await
        .unwrap();
    assert_eq!(same.status(), 200);
    assert_eq!(
        client
            .delete(format!("{models}/gigaam-v4"))
            .send()
            .await
            .unwrap()
            .status(),
        409
    );
    release.notify_one();
    let cat = wait_for(&client, &models, |c| c["engine_state"] == "ready").await;
    assert_eq!(cat["active_backend"], "TestCPU");
    assert_eq!(cat["models"][0]["installed"], true);
    assert_eq!(
        client
            .post(&install)
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()["state"],
        "ready"
    );
    // Prefer a reachable external server, otherwise send a manual URL only in IPC.
    let mut worker = state.services.get_config().unwrap().stt;
    let external = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = external.local_addr().unwrap().port();
    state.supervisor.route_worker_stt(&mut worker, port).await;
    assert_eq!(worker.mode, SttMode::LocalOneClick);
    drop(external);
    state.supervisor.route_worker_stt(&mut worker, port).await;
    assert_eq!(worker.mode, SttMode::Manual);
    assert_eq!(
        worker.endpoint.as_deref(),
        Some("http://127.0.0.1:47821/v1/audio/transcriptions")
    );
    assert_eq!(
        state.services.get_config().unwrap().stt.mode,
        SttMode::LocalOneClick
    );
    let listed = client
        .get(format!("{base}/v1/models"))
        .bearer_auth(&auth)
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(
        listed,
        json!({"object":"list","data":[{"id":"gigaam-v4","object":"model"}]})
    );
    let health = state
        .services
        .probe_health()
        .await
        .into_iter()
        .find(|s| s.service_id == "stt-gigaam")
        .unwrap();
    assert_eq!(health.state, callega_protocol::ServiceState::Online);
    assert!(health.detail.unwrap().contains("TestCPU"));
    let wav = wav::test_wav(1, 8, 16000, 1, &[192, 64]);
    let response = client
        .post(format!("{base}/v1/audio/transcriptions"))
        .header(
            "Content-Type",
            "multipart/form-data; boundary=test-boundary",
        )
        .body(build_gigaam_multipart_body(
            &wav,
            "a.wav",
            "gigaam-v4",
            "test-boundary",
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(
        response.json::<Value>().await.unwrap(),
        json!({"text":"привет"})
    );
    let invalid = client
        .post(format!("{base}/v1/audio/transcriptions"))
        .header("Content-Type", "multipart/form-data; boundary=bad")
        .body(build_gigaam_multipart_body(
            b"not a WAV",
            "a.wav",
            "gigaam-v4",
            "bad",
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(invalid.status(), 400);
    let dictation = client
        .post(format!(
            "{base}/api/v1/dictation/transcribe?postprocess=false"
        ))
        .body(wav)
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(dictation["text"], "привет");
    // Concurrent requests must not share borrowed result pointers, reload the
    // library or reinitialise the backend registry.
    let a = wav::test_wav(1, 8, 16000, 1, &[192, 64]);
    let (first, second) = tokio::join!(
        state.stt_engine.transcribe_wav(&a, "gigaam-v4"),
        state.stt_engine.transcribe_wav(&a, "gigaam-v4")
    );
    assert_eq!(first.unwrap(), "привет");
    assert_eq!(second.unwrap(), "привет");
    let err = state
        .stt_engine
        .transcribe_wav(&wav::test_wav(1, 8, 16000, 1, &[0, 0]), "gigaam-v4")
        .await
        .unwrap_err();
    assert!(err
        .to_string()
        .contains("transcribe_run: test backend error"));
    let failed = client
        .post(&download)
        .json(&json!({"model_id":"whisper-small"}))
        .send()
        .await
        .unwrap();
    assert_eq!(failed.status(), 200);
    let after = wait_for(&client, &models, |c| c["engine_state"] == "error").await;
    assert!(after["models"][3]["error"]
        .as_str()
        .unwrap()
        .contains("SHA-256"));
    assert_eq!(after["selected_model_id"], "gigaam-v4");
    let removed = client
        .delete(format!("{models}/gigaam-v4"))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(removed["models"][0]["installed"], false);
    assert_eq!(
        std::fs::read_dir(state.data_dir.join("stt/models"))
            .unwrap()
            .count(),
        0
    );
    assert_eq!(
        client
            .get(format!("{base}/v1/models"))
            .send()
            .await
            .unwrap()
            .status(),
        503
    );
    native::release_fixture();
}
