//! Команды Tauri: демон, системные функции, диктовка и остров.

use std::process::Command;
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, State};

use crate::daemon_sidecar::{resolve_data_dir, DaemonSidecar};
use crate::dictation::{
    write_clipboard_text, DictationConfigureRequest, DictationController, DictationPrereqsReport,
    DictationSnapshot, DictationStartResponse,
};
use crate::island::{IslandController, IslandState};

#[derive(Debug, Clone, Serialize)]
pub struct DaemonHealthReport {
    pub reachable: bool,
    pub daemon_url: String,
    pub sidecar_managed: bool,
    pub sidecar_pid: Option<u32>,
    pub health: Option<serde_json::Value>,
    pub error: Option<String>,
}

/// Проверяет доступность локального `callega-daemon` (`GET /api/v1/health`).
#[tauri::command]
pub async fn daemon_health(
    sidecar: State<'_, DaemonSidecar>,
) -> Result<DaemonHealthReport, String> {
    let base_url = sidecar.daemon_url().to_string();
    let sidecar_pid = sidecar.managed_pid();
    let sidecar_managed = sidecar_pid.is_some();
    let endpoint = format!("{base_url}/api/v1/health");

    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(2))
        .build()
        .map_err(|e| format!("http client init error: {e}"))?;

    match client.get(&endpoint).send().await {
        Ok(resp) if resp.status().is_success() => {
            let payload = resp.json::<serde_json::Value>().await.ok();
            Ok(DaemonHealthReport {
                reachable: true,
                daemon_url: base_url,
                sidecar_managed,
                sidecar_pid,
                health: payload,
                error: None,
            })
        }
        Ok(resp) => Ok(DaemonHealthReport {
            reachable: false,
            daemon_url: base_url,
            sidecar_managed,
            sidecar_pid,
            health: None,
            error: Some(format!("HTTP {}", resp.status())),
        }),
        Err(err) => Ok(DaemonHealthReport {
            reachable: false,
            daemon_url: base_url,
            sidecar_managed,
            sidecar_pid,
            health: None,
            error: Some(err.to_string()),
        }),
    }
}

/// Копирует текст (включая кириллицу) в системный буфер обмена.
#[tauri::command]
pub fn copy_text(text: String) -> Result<bool, String> {
    write_clipboard_text(&text)?;
    Ok(true)
}

#[tauri::command]
pub fn island_get_state(island: State<'_, IslandController>) -> IslandState {
    island.snapshot()
}

#[tauri::command]
pub fn island_set_visible(
    app: AppHandle,
    island: State<'_, IslandController>,
    visible: bool,
) -> Result<IslandState, String> {
    island.set_visible(&app, visible)
}

#[tauri::command]
pub fn island_set_mode(
    app: AppHandle,
    island: State<'_, IslandController>,
    mode: String,
) -> Result<IslandState, String> {
    island.set_mode(&app, mode.parse()?)
}

#[tauri::command]
pub fn island_set_exclude_capture(
    app: AppHandle,
    island: State<'_, IslandController>,
    exclude: bool,
) -> Result<IslandState, String> {
    island.set_exclude_capture(&app, exclude)
}

#[tauri::command]
pub fn island_focus_main(app: AppHandle) -> Result<bool, String> {
    crate::show_main_window(&app).map_err(|err| err.to_string())
}

/// Возвращает текущее состояние и настройки быстрой диктовки.
#[tauri::command]
pub fn dictation_get(dictation: State<'_, DictationController>) -> DictationSnapshot {
    dictation.snapshot()
}

/// Включает/выключает диктовку и переназначает глобальное сочетание клавиш.
#[tauri::command]
pub fn dictation_configure(
    app: AppHandle,
    dictation: State<'_, DictationController>,
    req: DictationConfigureRequest,
) -> Result<DictationSnapshot, String> {
    dictation.configure(&app, req)
}

/// Запускает сеанс диктовки вручную (кнопка в UI / «Попробовать»).
#[tauri::command]
pub fn dictation_start(
    app: AppHandle,
    dictation: State<'_, DictationController>,
) -> Result<DictationStartResponse, String> {
    dictation.start_session(&app)
}

/// Останавливает запись и запускает локальное распознавание.
#[tauri::command]
pub fn dictation_stop(
    app: AppHandle,
    dictation: State<'_, DictationController>,
    session_id: Option<String>,
) -> Result<bool, String> {
    dictation.stop_session(&app, session_id.as_deref())
}

/// Отменяет активную диктовку без записи в буфер.
#[tauri::command]
pub fn dictation_cancel(
    app: AppHandle,
    dictation: State<'_, DictationController>,
    session_id: Option<String>,
) -> Result<bool, String> {
    dictation.cancel_session(&app, session_id.as_deref())
}

/// Повторяет копирование последнего распознанного текста из RAM (без нового STT).
#[tauri::command]
pub fn dictation_retry_copy(
    app: AppHandle,
    dictation: State<'_, DictationController>,
    session_id: Option<String>,
) -> Result<bool, String> {
    dictation.retry_copy(&app, session_id.as_deref())
}

/// Стирает ожидающий копирования текст из RAM.
#[tauri::command]
pub fn dictation_discard_pending(
    app: AppHandle,
    dictation: State<'_, DictationController>,
    session_id: Option<String>,
) -> Result<bool, String> {
    dictation.discard_pending(&app, session_id.as_deref())
}

/// Проверяет доступность микрофона и локальной модели распознавания (127.0.0.1:8765).
#[tauri::command]
pub async fn dictation_check_prereqs(
    dictation: State<'_, DictationController>,
) -> Result<DictationPrereqsReport, String> {
    Ok(dictation.check_prereqs().await)
}

/// Открывает системные настройки разрешений микрофона (Windows).
#[tauri::command]
pub fn open_windows_mic_settings() -> Result<bool, String> {
    #[cfg(target_os = "windows")]
    {
        Command::new("cmd")
            .args(["/C", "start", "", "ms-settings:privacy-microphone"])
            .spawn()
            .map_err(|e| format!("Не удалось открыть настройки микрофона: {e}"))?;
        return Ok(true);
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(false)
    }
}

/// Создаёт (если отсутствует) и открывает папку данных Callega в системном файловом менеджере.
#[tauri::command]
pub fn open_data_dir() -> Result<String, String> {
    let dir = resolve_data_dir();
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("failed to create data dir {}: {e}", dir.display()))?;

    let path_str = dir.to_string_lossy().to_string();
    open_folder_in_os(&path_str)?;
    Ok(path_str)
}

pub fn open_folder_in_os(path: &str) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        Command::new("explorer")
            .arg(path)
            .spawn()
            .map_err(|e| format!("failed to launch explorer: {e}"))?;
        return Ok(());
    }

    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(path)
            .spawn()
            .map_err(|e| format!("failed to launch Finder: {e}"))?;
        return Ok(());
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Command::new("xdg-open")
            .arg(path)
            .spawn()
            .map_err(|e| format!("failed to launch xdg-open: {e}"))?;
        return Ok(());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn health_report_serializes_cleanly() {
        let report = DaemonHealthReport {
            reachable: false,
            daemon_url: "http://127.0.0.1:47821".to_string(),
            sidecar_managed: false,
            sidecar_pid: None,
            health: None,
            error: Some("offline".to_string()),
        };
        let json = serde_json::to_value(&report).expect("serialize");
        assert_eq!(json["reachable"], serde_json::json!(false));
        assert_eq!(
            json["daemon_url"],
            serde_json::json!("http://127.0.0.1:47821")
        );
    }
}
