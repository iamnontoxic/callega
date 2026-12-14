//! Безопасность `callega-daemon`:
//!
//! * Loopback by default. Remote peers and remote origins always require a token.
//! * **Origin / Host валидация**: блокирует DNS-rebinding и посторонние браузерные origins
//!   (включая `Origin: null` и чужие домены).
//! * **Bearer-токены (SHA-256)**: plaintext выдаётся ровно один раз при создании,
//!   в SQLite хранится только SHA-256 hex-хеш + скоупы (`read`, `join`, `speak`, `admin`).
//! * **Agent Audit Trail**: каждое действие записывается в `agent_audit` и публикуется
//!   в `EventBus` с санитизированными аргументами (без токенов/секретов/base64, <= 2 КБ).

use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
use std::sync::{Arc, RwLock};

use axum::extract::{ConnectInfo, Query, State};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Method, Request, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use callega_protocol::{
    AgentAttribution, AgentAuditEntry, AgentAuditEventType, AuditResultStatus, DaemonEventPayload,
    HermesBinding, HermesBindingStatus, MeetingSession, Transport,
};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::db::{ApiTokenRecord, Database, DbError};
use crate::event_bus::EventBus;
use crate::AppState;

/// Порт демона по умолчанию.
pub const DEFAULT_DAEMON_PORT: u16 = 47821;
/// Максимальный размер `args_summary_json` в аудите (2 КБ).
pub const MAX_AUDIT_ARGS_BYTES: usize = 2048;

/// Разрешённые точные Origins для Desktop UI (Tauri v2 / Vite dev) и локального loopback.
const TRUSTED_STATIC_ORIGINS: &[&str] = &[
    "tauri://localhost",
    "http://tauri.localhost",
    "https://tauri.localhost",
    "http://localhost:1420",
    "http://127.0.0.1:1420",
    "http://localhost:5173",
    "http://127.0.0.1:5173",
];

/// Ключи JSON, значения которых обязательно маскируются перед записью в аудит.
const SENSITIVE_ARG_KEYS: &[&str] = &[
    "token",
    "authorization",
    "api_key",
    "apikey",
    "password",
    "secret",
    "cookie",
    "storage_state",
    "base64",
    "image_base64",
];

/// Возвращает строго loopback `SocketAddr` (`127.0.0.1:<port>`).
pub fn resolve_loopback_bind_addr() -> SocketAddr {
    let port = std::env::var("CALLEGA_DAEMON_PORT")
        .ok()
        .and_then(|s| s.trim().parse::<u16>().ok())
        .filter(|p| *p > 0)
        .unwrap_or(DEFAULT_DAEMON_PORT);
    SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, port))
}

/// Explicit opt-in only. An invalid override never opens a public listener.
pub fn resolve_bind_addr() -> SocketAddr {
    std::env::var("CALLEGA_BIND_ADDR")
        .ok()
        .and_then(|s| s.trim().parse::<SocketAddr>().ok())
        .filter(|addr| addr.port() != 0)
        .unwrap_or_else(resolve_loopback_bind_addr)
}

fn parse_origins(raw: &str) -> Vec<String> {
    raw.split(',')
        .filter_map(|s| {
            let url = reqwest::Url::parse(s.trim()).ok()?;
            if !matches!(url.scheme(), "http" | "https")
                || url.path() != "/"
                || !url.username().is_empty()
                || url.password().is_some()
                || url.query().is_some()
                || url.fragment().is_some()
                || s.contains('*')
            {
                return None;
            }
            Some(url.origin().ascii_serialization())
        })
        .collect()
}

/// Вычисляет SHA-256 hex digest.
pub fn sha256_hex(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    let bytes = hasher.finalize();
    let mut hex = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{:02x}", b);
    }
    hex
}

/// Результат создания нового Bearer-токена (`plaintext_once` показывается ровно 1 раз).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreatedTokenResponse {
    pub token_id: String,
    pub label: String,
    pub scopes: Vec<String>,
    pub plaintext_once: String,
    pub created_at: chrono::DateTime<Utc>,
}

/// Авторизованный контекст вызывающего агента/клиента.
#[derive(Debug, Clone)]
pub struct CallerContext {
    pub attribution: AgentAttribution,
    pub scopes: Vec<String>,
    pub authenticated_token: Option<ApiTokenRecord>,
    pub bound_hermes_binding: Option<HermesBinding>,
}

