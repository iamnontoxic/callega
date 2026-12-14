//! 1-click привязка любого профиля Callega (`HermesConnected` и `CallegaBuiltIn`)
//! к локальному Hermes Agent без ручной правки YAML.
//!
//! Ключевые инварианты (см. `VOICE_AND_HERMES_DESIGN.md` §6):
//! * Поддерживаются оба `BotMode` без конвертации режима и без авто-включения голоса.
//! * Ограниченные scope (безопасный дефолт `read,join`; `speak`, `screen`, `summary` — явно;
//!   `admin` запрещён для привязок).
//! * Токен никогда не попадает в YAML/аргументы CLI/логи/SQLite в открытом виде (в БД только SHA-256).
//! * Запись в Hermes выполняется строго через аргументы CLI (`hermes [--profile <id>] config set ...`)
//!   без shell и без прямого редактирования YAML; проверяется readback через `config get --json`.
//! * Статус `connected` выставляется ТОЛЬКО после подтверждённого MCP handshake
//!   (`initialized` -> `tools_listed`) от живого процесса с зарегистрированным bound Bearer token
//!   в текущем `daemon_epoch`, с heartbeat каждые 10 с и TTL 30 с.
//! * `probe` обновляет только `last_checked_at`, никогда не переводит статус в `connected`.
//! * CE Sandbox остаётся fail-closed для всех привязанных профилей.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use callega_protocol::{
    AgentAuditEventType, AuditResultStatus, BotProfile, DaemonEventPayload, HermesBinding,
    HermesBindingStatus, HermesTarget, DEFAULT_SANDBOX_TOOLS,
};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::db::{Database, DbError, HermesBindingRow};
use crate::event_bus::EventBus;
use crate::sandbox::{CeSandbox, SandboxError};
use crate::security::{sha256_hex, SecurityError, SecurityManager};

/// TTL подтверждённого MCP-сеанса привязки (30 с, heartbeat каждые 10 с).
pub const HERMES_RUNTIME_TTL_MS: u64 = 30_000;
/// Допустимые scope для привязок Hermes (`admin` запрещён).
pub const ALLOWED_BINDING_SCOPES: &[&str] = &["read", "join", "speak", "screen", "summary"];

