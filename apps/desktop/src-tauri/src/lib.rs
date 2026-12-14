//! Callega Desktop — Tauri v2 runtime с системным треем и управлением `callega-daemon`.

pub mod commands;
pub mod daemon_sidecar;
pub mod dictation;
pub mod island;

use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, RunEvent};

use crate::daemon_sidecar::DaemonSidecar;
use crate::dictation::DictationController;
use crate::island::IslandController;

fn show_main_window(app: &AppHandle) -> tauri::Result<bool> {
    let Some(window) = app.get_webview_window("main") else {
        return Ok(false);
    };
    window.show()?;
    window.unminimize()?;
    window.set_focus()?;
    Ok(true)
}

fn build_system_tray(app: &tauri::App) -> tauri::Result<()> {
    let open_item = MenuItem::with_id(app, "open", "Открыть Callega", true, None::<&str>)?;
    let island_item = MenuItem::with_id(
        app,
        "island_toggle",
        "Показать / скрыть остров",
        true,
        None::<&str>,
    )?;
    let dictate_item = MenuItem::with_id(
        app,
        "dictation_toggle",
        "Быстрая диктовка: начать / завершить",
        true,
        None::<&str>,
    )?;
    let dictate_cancel_item = MenuItem::with_id(
        app,
        "dictation_cancel",
        "Отменить диктовку",
        true,
        None::<&str>,
    )?;
    let data_item = MenuItem::with_id(
        app,
        "open_data_dir",
        "Папка данных Callega",
        true,
        None::<&str>,
    )?;
    let quit_item = MenuItem::with_id(app, "quit", "Выход", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[
            &open_item,
            &island_item,
            &dictate_item,
            &dictate_cancel_item,
            &data_item,
            &quit_item,
        ],
    )?;

    let mut builder = TrayIconBuilder::with_id("callega-tray")
        .menu(&menu)
        .tooltip("Callega — встречи и быстрая диктовка")
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => {
                let _ = show_main_window(app);
            }
            "island_toggle" => {
                let island = app.state::<IslandController>();
                if let Err(err) = island.set_visible(app, !island.snapshot().visible) {
                    eprintln!("island toggle: {err}");
                }
            }
            "dictation_toggle" => {
                if let Some(dictation) = app.try_state::<DictationController>() {
                    dictation.toggle_from_tray(app);
                }
            }
            "dictation_cancel" => {
                if let Some(dictation) = app.try_state::<DictationController>() {
                    let _ = dictation.cancel_session(app, None);
                }
            }
            "open_data_dir" => {
                let _ = commands::open_data_dir();
            }
            "quit" => {
                if let Some(dictation) = app.try_state::<DictationController>() {
                    dictation.shutdown(app);
                }
                if let Some(sidecar) = app.try_state::<DaemonSidecar>() {
                    sidecar.stop();
                }
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                let _ = show_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }

    builder.build(app)?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let sidecar = DaemonSidecar::new();
    sidecar.ensure_started();
    let dictation = DictationController::new();

    let app = tauri::Builder::default()
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    if let Some(controller) = app.try_state::<DictationController>() {
                        controller.handle_global_shortcut(app, event.state());
                    }
                })
                .build(),
        )
        .manage(sidecar)
        .manage(dictation)
        .manage(IslandController::default())
        .setup(|app| {
            build_system_tray(app)?;
            app.state::<IslandController>().init(app.handle())?;
            if let Some(controller) = app.try_state::<DictationController>() {
                controller.init_on_startup(app.handle());
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::daemon_health,
            commands::copy_text,
            commands::open_data_dir,
            commands::island_get_state,
            commands::island_set_visible,
            commands::island_set_mode,
            commands::island_set_exclude_capture,
            commands::island_focus_main,
            commands::dictation_get,
            commands::dictation_configure,
            commands::dictation_start,
            commands::dictation_stop,
            commands::dictation_cancel,
            commands::dictation_retry_copy,
            commands::dictation_discard_pending,
            commands::dictation_check_prereqs,
            commands::open_windows_mic_settings,
        ])
        .build(tauri::generate_context!())
        .expect("failed to build Callega Tauri application");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            if let Some(controller) = app_handle.try_state::<DictationController>() {
                controller.shutdown(app_handle);
            }
            if let Some(sidecar) = app_handle.try_state::<DaemonSidecar>() {
                sidecar.stop();
            }
        }
    });
}