impl CallerContext {
    pub fn has_scope(&self, scope: &str) -> bool {
        if self.bound_hermes_binding.is_some() {
            // Привязанный Hermes-клиент никогда не получает admin-права.
            return self.scopes.iter().any(|s| s == scope);
        }
        self.scopes.iter().any(|s| s == scope || s == "admin")
    }

    /// Локальный владелец (Desktop UI / admin), не ограниченный scoped Hermes binding.
    pub fn is_owner(&self) -> bool {
        self.bound_hermes_binding.is_none() && self.has_scope("admin")
    }

    pub fn bound_binding(&self) -> Option<&HermesBinding> {
        self.bound_hermes_binding.as_ref()
    }

    /// Проверяет, имеет ли вызывающий доступ к указанной сессии встречи.
    pub fn can_access_meeting(&self, session: &MeetingSession) -> bool {
        match self.bound_hermes_binding.as_ref() {
            Some(binding) => {
                session.owner_binding_id.as_deref() == Some(binding.id.as_str())
                    && session.bot_profile_id == binding.callega_profile_id
            }
            None => true,
        }
    }
}

/// Ошибки безопасности и авторизации.
#[derive(Debug, thiserror::Error)]
pub enum SecurityError {
    #[error("invalid or revoked bearer token")]
    Unauthorized,
    #[error("missing required scope: {0}")]
    ForbiddenScope(String),
    #[error("untrusted Origin header: {0:?}")]
    ForbiddenOrigin(String),
    #[error("invalid non-loopback Host header: {0:?}")]
    ForbiddenHost(String),
    #[error("database error: {0}")]
    Db(#[from] DbError),
}

/// Менеджер безопасности, Bearer-токенов и Agent Audit Trail.
pub struct SecurityManager {
    db: Arc<Database>,
    event_bus: Arc<EventBus>,
    bind_addr: SocketAddr,
    allowed_origins: Vec<String>,
    tailscale_origin: RwLock<Option<String>>,
    require_bearer_for_mcp: bool,
}

impl SecurityManager {
    pub fn new(db: Arc<Database>, event_bus: Arc<EventBus>, daemon_port: u16) -> Self {
        let require_bearer_for_mcp = std::env::var("CALLEGA_REQUIRE_MCP_TOKEN")
            .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
            .unwrap_or(false);
        Self {
            db,
            event_bus,
            bind_addr: SocketAddr::new(resolve_bind_addr().ip(), daemon_port),
            allowed_origins: parse_origins(
                &std::env::var("CALLEGA_ALLOWED_ORIGINS").unwrap_or_default(),
            ),
            tailscale_origin: RwLock::new(None),
            require_bearer_for_mcp,
        }
    }

    pub fn with_require_bearer_for_mcp(mut self, required: bool) -> Self {
        self.require_bearer_for_mcp = required;
        self
    }

    pub fn daemon_port(&self) -> u16 {
        self.bind_addr.port()
    }

    pub fn bind_addr(&self) -> SocketAddr {
        self.bind_addr
    }