/// Результат обнаружения локальной установки Hermes CLI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HermesDiscoveryResult {
    /// `ready` | `not_installed` | `unsupported_target` | `managed_config`
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cli_version: Option<String>,
    pub mcp_binary_available: bool,
    pub targets: Vec<HermesTarget>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// Запись конфигурации `mcp_servers.<name>`, передаваемая в `hermes config set`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HermesMcpServerEntry {
    pub command: String,
    pub args: Vec<String>,
    pub enabled: bool,
    pub timeout: u32,
    pub connect_timeout: u32,
    pub tools: HermesMcpToolsFilter,
    pub sampling: HermesFeatureToggle,
    pub elicitation: HermesFeatureToggle,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HermesMcpToolsFilter {
    pub include: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HermesFeatureToggle {
    pub enabled: bool,
}

/// Ошибки менеджера привязок Hermes.
#[derive(Debug, thiserror::Error)]
pub enum HermesError {
    #[error("bot profile {0:?} not found")]
    ProfileNotFound(String),
    #[error("hermes binding {0:?} not found")]
    BindingNotFound(String),
    #[error("invalid binding scope {0:?}; allowed: {ALLOWED_BINDING_SCOPES:?}")]
    InvalidScope(String),
    #[error("hermes binding state conflict: {0}")]
    StateConflict(String),
    #[error("unauthorized hermes runtime request: {0}")]
    Unauthorized(String),
    #[error("hermes CLI error: {0}")]
    Cli(String),
    #[error("sandbox policy violation: {0}")]
    Sandbox(#[from] SandboxError),
    #[error("security error: {0}")]
    Security(#[from] SecurityError),
    #[error("database error: {0}")]
    Db(#[from] DbError),
}

impl HermesError {
    pub fn code(&self) -> &'static str {
        match self {
            HermesError::ProfileNotFound(_) | HermesError::BindingNotFound(_) => "not_found",
            HermesError::InvalidScope(_) => "invalid_scope",
            HermesError::StateConflict(_) => "binding_state_conflict",
            HermesError::Unauthorized(_) => "unauthorized",
            HermesError::Cli(_) => "hermes_cli_error",
            HermesError::Sandbox(_) => "sandbox_policy_violation",
            HermesError::Security(_) => "unauthorized",
            HermesError::Db(_) => "db_error",
        }
    }
}

/// Абстракция локального CLI Hermes (без shell и без прямой записи YAML).
pub trait HermesCliAdapter: Send + Sync {
    fn discover(&self) -> HermesDiscoveryResult;
    fn config_set_mcp_server(
        &self,
        target: &HermesTarget,
        server_name: &str,
        entry: &HermesMcpServerEntry,
    ) -> Result<(), String>;
    fn config_get_mcp_server(
        &self,
        target: &HermesTarget,
        server_name: &str,
    ) -> Result<Option<Value>, String>;
    fn config_unset_mcp_server(
        &self,
        target: &HermesTarget,
        server_name: &str,
    ) -> Result<(), String>;
    fn mcp_binary_path(&self) -> String;
}

/// Реальная реализация поверх локального бинарника `hermes` (строго argv, без shell).
pub struct RealHermesCli {
    hermes_bin: String,
    mcp_bin: String,
}

impl RealHermesCli {
    pub fn from_env() -> Self {
        let hermes_bin = std::env::var("CALLEGA_HERMES_BIN")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "hermes".to_string());
        let mcp_bin = Self::discover_mcp_bin();
        Self { hermes_bin, mcp_bin }
    }

    fn discover_mcp_bin() -> String {
        if let Ok(custom) = std::env::var("CALLEGA_MCP_BIN") {
            let trimmed = custom.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
        let exe_name = if cfg!(windows) { "callega-mcp.exe" } else { "callega-mcp" };
        if let Ok(cur) = std::env::current_exe() {
            if let Some(dir) = cur.parent() {
                let cand = dir.join(exe_name);
                if cand.is_file() {
                    return cand.to_string_lossy().to_string();
                }
            }
        }
        exe_name.to_string()
    }

    fn run_cli(&self, args: &[String]) -> Result<String, String> {
        let output = std::process::Command::new(&self.hermes_bin)
            .args(args)
            .output()
            .map_err(|e| format!("failed to invoke hermes CLI: {e}"))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(if stderr.is_empty() {
                format!("hermes CLI exited with {}", output.status)
            } else {
                stderr
            });
        }
        Ok(String::from_utf8_lossy(&output.stdout).to_string())
    }
}

impl HermesCliAdapter for RealHermesCli {
    fn discover(&self) -> HermesDiscoveryResult {
        let mcp_available = PathBuf::from(&self.mcp_bin).is_file()
            || which_in_path(&self.mcp_bin).is_some();
        let version_out = match self.run_cli(&["--version".to_string()]) {
            Ok(v) => v.trim().to_string(),
            Err(_) => {
                return HermesDiscoveryResult {
                    status: "not_installed".to_string(),
                    cli_version: None,
                    mcp_binary_available: mcp_available,
                    targets: Vec::new(),
                    detail: Some("Hermes CLI was not found on PATH".to_string()),
                };
            }
        };
        // Получаем список локальных профилей (по умолчанию как минимум `default`).
        let mut targets = vec![HermesTarget {
            install_id: "local_default".to_string(),
            hermes_profile_id: "default".to_string(),
            label: "Hermes (default)".to_string(),
        }];
        if let Ok(raw) = self.run_cli(&["profile".to_string(), "list".to_string(), "--json".to_string()]) {
            if let Ok(parsed) = serde_json::from_str::<Value>(&raw) {
                if let Some(arr) = parsed.as_array().or_else(|| parsed.get("profiles").and_then(Value::as_array)) {
                    let mut discovered = Vec::new();
                    for item in arr {
                        let pid = item
                            .as_str()
                            .or_else(|| item.get("name").and_then(Value::as_str))
                            .or_else(|| item.get("id").and_then(Value::as_str))
                            .map(str::trim)
                            .filter(|s| !s.is_empty());
                        if let Some(pid) = pid {
                            discovered.push(HermesTarget {
                                install_id: "local_default".to_string(),
                                hermes_profile_id: pid.to_string(),
                                label: format!("Hermes ({pid})"),
                            });
                        }
                    }
                    if !discovered.is_empty() {
                        targets = discovered;
                    }
                }
            }
        }
        HermesDiscoveryResult {
            status: "ready".to_string(),
            cli_version: Some(version_out),
            mcp_binary_available: mcp_available,
            targets,
            detail: None,
        }
    }

    fn config_set_mcp_server(
        &self,
        target: &HermesTarget,
        server_name: &str,
        entry: &HermesMcpServerEntry,
    ) -> Result<(), String> {
        let json_val = serde_json::to_string(entry).map_err(|e| e.to_string())?;
        let key = format!("mcp_servers.{server_name}");
        let mut args = Vec::new();
        if !target.hermes_profile_id.is_empty() && target.hermes_profile_id != "default" {
            args.push("--profile".to_string());
            args.push(target.hermes_profile_id.clone());
        }
        args.extend(["config".to_string(), "set".to_string(), key, json_val]);
        self.run_cli(&args).map(|_| ())
    }

    fn config_get_mcp_server(
        &self,
        target: &HermesTarget,
        server_name: &str,
    ) -> Result<Option<Value>, String> {
        let key = format!("mcp_servers.{server_name}");
        let mut args = Vec::new();
        if !target.hermes_profile_id.is_empty() && target.hermes_profile_id != "default" {
            args.push("--profile".to_string());
            args.push(target.hermes_profile_id.clone());
        }
        args.extend(["config".to_string(), "get".to_string(), "--json".to_string(), key]);
        match self.run_cli(&args) {
            Ok(raw) => {
                let trimmed = raw.trim();
                if trimmed.is_empty() || trimmed == "null" {
                    Ok(None)
                } else {
                    serde_json::from_str(trimmed).map(Some).map_err(|e| e.to_string())
                }
            }
            Err(_) => Ok(None),
        }
    }

    fn config_unset_mcp_server(
        &self,
        target: &HermesTarget,
        server_name: &str,
    ) -> Result<(), String> {
        let key = format!("mcp_servers.{server_name}");
        let mut args = Vec::new();
        if !target.hermes_profile_id.is_empty() && target.hermes_profile_id != "default" {
            args.push("--profile".to_string());
            args.push(target.hermes_profile_id.clone());
        }
        args.extend(["config".to_string(), "unset".to_string(), key]);
        self.run_cli(&args).map(|_| ())
    }

    fn mcp_binary_path(&self) -> String {
        self.mcp_bin.clone()
    }
}

fn which_in_path(bin: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let cand = dir.join(bin);
        if cand.is_file() {
            return Some(cand);
        }
    }
    None
}

/// In-memory mock CLI Hermes для интеграционных тестов 1-click привязки.
#[derive(Debug, Default)]
pub struct MockHermesCli {
    pub installed: bool,
    pub fail_set: bool,
    pub fail_unset: bool,
    pub entries: Mutex<HashMap<(String, String), Value>>,
}

impl MockHermesCli {
    pub fn ready() -> Self {
        Self {
            installed: true,
            fail_set: false,
            fail_unset: false,
            entries: Mutex::new(HashMap::new()),
        }
    }
}

impl HermesCliAdapter for MockHermesCli {
    fn discover(&self) -> HermesDiscoveryResult {
        if !self.installed {
            return HermesDiscoveryResult {
                status: "not_installed".to_string(),
                cli_version: None,
                mcp_binary_available: true,
                targets: Vec::new(),
                detail: Some("mock not installed".to_string()),
            };
        }
        HermesDiscoveryResult {
            status: "ready".to_string(),
            cli_version: Some("hermes 1.0.2".to_string()),
            mcp_binary_available: true,
            targets: vec![
                HermesTarget {
                    install_id: "local_default".to_string(),
                    hermes_profile_id: "default".to_string(),
                    label: "Hermes (default)".to_string(),
                },
                HermesTarget {
                    install_id: "local_default".to_string(),
                    hermes_profile_id: "work".to_string(),
                    label: "Hermes (work)".to_string(),
                },
            ],
            detail: None,
        }
    }

    fn config_set_mcp_server(
        &self,
        target: &HermesTarget,
        server_name: &str,
        entry: &HermesMcpServerEntry,
    ) -> Result<(), String> {
        if self.fail_set {
            return Err("simulated CLI config set failure".to_string());
        }
        let val = serde_json::to_value(entry).map_err(|e| e.to_string())?;
        self.entries
            .lock()
            .unwrap()
            .insert((target.hermes_profile_id.clone(), server_name.to_string()), val);
        Ok(())
    }

    fn config_get_mcp_server(
        &self,
        target: &HermesTarget,
        server_name: &str,
    ) -> Result<Option<Value>, String> {
        Ok(self
            .entries
            .lock()
            .unwrap()
            .get(&(target.hermes_profile_id.clone(), server_name.to_string()))
            .cloned())
    }

    fn config_unset_mcp_server(
        &self,
        target: &HermesTarget,
        server_name: &str,
    ) -> Result<(), String> {
        if self.fail_unset {
            return Err("simulated CLI config unset failure".to_string());
        }
        self.entries
            .lock()
            .unwrap()
            .remove(&(target.hermes_profile_id.clone(), server_name.to_string()));
        Ok(())
    }

    fn mcp_binary_path(&self) -> String {
        "callega-mcp".to_string()
    }
}

/// Живой экземпляр подключённого stdio-коннектора `callega-mcp`.
#[derive(Debug, Clone)]
struct LiveMcpInstance {
    initialized: bool,
    connected: bool,
    last_heartbeat: Instant,
}

/// Результат создания pending-привязки (одноразовый токен возвращается только по owner-каналу).
#[derive(Debug, Clone, Serialize)]
pub struct CreatedBindingResponse {
    pub binding: HermesBinding,
    pub credential_once: String,
    pub mcp_config_entry: HermesMcpServerEntry,
}

/// Ответ `POST /api/v1/hermes/runtime`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HermesRuntimeResponse {
    pub daemon_epoch: String,
    pub status: HermesBindingStatus,
    pub allowed_tools: Vec<String>,
    pub ttl_ms: u64,
}

