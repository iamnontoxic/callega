//! Native overlay for the Dynamic Island webview.

use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, Emitter, Listener, LogicalSize, Manager, PhysicalPosition, PhysicalSize, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder,
};

use crate::dictation::{DictationController, DictationPhase, DICTATION_EVENT_NAME};

const LABEL: &str = "island";
const STATE_EVENT: &str = "callega://island-state";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum IslandMode {
    Collapsed,
    Dictating,
    Expanded,
}

impl std::str::FromStr for IslandMode {
    type Err = String;

    fn from_str(name: &str) -> Result<Self, Self::Err> {
        use serde::de::value::{Error, StrDeserializer};
        Self::deserialize(StrDeserializer::<Error>::new(name)).map_err(|err| err.to_string())
    }
}

impl IslandMode {
    fn dimensions(self) -> (u32, u32) {
        match self {
            Self::Collapsed => (224, 44),
            Self::Dictating => (268, 48),
            Self::Expanded => (396, 156),
        }
    }

    fn placement(
        self,
        origin: PhysicalPosition<i32>,
        work_width: u32,
        scale: f64,
    ) -> (PhysicalPosition<i32>, PhysicalSize<u32>) {
        let (width, height) = self.dimensions();
        let size = LogicalSize::new(width, height).to_physical::<u32>(scale);
        let x = origin.x + (work_width as i32 - size.width as i32) / 2;
        let y = origin.y + (12.0 * scale).round() as i32;
        (PhysicalPosition::new(x, y), size)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct IslandState {
    pub visible: bool,
    pub mode: IslandMode,
    pub exclude_from_capture: bool,
    pub capture_exclusion_supported: bool,
}

impl Default for IslandState {
    fn default() -> Self {
        Self {
            visible: true,
            mode: IslandMode::Collapsed,
            exclude_from_capture: true,
            capture_exclusion_supported: false,
        }
    }
}

impl IslandState {
    fn show(&mut self, phase: DictationPhase) {
        self.visible = true;
        self.sync_dictation(phase);
    }

    fn sync_dictation(&mut self, phase: DictationPhase) {
        if !self.visible {
            return;
        }
        self.mode = match phase {
            DictationPhase::Starting
            | DictationPhase::Recording
            | DictationPhase::Transcribing
            | DictationPhase::Copying => IslandMode::Dictating,
            _ if self.mode == IslandMode::Dictating => IslandMode::Collapsed,
            _ => self.mode,
        };
    }
}

#[derive(Default)]
pub struct IslandController {
    state: Mutex<IslandState>,
}

impl IslandController {
    pub fn snapshot(&self) -> IslandState {
        *self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    // Commands, tray callbacks, and queued dictation updates all run on the UI
    // thread. Never hold the state mutex across a window call or an event.
    pub fn init(&self, app: &AppHandle) -> tauri::Result<()> {
        let (width, height) = self.snapshot().mode.dimensions();
        let window =
            WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("index.html?view=island".into()))
                .title("Callega — Island")
                .inner_size(width.into(), height.into())
                .decorations(false)
                .transparent(true)
                .shadow(false)
                .always_on_top(true)
                .skip_taskbar(true)
                .resizable(false)
                .closable(false)
                .focused(false)
                .focusable(false) // Tao sets WS_EX_NOACTIVATE on Windows.
                .visible(false) // Apply capture protection before the first frame.
                .build()?;

        // The auxiliary window must not keep the process alive after main closes.
        if let Some(main) = app.get_webview_window("main") {
            main.on_window_event(move |event| {
                if matches!(event, tauri::WindowEvent::Destroyed) {
                    let _ = window.destroy();
                }
            });
        }

        if let Err(err) = self.set_visible(app, true) {
            // Don't expose the overlay if Windows refused capture protection.
            self.publish(
                app,
                IslandState {
                    visible: false,
                    ..self.snapshot()
                },
            )?;
            eprintln!("island startup: {err}");
        }

        let handle = app.clone();
        app.listen(DICTATION_EVENT_NAME, move |_| {
            let app = handle.clone();
            // Capture threads also emit level ticks. Read the latest phase when
            // this runs, rather than replaying a stale tick after cancellation.
            let _ = handle.run_on_main_thread(move || {
                let island = app.state::<IslandController>();
                let mut next = island.snapshot();
                if next.visible {
                    next.sync_dictation(app.state::<DictationController>().snapshot().state);
                    if let Err(err) = island.set_mode(&app, next.mode) {
                        eprintln!("island dictation: {err}");
                    }
                }
            });
        });
        Ok(())
    }

    fn publish(&self, app: &AppHandle, next: IslandState) -> tauri::Result<IslandState> {
        {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if *state == next {
                return Ok(next);
            }
            *state = next;
        }
        app.emit(STATE_EVENT, next)?;
        Ok(next)
    }

    pub fn set_visible(&self, app: &AppHandle, visible: bool) -> Result<IslandState, String> {
        let window = window(app)?;
        let mut next = self.snapshot();
        if visible {
            next.show(app.state::<DictationController>().snapshot().state);
            layout(&window, next.mode)?;
            next.capture_exclusion_supported =
                platform::capture(&window, next.exclude_from_capture)?;
        } else {
            next.visible = false;
        }
        platform::visible(&window, visible).map_err(|err| err.to_string())?;
        self.publish(app, next).map_err(|err| err.to_string())
    }

    pub fn set_mode(&self, app: &AppHandle, mode: IslandMode) -> Result<IslandState, String> {
        let mut next = self.snapshot();
        if next.mode == mode {
            return Ok(next);
        }
        layout(&window(app)?, mode)?;
        next.mode = mode;
        self.publish(app, next).map_err(|err| err.to_string())
    }

    pub fn set_exclude_capture(
        &self,
        app: &AppHandle,
        exclude: bool,
    ) -> Result<IslandState, String> {
        let mut next = self.snapshot();
        next.capture_exclusion_supported = platform::capture(&window(app)?, exclude)?;
        next.exclude_from_capture = exclude;
        self.publish(app, next).map_err(|err| err.to_string())
    }
}

fn window(app: &AppHandle) -> Result<WebviewWindow, String> {
    app.get_webview_window(LABEL)
        .ok_or_else(|| "Island window not found".into())
}

fn layout(window: &WebviewWindow, mode: IslandMode) -> Result<(), String> {
    let monitor = window
        .primary_monitor()
        .map_err(|err| err.to_string())?
        .ok_or("Primary monitor not found")?;
    let area = monitor.work_area();
    let (position, size) = mode.placement(area.position, area.size.width, monitor.scale_factor());
    window
        .set_position(position)
        .and_then(|_| window.set_size(size))
        .map_err(|err| err.to_string())
}

#[cfg(target_os = "windows")]
mod platform {
    use tauri::WebviewWindow;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        SetWindowDisplayAffinity, ShowWindow, SW_HIDE, SW_SHOWNOACTIVATE, WDA_EXCLUDEFROMCAPTURE,
        WDA_NONE,
    };

    pub fn capture(window: &WebviewWindow, exclude: bool) -> Result<bool, String> {
        let hwnd = window.hwnd().map_err(|err| err.to_string())?;
        let affinity = if exclude {
            WDA_EXCLUDEFROMCAPTURE
        } else {
            WDA_NONE
        };
        // SAFETY: the handle belongs to our live top-level window on the UI thread.
        if unsafe { SetWindowDisplayAffinity(hwnd.0, affinity) } == 0 {
            return Err(format!(
                "SetWindowDisplayAffinity: {}",
                std::io::Error::last_os_error()
            ));
        }
        Ok(true)
    }

    pub fn visible(window: &WebviewWindow, visible: bool) -> tauri::Result<()> {
        let hwnd = window.hwnd()?;
        // SAFETY: this is our live HWND. ShowWindow returns the previous visibility,
        // not a success flag. Avoid SW_SHOW, which activates the window on re-show.
        unsafe { ShowWindow(hwnd.0, if visible { SW_SHOWNOACTIVATE } else { SW_HIDE }) };
        Ok(())
    }
}

#[cfg(not(target_os = "windows"))]
mod platform {
    use tauri::WebviewWindow;