    /// Создаёт новый Bearer-токен (2x UUIDv4 → 256 бит энтропии), сохраняет SHA-256 в SQLite.
    pub fn create_token(
        &self,
        label: impl Into<String>,
        scopes: Vec<String>,
    ) -> Result<CreatedTokenResponse, SecurityError> {
        let id = format!("tok_{}", Uuid::new_v4().simple());
        let plaintext = format!("clg_{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
        let token_hash = sha256_hex(&plaintext);
        let now = Utc::now();
        let normalized_scopes = if scopes.is_empty() {
            vec!["read".to_string(), "join".to_string(), "speak".to_string()]
        } else {
            scopes
        };
        let label_str = label.into();
        let record = ApiTokenRecord {
            id: id.clone(),
            label: label_str.clone(),
            token_hash,
            scopes: normalized_scopes.clone(),
            created_at: now,
            last_used_at: None,
            revoked_at: None,
        };
        self.db.insert_api_token(&record)?;
        Ok(CreatedTokenResponse {
            token_id: id,
            label: label_str,
            scopes: normalized_scopes,
            plaintext_once: plaintext,
            created_at: now,
        })
    }

    pub fn list_tokens(&self) -> Result<Vec<ApiTokenRecord>, SecurityError> {
        Ok(self.db.list_api_tokens()?)
    }

    pub fn revoke_token(&self, token_id: &str) -> Result<bool, SecurityError> {
        Ok(self.db.revoke_api_token(token_id)?)
    }

    /// Проверяет Bearer-токен по SHA-256 хешу и обновляет `last_used_at`.
    pub fn verify_bearer(&self, plaintext: &str) -> Result<ApiTokenRecord, SecurityError> {
        let trimmed = plaintext.trim();
        if trimmed.is_empty() {
            return Err(SecurityError::Unauthorized);
        }
        let hash = sha256_hex(trimmed);
        let Some(record) = self.db.find_api_token_by_hash(&hash)? else {
            return Err(SecurityError::Unauthorized);
        };
        if record.revoked_at.is_some() {
            return Err(SecurityError::Unauthorized);
        }
        let _ = self.db.touch_api_token(&record.id);
        Ok(record)
    }

    /// Валидирует заголовки `Host` и `Origin` для защиты от DNS-rebinding и CSRF.
    pub fn validate_host_and_origin(&self, headers: &HeaderMap) -> Result<(), SecurityError> {
        if headers.get_all(header::HOST).iter().count() > 1
            || headers.get_all(header::ORIGIN).iter().count() > 1
        {
            return Err(SecurityError::ForbiddenHost("ambiguous headers".into()));
        }
        if let Some(value) = headers.get(header::HOST) {
            let host = value.to_str().unwrap_or_default();
            if !is_loopback_host(host) && !self.remote_host_allowed(host) {
                return Err(SecurityError::ForbiddenHost(host.into()));
            }
        }
        if let Some(value) = headers.get(header::ORIGIN) {
            let origin = value.to_str().unwrap_or_default();
            if !self.is_trusted_origin(origin) {
                return Err(SecurityError::ForbiddenOrigin(origin.into()));
            }
        }
        Ok(())
    }

    /// One Serve listener: replacing its DNS name must retire the old origin.
    /// Explicit CALLEGA_ALLOWED_ORIGINS entries are independent of this override.
    pub(crate) fn set_tailscale_origin(&self, origin: Option<String>) {
        *self
            .tailscale_origin
            .write()
            .unwrap_or_else(|e| e.into_inner()) = origin;
    }

    fn matches_remote_origin(&self, matches: impl Fn(&str) -> bool) -> bool {
        self.allowed_origins.iter().any(|s| matches(s))
            || self
                .tailscale_origin
                .read()
                .is_ok_and(|s| s.as_deref().is_some_and(matches))
    }

    fn remote_host_allowed(&self, host: &str) -> bool {
        if self.matches_remote_origin(|s| {
            s.split_once("://")
                .is_some_and(|(_, authority)| authority.eq_ignore_ascii_case(host))
        }) {
            return true;
        }
        // Only literal IPs for a LAN listener; never trust arbitrary DNS names.
        !self.bind_addr.ip().is_loopback()
            && host.parse::<SocketAddr>().is_ok_and(|a| {
                a.port() == self.daemon_port()
                    && (self.bind_addr.ip().is_unspecified() || a == self.bind_addr)
            })
    }

    pub fn is_trusted_origin(&self, origin: &str) -> bool {
        self.is_local_origin(origin)
            || self.matches_remote_origin(|s| s.eq_ignore_ascii_case(origin))
            || origin.strip_prefix("http://").is_some_and(|host| {
                host.parse::<SocketAddr>().is_ok() && self.remote_host_allowed(host)
            })
    }

    fn remote_headers(&self, headers: &HeaderMap) -> bool {
        headers
            .get(header::HOST)
            .is_some_and(|v| !is_loopback_host(v.to_str().unwrap_or_default()))
            || headers
                .get(header::ORIGIN)
                .is_some_and(|v| !self.is_local_origin(v.to_str().unwrap_or_default()))
            || headers.keys().any(|h| {
                h == "forwarded" || h == "x-real-ip" || h.as_str().starts_with("x-forwarded-")
            })
    }

    fn is_local_origin(&self, origin: &str) -> bool {
        let trimmed = origin.trim();
        if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("null") {
            return false;
        }
        if TRUSTED_STATIC_ORIGINS
            .iter()
            .any(|allowed| allowed.eq_ignore_ascii_case(trimmed))
        {
            return true;
        }
        let self_ip = format!("http://127.0.0.1:{}", self.daemon_port());
        let self_lh = format!("http://localhost:{}", self.daemon_port());
        trimmed.eq_ignore_ascii_case(&self_ip) || trimmed.eq_ignore_ascii_case(&self_lh)
    }

    /// Извлекает атрибуцию и проверяет Bearer-токен (если передан или обязателен для транспорта).
    pub fn authenticate_request(
        &self,
        headers: &HeaderMap,
        transport: Transport,
    ) -> Result<CallerContext, SecurityError> {
        let bearer = headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|raw| {
                raw.strip_prefix("Bearer ")
                    .or_else(|| raw.strip_prefix("bearer "))
            });

        let (token_rec, scopes, bound_hermes_binding) = match bearer {
            Some(raw_token) => {
                let rec = self.verify_bearer(raw_token)?;
                let scopes = rec.scopes.clone();
                let bound = match self.db.find_hermes_binding_by_token_id(&rec.id)? {
                    Some(row) => {
                        if row.binding.status == HermesBindingStatus::Revoked {
                            return Err(SecurityError::Unauthorized);
                        }
                        Some(row.binding)
                    }
                    None => None,
                };
                (Some(rec), scopes, bound)
            }
            None => {
                if headers.contains_key(header::AUTHORIZATION)
                    || self.remote_headers(headers)
                    || (transport == Transport::McpHttp && self.require_bearer_for_mcp)
                {
                    return Err(SecurityError::Unauthorized);
                }
                // Локальный loopback-клиент без настроенного принудительного токена.
                (
                    None,
                    vec![
                        "read".to_string(),
                        "join".to_string(),
                        "speak".to_string(),
                        "screen".to_string(),
                        "summary".to_string(),
                        "admin".to_string(),
                    ],
                    None,
                )
            }
        };

        let client_name = token_rec
            .as_ref()
            .map(|t| t.label.clone())
            .or_else(|| {
                headers
                    .get("x-callega-agent-name")
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_string)
            })
            .unwrap_or_else(|| match transport {
                Transport::McpHttp => "mcp-http-client".to_string(),
                Transport::McpStdio => "mcp-stdio-client".to_string(),
                Transport::HermesPlugin => "hermes-plugin".to_string(),
                Transport::RestUi => "local-rest-client".to_string(),
            });