/// Фаза MCP runtime handshake (`POST /api/v1/hermes/runtime`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HermesRuntimePhase {
    Initialized,
    ToolsListed,
    Heartbeat,
    Closed,
    Probe,
}

/// Менеджер 1-click привязок Hermes Agent и подтверждённых MCP-сеансов.
pub struct HermesBindingManager {
    db: Arc<Database>,
    event_bus: Arc<EventBus>,
    sandbox: Arc<CeSandbox>,
    security: Arc<SecurityManager>,
    cli: Arc<dyn HermesCliAdapter>,
    /// binding_id -> (mcp_instance_id -> LiveMcpInstance)
    live_instances: Mutex<HashMap<String, HashMap<String, LiveMcpInstance>>>,
    /// binding_id -> ever_connected_in_this_epoch
    ever_connected: Mutex<HashMap<String, bool>>,
}

impl HermesBindingManager {
    pub fn new(
        db: Arc<Database>,
        event_bus: Arc<EventBus>,
        sandbox: Arc<CeSandbox>,
        security: Arc<SecurityManager>,
        cli: Arc<dyn HermesCliAdapter>,
    ) -> Self {
        Self {
            db,
            event_bus,
            sandbox,
            security,
            cli,
            live_instances: Mutex::new(HashMap::new()),
            ever_connected: Mutex::new(HashMap::new()),
        }
    }