    pub fn capture(_window: &WebviewWindow, _exclude: bool) -> Result<bool, String> {
        Ok(false)
    }

    pub fn visible(window: &WebviewWindow, visible: bool) -> tauri::Result<()> {
        if visible {
            window.show()
        } else {
            window.hide()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn showing_reconciles_missed_sessions_but_preserves_manual_expansion() {
        let mut state = IslandState {
            visible: false,
            mode: IslandMode::Expanded,
            ..IslandState::default()
        };
        state.show(DictationPhase::Idle);
        assert!(state.visible);
        assert_eq!(state.mode, IslandMode::Expanded);
        state.visible = false;
        state.show(DictationPhase::Recording);
        assert_eq!(state.mode, IslandMode::Dictating);
        state.visible = false;
        state.show(DictationPhase::Idle);
        assert_eq!(state.mode, IslandMode::Collapsed);
    }

    #[test]
    fn hidden_island_ignores_dictation_and_keeps_preferences() {
        let mut state = IslandState {
            visible: false,
            mode: IslandMode::Expanded,
            exclude_from_capture: false,
            ..IslandState::default()
        };
        let initial = state;
        state.sync_dictation(DictationPhase::Recording);
        state.sync_dictation(DictationPhase::Idle);
        assert_eq!(state, initial);
    }

    #[test]
    fn visible_island_follows_dictation_until_it_ends() {
        let mut state = IslandController::default().snapshot();
        assert!(state.visible && state.exclude_from_capture);
        assert_eq!(state.mode, IslandMode::Collapsed);
        for end in [
            DictationPhase::Idle,
            DictationPhase::Error,
            DictationPhase::Cancelled,
            DictationPhase::Copied,
            DictationPhase::Disabled,
        ] {
            for phase in [
                DictationPhase::Starting,
                DictationPhase::Recording,
                DictationPhase::Transcribing,
                DictationPhase::Copying,
            ] {
                state.sync_dictation(phase);
                assert_eq!(state.mode, IslandMode::Dictating);
            }
            state.sync_dictation(end);
            assert_eq!(state.mode, IslandMode::Collapsed);
        }
    }

    #[test]
    fn dimensions_and_position_follow_primary_work_area_and_dpi() {
        for (mode, width, height) in [
            (IslandMode::Collapsed, 224, 44),
            (IslandMode::Dictating, 268, 48),
            (IslandMode::Expanded, 396, 156),
        ] {
            assert_eq!(mode.dimensions(), (width, height));
            let (pos, size) = mode.placement(tauri::PhysicalPosition::new(-1600, 60), 1500, 1.5);
            assert_eq!(size.width, width * 3 / 2);
            assert_eq!(size.height, height * 3 / 2);
            assert_eq!(pos.x + size.width as i32 / 2, -850);
            assert_eq!(pos.y, 78);
        }
    }

    #[test]
    fn modes_round_trip_as_lowercase_and_reject_unknown_names() {
        for (name, mode) in [
            ("collapsed", IslandMode::Collapsed),
            ("dictating", IslandMode::Dictating),
            ("expanded", IslandMode::Expanded),
        ] {
            assert_eq!(name.parse::<IslandMode>().unwrap(), mode);
            assert_eq!(serde_json::to_value(mode).unwrap(), name);
        }
        assert!("unknown".parse::<IslandMode>().is_err());
    }
}
