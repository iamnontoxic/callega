//! Управление жизненным циклом локального sidecar-процесса `callega-daemon`.

use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;

pub const DEFAULT_DAEMON_PORT: u16 = 47821;

/// Определяет loopback URL демона (`CALLEGA_DAEMON_PORT` или `47821`).
pub fn resolve_daemon_port() -> u16 {
    std::env::var("CALLEGA_DAEMON_PORT")
        .ok()
        .and_then(|raw| raw.trim().parse::<u16>().ok())
        .filter(|port| *port > 0)
        .unwrap_or(DEFAULT_DAEMON_PORT)
}

pub fn resolve_daemon_base_url() -> String {
    format!("http://127.0.0.1:{}", resolve_daemon_port())
}

/// Вычисляет директорию данных Callega (`CALLEGA_DATA_DIR` или `%LOCALAPPDATA%/Callega`).
pub fn resolve_data_dir() -> PathBuf {
    if let Ok(custom) = std::env::var("CALLEGA_DATA_DIR") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
        let trimmed = local_app_data.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join("Callega");
        }
    }
    if let Ok(xdg) = std::env::var("XDG_DATA_HOME") {
        let trimmed = xdg.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join("callega");
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        let trimmed = home.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed)
                .join(".local")
                .join("share")
                .join("callega");
        }
    }
    std::env::temp_dir().join("callega-data")
}

/// Состояние управляемого дочернего `callega-daemon`.
pub struct DaemonSidecar {
    child: Mutex<Option<Child>>,
    daemon_url: String,
    port: u16,
}

impl DaemonSidecar {
    pub fn new() -> Self {
        let port = resolve_daemon_port();
        Self {
            child: Mutex::new(None),
            daemon_url: format!("http://127.0.0.1:{port}"),
            port,
        }
    }

    pub fn daemon_url(&self) -> &str {
        &self.daemon_url
    }

    /// Возвращает PID, если sidecar был запущен этим десктопным процессом и ещё жив.
    pub fn managed_pid(&self) -> Option<u32> {
        let mut guard = self.child.lock().ok()?;
        if let Some(child) = guard.as_mut() {
            match child.try_wait() {
                Ok(None) => return Some(child.id()),
                Ok(Some(_)) | Err(_) => {
                    *guard = None;
                }
            }
        }
        None
    }

    /// Запускает `callega-daemon`, если порт ещё не занят внешним экземпляром.
    pub fn ensure_started(&self) {
        if self.is_port_open() {
            return;
        }
        let Some(bin_path) = locate_daemon_binary() else {
            return;
        };
        let mut cmd = Command::new(&bin_path);
        cmd.env("CALLEGA_DAEMON_PORT", self.port.to_string())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());

        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        if let Ok(child) = cmd.spawn() {
            if let Ok(mut guard) = self.child.lock() {
                *guard = Some(child);
            }
        }
    }

    /// Останавливает управляемый sidecar при выходе из приложения.
    pub fn stop(&self) {
        if let Ok(mut guard) = self.child.lock() {
            if let Some(mut child) = guard.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }

    fn is_port_open(&self) -> bool {
        let addr = std::net::SocketAddr::from(([127, 0, 0, 1], self.port));
        TcpStream::connect_timeout(&addr, Duration::from_millis(250)).is_ok()
    }
}

impl Default for DaemonSidecar {
    fn default() -> Self {
        Self::new()
    }
}

impl Drop for DaemonSidecar {
    fn drop(&mut self) {
        self.stop();
    }
}

/// Ищет исполняемый файл `callega-daemon` (env, рядом с exe, или в workspace target).
pub fn locate_daemon_binary() -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("CALLEGA_DAEMON_BIN") {
        let path = PathBuf::from(explicit.trim());
        if path.is_file() {
            return Some(path);
        }
    }

    let bin_name = if cfg!(target_os = "windows") {
        "callega-daemon.exe"
    } else {
        "callega-daemon"
    };

    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join(bin_name));
            candidates.push(dir.join("binaries").join(bin_name));
        }
    }

    // Dev-путь относительно `apps/desktop/src-tauri` → `<repo>/target/{debug,release}`
    if let Ok(cwd) = std::env::current_dir() {
        for ancestor in cwd.ancestors().take(4) {
            candidates.push(ancestor.join("target").join("release").join(bin_name));
            candidates.push(ancestor.join("target").join("debug").join(bin_name));
        }
    }

    candidates.into_iter().find(|p| is_existing_file(p))
}

fn is_existing_file(path: &Path) -> bool {
    path.is_file()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn daemon_url_uses_loopback() {
        let url = resolve_daemon_base_url();
        assert!(url.starts_with("http://127.0.0.1:"));
    }

    #[test]
    fn data_dir_is_non_empty() {
        let dir = resolve_data_dir();
        assert!(!dir.as_os_str().is_empty());
    }

    #[test]
    fn sidecar_starts_unmanaged() {
        let sidecar = DaemonSidecar::new();
        assert!(sidecar.managed_pid().is_none());
        assert!(sidecar.daemon_url().starts_with("http://127.0.0.1:"));
    }
}
