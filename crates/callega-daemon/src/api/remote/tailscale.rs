//! Owner-only Tailscale Serve management. CLI output may include peer identities,
//! authentication URLs, etc.; never forward it to logs or HTTP errors.
use std::io::ErrorKind;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::State;
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Serialize;
use serde_json::{json, Value};
use tokio::process::Command;
use tokio::sync::Mutex;
use tokio::time::timeout;

use super::{pairing_token, require_local_owner, ApiError, AppState};

const PORT: u16 = 8444;
const MISSING: &str = "Tailscale CLI not installed or not on PATH";
// Serve configuration belongs to the machine, not to an HTTP session. Serialize
// observations with updates so a slow poll can't undo a concurrent disable.
static SERVE: Mutex<()> = Mutex::const_new(());

#[derive(Serialize)]
struct Status {
    installed: bool,
    logged_in: bool,
    dns_name: Option<String>,
    serve_active: bool,
    https_url: Option<String>,
    port: u16,
    error: Option<&'static str>,
}

async fn run(args: &[&str]) -> Result<Vec<u8>, &'static str> {
    let mut cmd = Command::new("tailscale");
    #[cfg(target_os = "macos")]
    if std::path::Path::new("/Applications/Tailscale.app/Contents/MacOS/Tailscale").is_file() {
        cmd = Command::new("/Applications/Tailscale.app/Contents/MacOS/Tailscale");
    }
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    cmd.args(args)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let output = timeout(Duration::from_secs(5), cmd.output())
        .await
        .map_err(|_| "Tailscale timed out; check login and HTTPS/Serve permissions")?
        .map_err(|err| match err.kind() {
            ErrorKind::NotFound => MISSING,
            _ => "Cannot start the Tailscale CLI",
        })?;
    if !output.status.success() {
        return Err("Tailscale command failed; check login, service and Serve permissions");
    }
    Ok(output.stdout)
}

async fn read_json(args: &[&str]) -> Result<Value, &'static str> {
    serde_json::from_slice(&run(args).await?).map_err(|_| "Invalid Tailscale JSON response")
}

fn dns_name(status: &Value) -> Result<String, &'static str> {
    if status["BackendState"] != "Running" {
        return Err("Tailscale is stopped or not logged in");
    }
    let raw = status["Self"]["DNSName"].as_str().unwrap_or_default();
    let dns = raw.strip_suffix('.').unwrap_or(raw);
    if dns.len() > 253
        || !dns.contains('.')
        || dns.split('.').any(|label| {
            label.is_empty()
                || label.len() > 63
                || label.starts_with('-')
                || label.ends_with('-')
                || !label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
    {
        return Err("Tailscale MagicDNS name is missing or invalid");
    }
    Ok(dns.to_ascii_lowercase())
}

fn proxy(port: u16) -> String {
    format!("http://127.0.0.1:{port}")
}

fn serves_daemon(config: &Value, dns: &str, port: u16) -> bool {
    config["TCP"][PORT.to_string()]["HTTPS"] == true
        && config["Web"][format!("{dns}:{PORT}")]["Handlers"]["/"]["Proxy"]
            .as_str()
            .is_some_and(|url| url.trim_end_matches('/') == proxy(port))
}

async fn probe(port: u16) -> Status {
    let mut result = Status {
        installed: true,
        logged_in: false,
        dns_name: None,
        serve_active: false,
        https_url: None,
        port: PORT,
        error: None,
    };
    let check = async {
        let status = read_json(&["status", "--json"]).await?;
        result.logged_in = status["BackendState"] == "Running";
        let dns = dns_name(&status)?;
        let authority = format!("{dns}:{PORT}");
        result.https_url = Some(format!("https://{authority}"));
        result.dns_name = Some(dns.clone());
        let config = read_json(&["serve", "status", "--json"]).await?;
        if config["AllowFunnel"][&authority] == true {
            return Err("Disable public Funnel on port 8444 before using private Serve");
        }
        result.serve_active = serves_daemon(&config, &dns, port);
        if !result.serve_active && !config["TCP"][PORT.to_string()].is_null() {
            return Err("Tailscale port 8444 already serves a different target");
        }
        Ok(())
    }
    .await;
    if let Err(err) = check {
        result.installed = err != MISSING;
        result.error = Some(err);
    }
    result
}

fn unavailable(message: &'static str) -> ApiError {
    ApiError::new(
        StatusCode::SERVICE_UNAVAILABLE,
        "tailscale_unavailable",
        message,
    )
}

pub(crate) async fn status(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    require_local_owner(&state, &headers)?;
    let _guard = SERVE.lock().await;
    let status = probe(state.security.daemon_port()).await;
    // --bg survives restarts. Restore only a confirmed mapping to this listener.
    state
        .security
        .set_tailscale_origin(status.https_url.clone().filter(|_| status.serve_active));
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(status)).into_response())
}

