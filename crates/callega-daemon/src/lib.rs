//! # callega-daemon
//!
//! Нативный локальный Rust-демон **Callega**:
//! * `db`: SQLite (rusqlite bundled, WAL + FTS5) со всеми таблицами и полнотекстовым поиском.
//! * `event_bus`: типизированный `tokio::sync::broadcast::Sender<DaemonEvent>` + ring-buffer replay.
//! * `sandbox`: fail-closed CE Sandbox Enforcement для встроенных ботов.
//! * `supervisor`: Bot Farm Supervisor (N одновременных встреч, дедупликация URL, JSONL IPC).
//! * `services`: 1-click Local STT/TTS healthcheck (`no_proxy()`), встроенный transcribe.cpp и manual config.
//! * `security`: loopback по умолчанию, опциональный LAN, Origin/Host проверка, SHA-256 Bearer-токены и Agent Audit Trail.
//! * `summary`: Proactive Summary & Action Plan (оффлайн-экстрактор + опциональный LLM).
//! * `api`: Axum REST, WebSocket и встроенный `/mcp` Streamable HTTP JSON-RPC 2.0.

#![deny(unsafe_code)]

pub mod api;
pub mod db;
pub mod event_bus;
pub mod hermes_bindings;
pub mod room_floor;
pub mod sandbox;
pub mod security;
pub mod services;
pub mod stt;
pub mod summary;
pub mod supervisor;

use std::path::PathBuf;
use std::sync::Arc;

use chrono::{DateTime, Utc};

use crate::db::Database;
use crate::event_bus::EventBus;
use crate::hermes_bindings::{HermesBindingManager, HermesCliAdapter, RealHermesCli};
use crate::sandbox::CeSandbox;
use crate::security::SecurityManager;
use crate::services::ServiceManager;
use crate::supervisor::{BotSupervisor, WorkerSpawner};

/// Разделяемое состояние Axum-приложения `callega-daemon`.
pub struct AppState {
    pub db: Arc<Database>,
    pub event_bus: Arc<EventBus>,
    pub sandbox: Arc<CeSandbox>,
    pub supervisor: Arc<BotSupervisor>,
    pub services: Arc<ServiceManager>,
    pub stt_engine: Arc<stt::SttEngine>,
    pub security: Arc<SecurityManager>,
    pub hermes: Arc<HermesBindingManager>,
    pub started_at: DateTime<Utc>,
    pub data_dir: PathBuf,
}

#[derive(Debug, thiserror::Error)]
pub enum StartupError {
    #[error(transparent)]
    Sandbox(#[from] sandbox::SandboxError),
    #[error("failed to reconcile stale meetings: {0}")]
    Database(#[from] db::DbError),
}

impl AppState {
    /// Собирает полный стек зависимостей демона поверх указанной БД, data_dir и spawner.
    pub fn build(
        db: Arc<Database>,
        data_dir: PathBuf,
        daemon_port: u16,
        spawner: Arc<dyn WorkerSpawner>,
    ) -> Result<Arc<Self>, StartupError> {
        Self::build_with_hermes_cli(
            db,
            data_dir,
            daemon_port,
            spawner,
            Arc::new(RealHermesCli::from_env()),
        )
    }

    /// Вариант сборки с подменяемым `HermesCliAdapter` (для детерминированных интеграционных тестов).
    pub fn build_with_hermes_cli(
        db: Arc<Database>,
        data_dir: PathBuf,
        daemon_port: u16,
        spawner: Arc<dyn WorkerSpawner>,
        hermes_cli: Arc<dyn HermesCliAdapter>,
    ) -> Result<Arc<Self>, StartupError> {
        let event_bus = Arc::new(EventBus::with_defaults());
        let sandbox = Arc::new(CeSandbox::new(&data_dir)?);
        db.end_stale_meetings()?;
        let services = Arc::new(ServiceManager::new(
            db.clone(),
            event_bus.clone(),
            sandbox.data_root().to_path_buf(),
        ));
        let stt_engine = services.stt_engine.clone();
        let supervisor = Arc::new(
            BotSupervisor::new(db.clone(), event_bus.clone(), sandbox.clone(), spawner)
                .with_stt(stt_engine.clone(), daemon_port),
        );
        let security = Arc::new(SecurityManager::new(
            db.clone(),
            event_bus.clone(),
            daemon_port,
        ));
        let hermes = Arc::new(HermesBindingManager::new(
            db.clone(),
            event_bus.clone(),
            sandbox.clone(),
            security.clone(),
            hermes_cli,
        ));

        let resolved_data_dir = sandbox.data_root().to_path_buf();
        Ok(Arc::new(Self {
            db,
            event_bus,
            sandbox,
            supervisor,
            stt_engine,
            services,
            security,
            hermes,
            started_at: Utc::now(),
            data_dir: resolved_data_dir,
        }))
    }
}