    pub fn discover(&self) -> HermesDiscoveryResult {
        self.cli.discover()
    }

    /// Валидирует и нормализует запрошенные scope (безопасный дефолт: `read,join`, `admin` запрещён).
    pub fn normalize_scopes(requested: &[String]) -> Result<Vec<String>, HermesError> {
        if requested.is_empty() {
            return Ok(vec!["read".to_string(), "join".to_string()]);
        }
        let mut out = Vec::new();
        for raw in requested {
            let s = raw.trim().to_ascii_lowercase();
            if !ALLOWED_BINDING_SCOPES.contains(&s.as_str()) {
                return Err(HermesError::InvalidScope(raw.clone()));
            }
            if !out.contains(&s) {
                out.push(s);
            }
        }
        // `read` всегда необходим для status/farm_list/transcript.
        if !out.iter().any(|s| s == "read") {
            out.insert(0, "read".to_string());
        }
        Ok(out)
    }

    /// Вычисляет пересечение scope привязки и CE Sandbox allowlist профиля.
    pub fn allowed_tools_for(scopes: &[String], profile: &BotProfile) -> Vec<String> {
        let has_scope = |s: &str| scopes.iter().any(|x| x == s);
        let ce_allows = |t: &str| {
            DEFAULT_SANDBOX_TOOLS.contains(&t) && profile.sandbox.is_tool_allowed(t)
        };
        let mut tools = Vec::new();
        if has_scope("join") {
            tools.push("callega_join".to_string());
            tools.push("callega_leave".to_string());
        }
        if has_scope("read") {
            tools.push("callega_farm_list".to_string());
            tools.push("callega_status".to_string());
            if ce_allows("meeting_read") {
                tools.push("callega_transcript".to_string());
            }
        }
        if has_scope("speak") && ce_allows("meeting_say") {
            tools.push("callega_say".to_string());
            tools.push("callega_dialogue".to_string());
        }
        if has_scope("screen") && ce_allows("screen_read") {
            tools.push("callega_screens".to_string());
        }
        if has_scope("summary") && ce_allows("summary_create") {
            tools.push("callega_summary".to_string());
        }
        tools
    }

