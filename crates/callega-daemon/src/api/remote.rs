//! Local pairing and optional public PWA shell. API/WS/MCP always stay behind security middleware.
use std::net::{SocketAddr, UdpSocket};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::extract::State;
use axum::http::{header, HeaderMap, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use callega_protocol::Transport;
use uuid::Uuid;

use super::ApiError;
use crate::AppState;

fn lan_urls(addr: SocketAddr) -> Vec<String> {
    // UDP connect consults the local routing table without sending a packet.
    let ip = if addr.ip().is_unspecified() {
        let destination = if addr.is_ipv4() {
            "192.0.2.1:9"
        } else {
            "[2001:db8::1]:9"
        };
        UdpSocket::bind(SocketAddr::new(addr.ip(), 0))
            .and_then(|s| {
                s.connect(destination)?;
                s.local_addr()
            })
            .ok()
            .map(|a| a.ip())
    } else {
        Some(addr.ip())
    };
    ip.filter(|ip| !ip.is_loopback() && !ip.is_unspecified())
        .into_iter()
        .map(|ip| format!("http://{}", SocketAddr::new(ip, addr.port())))
        .collect()
}

pub(crate) mod tailscale;

fn require_local_owner(state: &AppState, headers: &HeaderMap) -> Result<(), ApiError> {
    let caller = state
        .security
        .authenticate_request(headers, Transport::RestUi)?;
    // Even an admin token does not establish a local owner session.
    if !caller.is_owner() || caller.authenticated_token.is_some() {
        return Err(ApiError::forbidden("remote setup requires the local owner"));
    }
    Ok(())
}

fn pairing_token(state: &AppState) -> Result<crate::security::CreatedTokenResponse, ApiError> {
    Ok(state.security.create_token(
        format!("Mobile {}", Uuid::new_v4().simple()),
        vec!["read".into(), "join".into(), "speak".into()],
    )?)
}

pub(super) async fn pairing(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    require_local_owner(&state, &headers)?;
    let token = pairing_token(&state)?;
    let addr = state.security.bind_addr();
    let body = Json(serde_json::json!({
        "token": token.plaintext_once, "token_id": token.token_id, "scopes": token.scopes,
        "local_url": format!("http://127.0.0.1:{}", addr.port()), "lan_urls": lan_urls(addr),
        "telegram_webapp_hint": "Use an HTTPS WebApp URL and allow its origin in CALLEGA_ALLOWED_ORIGINS. Send the token as a Bearer header, never in a public link."
    }));
    Ok(([(header::CACHE_CONTROL, "no-store")], body).into_response())
}

pub(super) fn with_web_dist(router: Router) -> Router {
    let root = std::env::var_os("CALLEGA_WEB_DIST_DIR")
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            let exe = std::env::current_exe().ok();
            let cwd = std::env::current_dir().ok();
            find_web_dist(exe.as_deref().and_then(Path::parent), cwd.as_deref())
        });
    match root {
        Some(root) => mount_web_dist(router, root),
        None => router,
    }
}

fn find_web_dist(exe_dir: Option<&Path>, cwd: Option<&Path>) -> Option<PathBuf> {
    // Prefer packaged resources over the launcher's working directory.
    let mut roots = Vec::new();
    if let Some(dir) = exe_dir {
        roots.extend([
            dir.join("dist"),
            dir.join("../Resources/dist"), // macOS .app/Contents/MacOS
            dir.join("../lib/Callega/dist"), // Linux / AppImage usr/bin
            dir.join("../lib/callega/dist"),
            dir.join("../lib/callega-desktop/dist"),
        ]);
        for parent in dir.ancestors().take(3) {
            roots.push(parent.join("apps/desktop/dist"));
        }
    }
    if let Some(dir) = cwd {
        roots.push(dir.join("apps/desktop/dist"));
        roots.push(dir.join("dist"));
    }
    roots
        .into_iter()
        .find(|root| root.join("index.html").is_file())
}

fn mount_web_dist(router: Router, root: PathBuf) -> Router {
    let Ok(root) = root.canonicalize() else {
        return router;
    };
    if !root.join("index.html").is_file() {
        return router;
    }
    // Only the static shell is public: phone browsers must load it before they
    // can send Authorization. Never route API misses through index.html.
    router.fallback(get(move |uri: Uri| {
        let root = root.clone();
        async move { static_response(&root, uri.path()).await }
    }))
}

async fn static_response(root: &Path, path: &str) -> Response {
    let relative = path.trim_start_matches('/');
    if matches!(
        relative.split('/').next(),
        Some("api" | "ws" | "mcp" | "health")
    ) || relative.contains(['%', '\\', ':'])
        || relative.split('/').any(|s| s.starts_with('.'))
    {
        return StatusCode::NOT_FOUND.into_response();
    }
    let candidate = root.join(relative);
    let file = if !relative.is_empty()
        && tokio::fs::metadata(&candidate)
            .await
            .is_ok_and(|m| m.is_file())
    {
        candidate
    } else if candidate.extension().is_none() || relative.is_empty() {
        root.join("index.html")
    } else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Ok(file) = tokio::fs::canonicalize(file).await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !file.starts_with(root) {
        return StatusCode::NOT_FOUND.into_response();
    }
    let mime = match file.extension().and_then(|s| s.to_str()).unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json",
        "webmanifest" => "application/manifest+json",
        "wasm" => "application/wasm",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "ico" => "image/x-icon",
        "webp" => "image/webp",
        "jpg" | "jpeg" => "image/jpeg",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        _ => "application/octet-stream",
    };
    match tokio::fs::read(file).await {
        Ok(body) => (
            [
                (header::CONTENT_TYPE, mime),
                (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
                (header::REFERRER_POLICY, "no-referrer"),
            ],
            body,
        )
            .into_response(),
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::{to_bytes, Body};
    use axum::http::Request;
    use tower::ServiceExt;

    #[test]
    fn tailscale_web_dist_finds_packaged_and_workspace_shells() {
        for relative in [
            "bin/dist",
            "Resources/dist",
            "lib/callega-desktop/dist",
            "apps/desktop/dist",
        ] {
            let tmp = tempfile::tempdir().unwrap();
            let dir = tmp.path().join("bin");
            std::fs::create_dir_all(dir.join("dist")).unwrap();
            let root = tmp.path().join(relative);
            std::fs::create_dir_all(&root).unwrap();
            std::fs::write(root.join("index.html"), "app").unwrap();
            let found = find_web_dist(Some(&dir), Some(tmp.path())).unwrap();
            assert_eq!(found.canonicalize().unwrap(), root.canonicalize().unwrap());
        }
    }

    #[tokio::test]
    async fn spa_fallback_respects_reserved_paths_and_traversal() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("index.html"), "app").unwrap();
        std::fs::write(tmp.path().join("main.js"), "code").unwrap();
        let app = mount_web_dist(Router::new(), tmp.path().to_owned());
        let fetch = |path: &str| {
            app.clone()
                .oneshot(Request::get(path).body(Body::empty()).unwrap())
        };
        for (path, expected) in [("/", "app"), ("/meetings/123", "app"), ("/main.js", "code")] {
            let resp = fetch(path).await.unwrap();
            assert_eq!(resp.status(), StatusCode::OK);
            assert_eq!(to_bytes(resp.into_body(), 100).await.unwrap(), expected);
        }
        for path in [
            "/api/nope",
            "/ws",
            "/mcp",
            "/../private",
            "/%2e%2e/file",
            "/missing.js",
        ] {
            assert_eq!(fetch(path).await.unwrap().status(), StatusCode::NOT_FOUND);
        }
    }
}