        let external_session = headers
            .get("x-callega-session-id")
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);

        let agent_session_id = external_session
            .clone()
            .unwrap_or_else(|| format!("ags_{}", Uuid::new_v4().simple()));

        Ok(CallerContext {
            attribution: AgentAttribution {
                agent_session_id,
                client_name,
                client_version: headers
                    .get("x-callega-client-version")
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_string),
                transport,
                external_session,
                token_id: token_rec.as_ref().map(|t| t.id.clone()),
            },
            scopes,
            authenticated_token: token_rec,
            bound_hermes_binding,
        })
    }

    /// Записывает событие в `agent_audit` (SQLite) и публикует `AgentEvent` в `EventBus`.
    pub fn record_audit(
        &self,
        agent_session_id: impl Into<String>,
        meeting_id: Option<String>,
        event_type: AgentAuditEventType,
        action_name: impl Into<String>,
        raw_args: &serde_json::Value,
        result_status: AuditResultStatus,
        error_message: Option<String>,
        latency_ms: Option<u64>,
    ) -> Option<AgentAuditEntry> {
        let args_summary_json = sanitize_args_for_audit(raw_args);
        let entry = AgentAuditEntry {
            id: 0,
            agent_session_id: agent_session_id.into(),
            meeting_id: meeting_id.clone(),
            event_type,
            action_name: action_name.into(),
            args_summary_json,
            result_status,
            error_message,
            latency_ms,
            created_at: Utc::now(),
        };
        match self.db.insert_audit(&entry) {
            Ok(saved) => {
                self.event_bus.publish(
                    meeting_id,
                    DaemonEventPayload::AgentEvent {
                        entry: saved.clone(),
                    },
                );
                Some(saved)
            }
            Err(err) => {
                tracing::warn!(%err, "failed to record agent_audit entry");
                None
            }
        }
    }
}