    /// Собирает конфиг-объект `mcp_servers.<name>` для Hermes (без секретов и токена!).
    pub fn build_mcp_server_entry(&self, binding_id: &str, allowed_tools: Vec<String>) -> HermesMcpServerEntry {
        HermesMcpServerEntry {
            command: self.cli.mcp_binary_path(),
            args: vec![
                "--binding-id".to_string(),
                binding_id.to_string(),
                "--daemon-port".to_string(),
                self.security.daemon_port().to_string(),
            ],
            enabled: true,
            timeout: 30,
            connect_timeout: 10,
            tools: HermesMcpToolsFilter { include: allowed_tools },
            sampling: HermesFeatureToggle { enabled: false },
            elicitation: HermesFeatureToggle { enabled: false },
        }
    }

    /// Возвращает актуальный статус привязки с учётом живых подтверждённых MCP-сеансов.
    fn materialize_binding(&self, row: HermesBindingRow) -> HermesBinding {
        let mut b = row.binding;
        if b.status == HermesBindingStatus::Configured
            || b.status == HermesBindingStatus::Connected
            || b.status == HermesBindingStatus::Offline
        {
            let ttl = Duration::from_millis(HERMES_RUNTIME_TTL_MS);
            let now = Instant::now();
            let mut instances = self.live_instances.lock().unwrap();
            let active_count = if let Some(map) = instances.get_mut(&b.id) {
                map.retain(|_, inst| now.duration_since(inst.last_heartbeat) <= ttl);
                map.values().filter(|i| i.connected).count()
            } else {
                0
            };
            if active_count > 0 {
                b.status = HermesBindingStatus::Connected;
            } else {
                let was_connected = self
                    .ever_connected
                    .lock()
                    .unwrap()
                    .get(&b.id)
                    .copied()
                    .unwrap_or(false);
                if was_connected || b.last_seen_at.is_some() {
                    b.status = HermesBindingStatus::Offline;
                } else {
                    b.status = HermesBindingStatus::Configured;
                }
            }
        }
        b
    }

    pub fn list_bindings(&self, bot_profile_id: Option<&str>) -> Result<Vec<HermesBinding>, HermesError> {
        let rows = self.db.list_hermes_bindings(bot_profile_id)?;
        Ok(rows.into_iter().map(|r| self.materialize_binding(r)).collect())
    }

    pub fn get_binding(&self, id: &str) -> Result<Option<HermesBinding>, HermesError> {
        Ok(self
            .db
            .get_hermes_binding(id)?
            .map(|r| self.materialize_binding(r)))
    }

