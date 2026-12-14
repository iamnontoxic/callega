//! Точка входа бинаря `callega-mcp`.
//!
//! Быстрый старт (единицы миллисекунд): current-thread tokio runtime, клиент daemon
//! строится лениво-дёшево, никакого tracing-subscriber. Читает newline-delimited
//! JSON-RPC 2.0 из stdin, пишет ответы в stdout, все логи — строго в stderr.

#![forbid(unsafe_code)]

use std::io::{BufRead, Write};
use std::sync::Arc;
use std::time::Duration;

use callega_mcp::server::McpServer;

struct CliArgs {
    binding_id: Option<String>,
    daemon_port: Option<u16>,
    probe: bool,
}

fn parse_cli_args() -> Result<CliArgs, String> {
    let mut out = CliArgs {
        binding_id: None,
        daemon_port: None,
        probe: false,
    };
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--binding-id" => {
                let val = args
                    .next()
                    .ok_or_else(|| "--binding-id requires a value".to_string())?;
                if val.trim().is_empty() {
                    return Err("--binding-id cannot be empty".to_string());
                }
                out.binding_id = Some(val);
            }
            "--daemon-port" => {
                let val = args
                    .next()
                    .ok_or_else(|| "--daemon-port requires a numeric port".to_string())?;
                let port: u16 = val
                    .trim()
                    .parse()
                    .map_err(|_| format!("invalid --daemon-port: {val}"))?;
                if port == 0 {
                    return Err("--daemon-port must be between 1 and 65535".to_string());
                }
                out.daemon_port = Some(port);
            }
            "--probe" => {
                out.probe = true;
            }
            other => {
                return Err(format!("unknown argument: {other}"));
            }
        }
    }
    Ok(out)
}

fn main() {
    let cli = match parse_cli_args() {
        Ok(cli) => cli,
        Err(err) => {
            eprintln!("callega-mcp: {err}");
            std::process::exit(2);
        }
    };
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .expect("failed to build tokio runtime");
    let server = match McpServer::from_cli_and_env(cli.binding_id, cli.daemon_port) {
        Ok(server) => Arc::new(server),
        Err(err) => {
            eprintln!("callega-mcp: failed to initialize daemon client: {err}");
            std::process::exit(1);
        }
    };

    if cli.probe {
        match runtime.block_on(server.send_probe()) {
            Ok(ack) => {
                eprintln!("callega-mcp: probe ok (status={})", ack.status);
                std::process::exit(0);
            }
            Err(err) => {
                eprintln!("callega-mcp: probe failed: {err}");
                std::process::exit(1);
            }
        }
    }

    callega_mcp::log_stderr_debug(&format!(
        "stdio MCP server ready (daemon at {}, bound={})",
        server.daemon().base_url(),
        server.is_bound()
    ));

    // Для bound-привязки Hermes держим фоновый heartbeat каждые 10 с (TTL на стороне daemon = 30 с).
    let heartbeat_handle = if server.is_bound() {
        let srv = server.clone();
        Some(runtime.spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_secs(10));
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            ticker.tick().await; // первый тик пропускаем
            loop {
                ticker.tick().await;
                if srv.is_runtime_connected() {
                    if let Err(err) = srv.send_heartbeat().await {
                        callega_mcp::log_stderr(&format!("hermes runtime heartbeat failed: {err}"));
                    }
                }
            }
        }))
    } else {
        None
    };

    let stdin = std::io::stdin();
    let stdout = std::io::stdout();
    let mut out = stdout.lock();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if let Some(response) = runtime.block_on(server.handle_line(&line)) {
            let _ = writeln!(out, "{response}");
            let _ = out.flush();
        }
    }

    if let Some(handle) = heartbeat_handle {
        handle.abort();
    }
    runtime.block_on(server.send_closed());
}