/// Проверяет, что заголовок `Host` указывает строго на loopback.
pub fn is_loopback_host(host: &str) -> bool {
    let trimmed = host.trim().to_ascii_lowercase();
    if trimmed.is_empty() {
        return false;
    }
    // IPv6 loopback `[::1]` или `[::1]:port`
    if let Some(rest) = trimmed.strip_prefix("[::1]") {
        return rest.is_empty()
            || rest
                .strip_prefix(':')
                .map(|p| p.parse::<u16>().is_ok())
                .unwrap_or(false);
    }
    let (hostname, port_opt) = match trimmed.split_once(':') {
        Some((h, p)) => (h, Some(p)),
        None => (trimmed.as_str(), None),
    };
    if let Some(p) = port_opt {
        if p.parse::<u16>().is_err() {
            return false;
        }
    }
    matches!(hostname, "127.0.0.1" | "localhost")
}

/// Рекурсивно очищает JSON-аргументы от секретов и обрезает сериализованную строку до 2 КБ.
pub fn sanitize_args_for_audit(value: &serde_json::Value) -> String {
    let scrubbed = scrub_json(value);
    let mut json = serde_json::to_string(&scrubbed).unwrap_or_else(|_| "{}".to_string());
    if json.len() > MAX_AUDIT_ARGS_BYTES {
        let truncated: String = json
            .chars()
            .take(MAX_AUDIT_ARGS_BYTES.saturating_sub(32))
            .collect();
        json = serde_json::json!({
            "_truncated": true,
            "preview": truncated
        })
        .to_string();
    }
    json
}

fn scrub_json(value: &serde_json::Value) -> serde_json::Value {
    match value {
        serde_json::Value::Object(map) => {
            let mut out = serde_json::Map::new();
            for (k, v) in map {
                let low = k.to_ascii_lowercase();
                if SENSITIVE_ARG_KEYS.iter().any(|s| low.contains(s)) {
                    out.insert(
                        k.clone(),
                        serde_json::Value::String("[REDACTED]".to_string()),
                    );
                } else {
                    out.insert(k.clone(), scrub_json(v));
                }
            }
            serde_json::Value::Object(out)
        }
        serde_json::Value::Array(items) => {
            serde_json::Value::Array(items.iter().map(scrub_json).collect())
        }
        other => other.clone(),
    }
}

const CORS_ALLOW_METHODS: &str = "GET, POST, PUT, PATCH, DELETE, OPTIONS";
const CORS_ALLOW_HEADERS: &str = "Content-Type, Authorization, X-Callega-Agent, X-Callega-Agent-Name, X-Callega-Client-Version, X-Callega-Session-Id";

fn apply_trusted_origin_cors_headers(headers: &mut HeaderMap, origin: &HeaderValue) {
    headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin.clone());
    let needs_vary = headers
        .get(header::VARY)
        .and_then(|v| v.to_str().ok())
        .map(|existing| {
            !existing
                .split(',')
                .any(|p| p.trim().eq_ignore_ascii_case("origin"))
        })
        .unwrap_or(true);
    if needs_vary {
        if let Some(existing) = headers.get(header::VARY).and_then(|v| v.to_str().ok()) {
            let combined = format!("{existing}, Origin");
            if let Ok(val) = HeaderValue::from_str(&combined) {
                headers.insert(header::VARY, val);
            }
        } else {
            headers.insert(header::VARY, HeaderValue::from_static("Origin"));
        }
    }
}

// Browsers cannot set Authorization on a WebSocket handshake. Convert the
// query credential once so WS handlers still enforce scopes and binding limits.
fn apply_ws_token<B>(req: &mut Request<B>) -> Result<(), SecurityError> {
    if !(req.uri().path() == "/ws" || req.uri().path().starts_with("/ws/"))
        || req.headers().contains_key(header::AUTHORIZATION)
    {
        return Ok(());
    }
    #[derive(Deserialize)]
    struct AuthQuery {
        token: Option<String>,
    }
    let Query(query) =
        Query::<AuthQuery>::try_from_uri(req.uri()).map_err(|_| SecurityError::Unauthorized)?;
    if let Some(token) = query.token {
        let mut value = HeaderValue::from_str(&format!("Bearer {token}"))
            .map_err(|_| SecurityError::Unauthorized)?;
        value.set_sensitive(true);
        req.headers_mut().insert(header::AUTHORIZATION, value);
    }
    Ok(())
}