    /// Шаг 1 broker-потока: создаёт `pending`-привязку + одноразовый scoped Bearer-токен.
    pub fn create_pending_binding(
        &self,
        callega_profile_id: &str,
        target: HermesTarget,
        operation_id: &str,
        requested_scopes: &[String],
        agent_session_id: &str,
    ) -> Result<CreatedBindingResponse, HermesError> {
        let profile = self
            .db
            .get_bot_profile(callega_profile_id)?
            .ok_or_else(|| HermesError::ProfileNotFound(callega_profile_id.to_string()))?;
        // Fail-closed: строгая проверка CE Sandbox для любого привязываемого профиля.
        CeSandbox::enforce_strict_policy(&profile.sandbox)?;
        let _ = self.sandbox.verify_profile_policy(&profile)?;

        let scopes = Self::normalize_scopes(requested_scopes)?;
        let op_id = operation_id.trim();
        if op_id.is_empty() {
            return Err(HermesError::StateConflict("operation_id must not be empty".to_string()));
        }

        // Проверяем, нет ли уже активного (не отозванного) binding для той же тройки.
        if let Some(existing) = self.db.find_active_hermes_binding_for_target(
            callega_profile_id,
            &target.install_id,
            &target.hermes_profile_id,
        )? {
            if existing.operation_id != op_id {
                return Err(HermesError::StateConflict(format!(
                    "active binding {} already exists for profile {} -> {}:{}",
                    existing.binding.id,
                    callega_profile_id,
                    target.install_id,
                    target.hermes_profile_id
                )));
            }
        }

        let binding_id = format!("hb_{}", Uuid::new_v4().simple());
        let hex12 = &Uuid::new_v4().simple().to_string()[..12];
        let server_name = format!("callega_{hex12}");
        let token_label = format!("hermes-binding:{binding_id}");
        let created_tok = self.security.create_token(token_label, scopes.clone())?;

        let now = Utc::now();
        let binding = HermesBinding {
            id: binding_id.clone(),
            callega_profile_id: profile.id.clone(),
            target,
            server_name: server_name.clone(),
            scopes: scopes.clone(),
            status: HermesBindingStatus::Pending,
            reason: None,
            last_checked_at: None,
            last_seen_at: None,
            created_at: now,
            updated_at: now,
        };
        let row = HermesBindingRow {
            binding: binding.clone(),
            token_id: created_tok.token_id,
            expected_config_digest: None,
            operation_id: op_id.to_string(),
        };
        self.db.insert_hermes_binding(&row)?;

        let allowed_tools = Self::allowed_tools_for(&scopes, &profile);
        let mcp_entry = self.build_mcp_server_entry(&binding_id, allowed_tools);

        self.security.record_audit(
            agent_session_id,
            None,
            AgentAuditEventType::HermesBind,
            "hermes.binding.create_pending",
            &json!({
                "binding_id": binding_id,
                "callega_profile_id": profile.id,
                "server_name": server_name,
                "scopes": scopes,
            }),
            AuditResultStatus::Ok,
            None,
            None,
        );
        self.publish_status(&binding);

        Ok(CreatedBindingResponse {
            binding,
            credential_once: created_tok.plaintext_once,
            mcp_config_entry: mcp_entry,
        })
    }

    /// Шаг 2 broker-потока: подтверждает записанную конфигурацию Hermes -> `configured`.
    pub fn commit_binding(
        &self,
        binding_id: &str,
        operation_id: &str,
        server_name: &str,
        expected_config_digest: &str,
        agent_session_id: &str,
    ) -> Result<HermesBinding, HermesError> {
        let row = self
            .db
            .get_hermes_binding(binding_id)?
            .ok_or_else(|| HermesError::BindingNotFound(binding_id.to_string()))?;
        if row.binding.status != HermesBindingStatus::Pending {
            return Err(HermesError::StateConflict(format!(
                "binding {binding_id} is in state {:?}, expected pending",
                row.binding.status
            )));
        }
        if row.operation_id != operation_id || row.binding.server_name != server_name {
            return Err(HermesError::StateConflict("operation_id or server_name mismatch".to_string()));
        }
        self.db.commit_hermes_binding(binding_id, expected_config_digest)?;
        let updated = self
            .get_binding(binding_id)?
            .ok_or_else(|| HermesError::BindingNotFound(binding_id.to_string()))?;
        self.security.record_audit(
            agent_session_id,
            None,
            AgentAuditEventType::HermesBind,
            "hermes.binding.commit",
            &json!({
                "binding_id": updated.id,
                "callega_profile_id": updated.callega_profile_id,
                "server_name": updated.server_name,
            }),
            AuditResultStatus::Ok,
            None,
            None,
        );
        self.publish_status(&updated);
        Ok(updated)
    }

    /// Удобная 1-click операция подключения: создаёт pending-привязку, регистрирует запись
    /// через Hermes CLI (`config set` + `config get` readback, без ручного YAML) и коммитит `configured`.
    /// При сбое CLI немедленно отзывает выданный credential.
    pub fn connect_one_click(
        &self,
        callega_profile_id: &str,
        target: HermesTarget,
        operation_id: &str,
        requested_scopes: &[String],
        agent_session_id: &str,
    ) -> Result<CreatedBindingResponse, HermesError> {
        let created = self.create_pending_binding(
            callega_profile_id,
            target.clone(),
            operation_id,
            requested_scopes,
            agent_session_id,
        )?;

        if let Err(err) = self.cli.config_set_mcp_server(
            &target,
            &created.binding.server_name,
            &created.mcp_config_entry,
        ) {
            let _ = self.revoke_binding(&created.binding.id, agent_session_id);
            return Err(HermesError::Cli(err));
        }

        let readback = self
            .cli
            .config_get_mcp_server(&target, &created.binding.server_name)
            .map_err(|e| {
                let _ = self.revoke_binding(&created.binding.id, agent_session_id);
                HermesError::Cli(e)
            })?;
        let Some(readback_val) = readback else {
            let _ = self.revoke_binding(&created.binding.id, agent_session_id);
            return Err(HermesError::Cli(
                "Hermes config readback returned empty entry after config set".to_string(),
            ));
        };
        let digest = sha256_hex(&readback_val.to_string());
        let committed = self.commit_binding(
            &created.binding.id,
            operation_id,
            &created.binding.server_name,
            &digest,
            agent_session_id,
        )?;
        Ok(CreatedBindingResponse {
            binding: committed,
            credential_once: created.credential_once,
            mcp_config_entry: created.mcp_config_entry,
        })
    }

