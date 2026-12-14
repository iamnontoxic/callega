//! Точка входа бинарника `callega-daemon`.
//!
//! Биндится по умолчанию на `127.0.0.1:47821` (явный `CALLEGA_BIND_ADDR` для LAN),
//! открывает SQLite WAL/FTS5 в `<data_dir>/callega.db` и поднимает Axum REST/WS/MCP сервер.

#![forbid(unsafe_code)]

use std::sync::Arc;

use callega_daemon::api::build_router;
use callega_daemon::db::Database;
use callega_daemon::sandbox::CeSandbox;
use callega_daemon::security::resolve_bind_addr;
use callega_daemon::supervisor::ProcessWorkerSpawner;
use callega_daemon::AppState;
use tokio::net::TcpListener;
use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| EnvFilter::new("callega_daemon=info,axum=info"));
    tracing_subscriber::fmt().with_env_filter(filter).init();

    let addr = resolve_bind_addr();
    let data_dir = CeSandbox::resolve_default_data_dir();
    let db_path = data_dir.join("callega.db");

    // Не завершаем встречи работающего демона при попытке повторного запуска.
    let listener = TcpListener::bind(addr).await?;
    // A specific LAN address, ::1 or a loopback alias does not accept 127.0.0.1.
    // Keep Desktop and the worker's private STT endpoint reachable on IPv4.
    let local = if addr.ip() != std::net::Ipv4Addr::LOCALHOST && !addr.ip().is_unspecified() {
        Some(TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, addr.port())).await?)
    } else {
        None
    };

    let db = Arc::new(Database::open(&db_path)?);
    let spawner = Arc::new(ProcessWorkerSpawner::from_env());
    let state = AppState::build(db, data_dir.clone(), addr.port(), spawner)?;

    // Провижиним дефолтные профили в CE Sandbox при старте.
    for profile in state.db.list_bot_profiles().unwrap_or_default() {
        if let Err(err) = state.sandbox.provision_profile(&profile) {
            tracing::warn!(bot_id = %profile.id, %err, "default bot profile failed sandbox provisioning");
        }
    }

    let app = build_router(state.clone());
    tracing::info!(%addr, data_dir = %state.data_dir.display(), "callega-daemon listening");
    tokio::try_join!(serve(listener, app.clone()), async {
        if let Some(listener) = local {
            serve(listener, app).await?;
        }
        Ok::<_, std::io::Error>(())
    })?;
    tracing::info!("callega-daemon shutting down active bot farm sessions...");
    state.supervisor.shutdown_all().await;
    Ok(())
}

async fn serve(listener: TcpListener, app: axum::Router) -> std::io::Result<()> {
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .with_graceful_shutdown(async {
        let _ = tokio::signal::ctrl_c().await;
    })
    .await
}