/// Axum middleware: проверяет `Host` и `Origin` на каждом входящем HTTP/WS запросе,
/// отвечает `204 No Content` на CORS preflight (`OPTIONS`) для доверенных origins (без `*`)
/// и добавляет `Access-Control-Allow-Origin` + `Vary: Origin` на обычные ответы.
pub async fn origin_host_middleware(
    State(state): State<Arc<AppState>>,
    mut req: Request<axum::body::Body>,
    next: Next,
) -> Response {
    if let Err(err) = state.security.validate_host_and_origin(req.headers()) {
        let status = match err {
            SecurityError::ForbiddenOrigin(_) | SecurityError::ForbiddenHost(_) => {
                StatusCode::FORBIDDEN
            }
            _ => StatusCode::UNAUTHORIZED,
        };
        return (
            status,
            axum::Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response();
    }

    let trusted_origin: Option<HeaderValue> = req
        .headers()
        .get(header::ORIGIN)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|o| state.security.is_trusted_origin(o))
        .and_then(|o| HeaderValue::from_str(o).ok());

    if req.method() == Method::OPTIONS {
        if let Some(origin) = trusted_origin {
            let mut resp = StatusCode::NO_CONTENT.into_response();
            let h = resp.headers_mut();
            apply_trusted_origin_cors_headers(h, &origin);
            h.insert(
                header::ACCESS_CONTROL_ALLOW_METHODS,
                HeaderValue::from_static(CORS_ALLOW_METHODS),
            );
            h.insert(
                header::ACCESS_CONTROL_ALLOW_HEADERS,
                HeaderValue::from_static(CORS_ALLOW_HEADERS),
            );
            h.insert(
                HeaderName::from_static("access-control-max-age"),
                HeaderValue::from_static("600"),
            );
            return resp;
        }
    }

    // Never infer peer identity from Host or Origin. Missing peer metadata is
    // only acceptable for a loopback-only listener (including in-process tests).
    let remote = req
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map_or(!state.security.bind_addr.ip().is_loopback(), |peer| {
            !peer.0.ip().is_loopback()
        })
        || state.security.remote_headers(req.headers());
    let invalid = apply_ws_token(&mut req).is_err()
        || (remote
            && (!req.headers().contains_key(header::AUTHORIZATION)
                || state
                    .security
                    .authenticate_request(req.headers(), Transport::RestUi)
                    .is_err()));
    let mut resp = if invalid {
        (
            StatusCode::UNAUTHORIZED,
            axum::Json(serde_json::json!({"error":"invalid or missing bearer token"})),
        )
            .into_response()
    } else {
        next.run(req).await
    };
    if let Some(origin) = trusted_origin {
        apply_trusted_origin_cors_headers(resp.headers_mut(), &origin);
    }
    resp
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    #[test]
    fn tailscale_runtime_origin_updates_host_and_cors_but_never_grants_owner() {
        let db = Arc::new(Database::open_in_memory().unwrap());
        let mut sec = SecurityManager::new(db, Arc::new(EventBus::with_defaults()), 47821);
        sec.allowed_origins = parse_origins("https://configured.example");
        let origin = "https://node.example.ts.net:8444";
        let mut headers = HeaderMap::new();
        headers.insert(
            header::HOST,
            HeaderValue::from_static("node.example.ts.net:8444"),
        );
        headers.insert(header::ORIGIN, HeaderValue::from_static(origin));
        assert!(sec.validate_host_and_origin(&headers).is_err());
        sec.set_tailscale_origin(Some(origin.into()));
        assert!(sec.validate_host_and_origin(&headers).is_ok());
        assert!(!sec.is_trusted_origin("http://node.example.ts.net:8444"));
        assert!(!sec.is_trusted_origin("https://node.example.ts.net:8443"));
        assert!(sec
            .authenticate_request(&headers, Transport::RestUi)
            .is_err());
        sec.set_tailscale_origin(Some("https://next.example.ts.net:8444".into()));
        assert!(!sec.is_trusted_origin(origin));
        sec.set_tailscale_origin(None);
        assert!(!sec.is_trusted_origin("https://next.example.ts.net:8444"));
        assert!(sec.validate_host_and_origin(&headers).is_err());
        assert!(sec.is_trusted_origin("https://configured.example"));
        assert!(sec.is_trusted_origin("tauri://localhost"));
    }

    #[test]
    fn remote_origins_are_not_local_owner_origins() {
        let db = Arc::new(Database::open_in_memory().unwrap());
        let mut sec = SecurityManager::new(db, Arc::new(EventBus::with_defaults()), 47821);
        sec.allowed_origins =
            parse_origins("https://web.telegram.org, https://app.example/, *, null");
        assert!(sec.is_trusted_origin("https://app.example"));
        assert!(!sec.is_local_origin("https://web.telegram.org"));
        assert!(!sec.is_trusted_origin("https://app.example.evil"));
        assert!(!sec.is_trusted_origin("null"));
        let mut headers = HeaderMap::new();
        headers.insert(
            header::ORIGIN,
            HeaderValue::from_static("https://app.example"),
        );
        assert!(sec
            .authenticate_request(&headers, Transport::RestUi)
            .is_err());
        sec.bind_addr = "0.0.0.0:47821".parse().unwrap();
        headers.insert(header::HOST, HeaderValue::from_static("192.0.2.10:47821"));
        assert!(sec.validate_host_and_origin(&headers).is_ok());
        assert!(sec
            .authenticate_request(&headers, Transport::RestUi)
            .is_err());
    }

    #[test]
    fn websocket_query_token_only_on_ws() {
        let mut req = Request::builder()
            .uri("/ws/v1/events?token=clg_test&since_seq=1")
            .body(())
            .unwrap();
        apply_ws_token(&mut req).unwrap();
        assert_eq!(req.headers()[header::AUTHORIZATION], "Bearer clg_test");
        let mut req = Request::builder()
            .uri("/api/v1/farm?token=clg_test")
            .body(())
            .unwrap();
        apply_ws_token(&mut req).unwrap();
        assert!(!req.headers().contains_key(header::AUTHORIZATION));
    }

    #[test]
    fn loopback_host_and_trusted_origin_validation() {
        let db = Arc::new(Database::open_in_memory().unwrap());
        let bus = Arc::new(EventBus::with_defaults());
        let sec = SecurityManager::new(db, bus, 47821);

        assert!(is_loopback_host("127.0.0.1:47821"));
        assert!(is_loopback_host("localhost:47821"));
        assert!(is_loopback_host("[::1]:47821"));
        assert!(!is_loopback_host("evil.example:47821"));
        assert!(!is_loopback_host("127.0.0.1.evil.com"));

        assert!(sec.is_trusted_origin("tauri://localhost"));
        assert!(sec.is_trusted_origin("http://127.0.0.1:47821"));
        assert!(sec.is_trusted_origin("http://localhost:5173"));
        assert!(!sec.is_trusted_origin("null"));
        assert!(!sec.is_trusted_origin("https://evil.example"));
        assert!(!sec.is_trusted_origin("http://localhost:9999"));

        let mut bad_headers = HeaderMap::new();
        bad_headers.insert(
            header::ORIGIN,
            HeaderValue::from_static("https://evil.example"),
        );
        assert!(matches!(
            sec.validate_host_and_origin(&bad_headers),
            Err(SecurityError::ForbiddenOrigin(_))
        ));
    }

    #[test]
    fn bearer_token_sha256_lifecycle_and_audit_redaction() {
        let db = Arc::new(Database::open_in_memory().unwrap());
        let bus = Arc::new(EventBus::with_defaults());
        let sec = SecurityManager::new(db.clone(), bus, 47821).with_require_bearer_for_mcp(true);

        let created = sec
            .create_token("hermes-local", vec!["read".to_string(), "join".to_string()])
            .expect("create token");
        assert!(created.plaintext_once.starts_with("clg_"));

        // В БД хранится только SHA-256, plaintext не совпадает с хешем.
        let verified = sec.verify_bearer(&created.plaintext_once).expect("verify");
        assert_eq!(verified.id, created.token_id);
        assert_ne!(verified.token_hash, created.plaintext_once);
        assert_eq!(verified.token_hash.len(), 64);

        // Отзыв немедленно блокирует токен.
        assert!(sec.revoke_token(&created.token_id).expect("revoke"));
        assert!(matches!(
            sec.verify_bearer(&created.plaintext_once),
            Err(SecurityError::Unauthorized)
        ));

        // Санитизация аудита маскирует секреты.
        let args = serde_json::json!({
            "meeting_id": "gm_1",
            "api_key": "sk-super-secret",
            "nested": { "token": "clg_1234" }
        });
        let clean = sanitize_args_for_audit(&args);
        assert!(!clean.contains("sk-super-secret"));
        assert!(!clean.contains("clg_1234"));
        assert!(clean.contains("[REDACTED]"));
    }
}