    /// Записывает результат ручной проверки (`probe`) — обновляет `last_checked_at`, не `connected`.
    pub fn record_probe_result(
        &self,
        binding_id: &str,
        ok: bool,
        reason: Option<String>,
    ) -> Result<HermesBinding, HermesError> {
        let row = self
            .db
            .get_hermes_binding(binding_id)?
            .ok_or_else(|| HermesError::BindingNotFound(binding_id.to_string()))?;
        if row.binding.status == HermesBindingStatus::Revoked {
            return Err(HermesError::StateConflict("binding is revoked".to_string()));
        }
        let diag_reason = if ok { None } else { reason };
        self.db.update_hermes_binding_probe(binding_id, diag_reason.as_deref())?;
        self.get_binding(binding_id)?
            .ok_or_else(|| HermesError::BindingNotFound(binding_id.to_string()))
    }

    /// Отзывает привязку: немедленно отзывает токен и сеансы доступа, затем удаляет ключ в Hermes CLI.
    pub fn revoke_binding(&self, binding_id: &str, agent_session_id: &str) -> Result<HermesBinding, HermesError> {
        let row = self
            .db
            .get_hermes_binding(binding_id)?
            .ok_or_else(|| HermesError::BindingNotFound(binding_id.to_string()))?;

        // 1. Сначала отзываем токен и живые сеансы (fail-closed даже при ошибке CLI).
        let _ = self.security.revoke_token(&row.token_id);
        self.live_instances.lock().unwrap().remove(binding_id);
        self.ever_connected.lock().unwrap().remove(binding_id);

        // 2. Пытаемся очистить только подтверждённо созданный ключ в Hermes CLI.
        let cleanup_note = match self
            .cli
            .config_unset_mcp_server(&row.binding.target, &row.binding.server_name)
        {
            Ok(()) => None,
            Err(err) => Some(format!("Доступ отозван; запись Hermes осталась: {err}")),
        };

        self.db
            .revoke_hermes_binding(binding_id, cleanup_note.as_deref())?;
        let revoked = self
            .get_binding(binding_id)?
            .ok_or_else(|| HermesError::BindingNotFound(binding_id.to_string()))?;

        self.security.record_audit(
            agent_session_id,
            None,
            AgentAuditEventType::HermesRevoke,
            "hermes.binding.revoke",
            &json!({
                "binding_id": revoked.id,
                "callega_profile_id": revoked.callega_profile_id,
                "cleanup_ok": cleanup_note.is_none(),
            }),
            AuditResultStatus::Ok,
            cleanup_note,
            None,
        );
        self.publish_status(&revoked);
        Ok(revoked)
    }

    /// Отзывает все привязки указанного профиля (перед удалением профиля).
    pub fn revoke_all_for_profile(&self, profile_id: &str, agent_session_id: &str) -> Result<usize, HermesError> {
        let rows = self.db.list_hermes_bindings(Some(profile_id))?;
        let mut count = 0;
        for row in rows {
            if row.binding.status != HermesBindingStatus::Revoked {
                let _ = self.revoke_binding(&row.binding.id, agent_session_id);
                count += 1;
            }
        }
        Ok(count)
    }