pub(crate) async fn enable(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    require_local_owner(&state, &headers)?;
    let _guard = SERVE.lock().await;
    let port = state.security.daemon_port();
    let status = probe(port).await;
    if let Some(err) = status.error {
        return Err(unavailable(err));
    }
    let url = status
        .https_url
        .ok_or_else(|| unavailable("No Tailscale URL"))?;
    run(&["serve", "--bg", &format!("--https={PORT}"), &proxy(port)])
        .await
        .map_err(unavailable)?;
    let token = match pairing_token(&state) {
        Ok(token) => token,
        Err(error) => {
            if !status.serve_active {
                let _ = serve_off().await;
            }
            return Err(error);
        }
    };
    state.security.set_tailscale_origin(Some(url.clone()));
    let body = Json(json!({
        "https_url":url, "pairing_url":format!("{url}/?token={}", token.plaintext_once),
        "token":token.plaintext_once, "token_id":token.token_id, "dns_name":status.dns_name
    }));
    Ok(([(header::CACHE_CONTROL, "no-store")], body).into_response())
}

async fn serve_off() -> Result<(), ApiError> {
    run(&["serve", &format!("--https={PORT}"), "off"])
        .await
        .map_err(unavailable)?;
    Ok(())
}

pub(crate) async fn disable(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    require_local_owner(&state, &headers)?;
    let _guard = SERVE.lock().await;
    let status = probe(state.security.daemon_port()).await;
    if let Some(err) = status.error {
        return Err(unavailable(err));
    }
    if status.serve_active {
        serve_off().await?;
    }
    state.security.set_tailscale_origin(None);
    Ok(Json(json!({"serve_active":false})))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tailscale_status_handles_logout_and_rejects_malformed_dns() {
        assert!(dns_name(&json!({"BackendState":"NeedsLogin"})).is_err());
        for name in ["", "host:8444", "user@host", "bad/name", "a..b", "*.ts.net"] {
            let status = json!({"BackendState":"Running", "Self":{"DNSName":name}});
            assert!(dns_name(&status).is_err());
        }
        let status = json!({"BackendState":"Running", "Self":{"DNSName":"Node.example.ts.net."}});
        assert_eq!(dns_name(&status).unwrap(), "node.example.ts.net");
    }

    #[test]
    fn tailscale_serve_requires_our_exact_https_proxy() {
        let dns = "node.example.ts.net";
        let mut config = json!({
            "TCP":{"8444":{"HTTPS":true}},
            "Web":{"node.example.ts.net:8444":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:47821/"}}}}
        });
        assert!(serves_daemon(&config, dns, 47821));
        assert!(!serves_daemon(&config, dns, 47822));
        assert!(!serves_daemon(&config, "other.example.ts.net", 47821));
        config["TCP"]["8444"]["HTTPS"] = json!(false);
        assert!(!serves_daemon(&config, dns, 47821));
        assert!(!serves_daemon(&json!({}), dns, 47821));
    }
}
