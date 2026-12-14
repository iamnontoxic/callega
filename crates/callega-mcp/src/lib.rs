//! # callega-mcp
//!
//! Нативный Universal MCP Server для **Callega** (MIT, Rust/Tauri v2 + MCP + WebRTC Worker).
//!
//! Быстрый бинарь `callega-mcp` (старт за миллисекунды: current-thread tokio runtime,
//! никакой тяжёлой инициализации), говорящий по **stdio** newline-delimited
//! JSON-RPC 2.0 (MCP). Все логи — строго в `stderr`, `stdout` чист для протокола.
//!
//! Модули:
//! * [`attribution`] — атрибуция вызывающего агента (`clientInfo` из `initialize`,
//!   `CALLEGA_AGENT_NAME`, `CALLEGA_AGENT_TOKEN` → заголовки `X-Callega-Agent` /
//!   `Authorization: Bearer` в daemon для Agent Audit Trail);
//! * [`daemon_client`] — HTTP-клиент к `callega-daemon` (`http://127.0.0.1:47821`,
//!   `CALLEGA_DAEMON_URL`, `reqwest` c `no_proxy()`) с `ensure_daemon_running()`
//!   (auto-spawn соседнего `callega-daemon.exe`);
//! * [`tools`] — схемы 9 инструментов `callega_*` и жёсткая локальная проверка
//!   явного `meeting_id` для per-meeting команд;
//! * [`resources`] — `meeting://<id>/transcript|screens|summary`;
//! * [`prompts`] — `meeting_minutes`, `meeting_qa`, `voice_assistant_brief`;
//! * [`server`] — диспетчер JSON-RPC 2.0 (`initialize`, `ping`, `tools/*`,
//!   `resources/*`, `prompts/*`).
//!
//! Ключевые инварианты:
//! * **Explicit-by-design**: ни один per-meeting тул не подставляет «последнюю»
//!   встречу — `meeting_id` обязателен и проверяется локально до похода в daemon.
//! * **Атрибуция каждого вызова**: `clientInfo.name/version` из `initialize`
//!   и Bearer-токен передаются в daemon на каждый `POST /mcp` / REST-вызов.
//! * **Никаких секретов в stdout**: только JSON-RPC; всё диагностика — в `stderr`.

#![forbid(unsafe_code)]

pub mod attribution;
pub mod daemon_client;
pub mod prompts;
pub mod resources;
pub mod server;
pub mod tools;

/// Версия MCP-протокола, поддерживаемая сервером (совпадает с callega-daemon).
pub const PROTOCOL_VERSION: &str = "2025-03-26";

/// Имя сервера для `serverInfo` в ответе `initialize`.
pub const SERVER_NAME: &str = "callega-mcp";

use std::sync::OnceLock;

/// Уровень логирования из `CALLEGA_MCP_LOG` (0 = выкл, 1 = warn, 2 = info, 3 = debug).
fn log_level() -> u8 {
    static LEVEL: OnceLock<u8> = OnceLock::new();
    *LEVEL.get_or_init(|| {
        let raw = std::env::var("CALLEGA_MCP_LOG")
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        match raw.as_str() {
            "trace" | "debug" => 3,
            "info" => 2,
            "warn" | "warning" => 1,
            "error" => 1,
            _ => 0,
        }
    })
}

/// Лог в stderr (уровень warn и выше). stdout никогда не трогаем — там JSON-RPC.
pub fn log_stderr(message: &str) {
    if log_level() >= 1 {
        eprintln!("callega-mcp: {message}");
    }
}

/// Отладочный лог в stderr (уровень debug).
pub fn log_stderr_debug(message: &str) {
    if log_level() >= 3 {
        eprintln!("callega-mcp: {message}");
    }
}