    /// Подтверждённый MCP runtime handshake & heartbeat (`POST /api/v1/hermes/runtime`).
    pub fn handle_runtime(
        &self,
        binding_id: &str,
        caller_token_id: &str,
        mcp_instance_id: &str,
        phase: HermesRuntimePhase,
    ) -> Result<HermesRuntimeResponse, HermesError> {
        let row = self
            .db
            .get_hermes_binding(binding_id)?
            .ok_or_else(|| HermesError::Unauthorized("unknown binding".to_string()))?;
        if row.token_id != caller_token_id {
            return Err(HermesError::Unauthorized("token does not match binding_id".to_string()));
        }
        if row.binding.status == HermesBindingStatus::Revoked {
            return Err(HermesError::Unauthorized("binding is revoked".to_string()));
        }
        let profile = self
            .db
            .get_bot_profile(&row.binding.callega_profile_id)?
            .ok_or_else(|| HermesError::ProfileNotFound(row.binding.callega_profile_id.clone()))?;
        let allowed_tools = if row.binding.status == HermesBindingStatus::Pending {
            Vec::new()
        } else {
            Self::allowed_tools_for(&row.binding.scopes, &profile)
        };
        let epoch = self.event_bus.daemon_epoch().to_string();
        let now_inst = Instant::now();

        match phase {
            HermesRuntimePhase::Probe => {
                // Probe обновляет только last_checked_at, никогда не переводит в connected!
                self.db.update_hermes_binding_probe(binding_id, None)?;
                let current = self.get_binding(binding_id)?.unwrap_or(row.binding);
                return Ok(HermesRuntimeResponse {
                    daemon_epoch: epoch,
                    status: current.status,
                    allowed_tools,
                    ttl_ms: HERMES_RUNTIME_TTL_MS,
                });
            }
            HermesRuntimePhase::Initialized => {
                if row.binding.status == HermesBindingStatus::Pending {
                    return Err(HermesError::StateConflict("binding is still pending commit".to_string()));
                }
                let mut map = self.live_instances.lock().unwrap();
                map.entry(binding_id.to_string()).or_default().insert(
                    mcp_instance_id.to_string(),
                    LiveMcpInstance {
                        initialized: true,
                        connected: false,
                        last_heartbeat: now_inst,
                    },
                );
            }
            HermesRuntimePhase::ToolsListed => {
                if row.binding.status == HermesBindingStatus::Pending {
                    return Err(HermesError::StateConflict("binding is still pending commit".to_string()));
                }
                let mut map = self.live_instances.lock().unwrap();
                let inst_map = map.entry(binding_id.to_string()).or_default();
                let valid_init = inst_map
                    .get(mcp_instance_id)
                    .map(|i| i.initialized)
                    .unwrap_or(false);
                if !valid_init {
                    return Err(HermesError::StateConflict(
                        "tools_listed requires prior initialized handshake for this mcp_instance_id".to_string(),
                    ));
                }
                if let Some(inst) = inst_map.get_mut(mcp_instance_id) {
                    inst.connected = true;
                    inst.last_heartbeat = now_inst;
                }
                drop(map);
                self.ever_connected.lock().unwrap().insert(binding_id.to_string(), true);
                self.db.touch_hermes_binding_seen(binding_id)?;
            }
            HermesRuntimePhase::Heartbeat => {
                let mut map = self.live_instances.lock().unwrap();
                if let Some(inst) = map.get_mut(binding_id).and_then(|m| m.get_mut(mcp_instance_id)) {
                    inst.last_heartbeat = now_inst;
                    if inst.connected {
                        drop(map);
                        self.db.touch_hermes_binding_seen(binding_id)?;
                    }
                } else {
                    return Err(HermesError::StateConflict(
                        "unknown mcp_instance_id; re-run initialize -> tools/list".to_string(),
                    ));
                }
            }
            HermesRuntimePhase::Closed => {
                let mut map = self.live_instances.lock().unwrap();
                if let Some(inst_map) = map.get_mut(binding_id) {
                    inst_map.remove(mcp_instance_id);
                }
            }
        }

        let updated = self.get_binding(binding_id)?.unwrap_or(row.binding);
        self.publish_status(&updated);
        Ok(HermesRuntimeResponse {
            daemon_epoch: epoch,
            status: updated.status,
            allowed_tools,
            ttl_ms: HERMES_RUNTIME_TTL_MS,
        })
    }

    fn publish_status(&self, binding: &HermesBinding) {
        self.event_bus.publish(
            None,
            DaemonEventPayload::HermesBindingStatus {
                binding_id: binding.id.clone(),
                bot_profile_id: binding.callega_profile_id.clone(),
                status: binding.status,
                reason: binding.reason.clone(),
                last_seen_at: binding.last_seen_at,
            },
        );
    }
}
