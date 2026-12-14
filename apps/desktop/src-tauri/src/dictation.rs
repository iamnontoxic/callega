//! Нативный контроллер быстрой диктовки (Tauri v2 + global-shortcut + cpal + arboard).
//!
//! Инварианты приватности и надёжности:
//! * Один активный сеанс; конечный автомат `disabled -> idle -> starting -> recording -> transcribing -> copying -> copied -> idle`.
//! * Системный микрофон открывается только по действию пользователя и закрывается ДО отправки в STT.
//! * Аудио (моно PCM16 LE 16 кГц -> WAV в памяти) и распознанный текст не пишутся в файлы, логи или события.
//! * События `dictation://state` никогда не содержат текст или аудио.
//! * Локальный STT: только `127.0.0.1` (`callega-daemon` `/api/v1/dictation/transcribe` или прямой `:8765`),
//!   `no_proxy()`, без редиректов, **строго без поля `language`** для GigaAM-v4, таймаут 15 с.
//! * На Windows отслеживается `GetClipboardSequenceNumber()`, чтобы не перезаписать буфер, если пользователь скопировал другое.

use std::path::PathBuf;
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};
use uuid::Uuid;

use crate::daemon_sidecar::{resolve_daemon_base_url, resolve_data_dir};

pub const DICTATION_EVENT_NAME: &str = "dictation://state";
pub const DEFAULT_ACCELERATOR: &str = "Ctrl+Alt+D";
const TARGET_SAMPLE_RATE: u32 = 16_000;
const MAX_RECORDING_SECS: u64 = 60;
const WARN_BEFORE_END_SECS: u64 = 10;
const MIN_AUDIO_MS: u64 = 250;
const PENDING_COPY_TTL_SECS: u64 = 60;
const STT_TIMEOUT_SECS: u64 = 15;
const LOCAL_GIGAAM_URL: &str = "http://127.0.0.1:8765/v1/audio/transcriptions";
const LOCAL_GIGAAM_MODELS_URL: &str = "http://127.0.0.1:8765/v1/models";
const LOCAL_POSTPROCESS_URL: &str = "http://127.0.0.1:8767/postprocess";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DictationMode {
    #[default]
    Hold,
    Toggle,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DictationPhase {
    #[default]
    Disabled,
    Idle,
    Starting,
    Recording,
    Transcribing,
    Copying,
    Copied,
    Cancelled,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DictationSettings {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_accelerator")]
    pub accelerator: String,
    #[serde(default)]
    pub mode: DictationMode,
    #[serde(default)]
    pub auto_paste: bool,
}

fn default_accelerator() -> String {
    DEFAULT_ACCELERATOR.to_string()
}

impl Default for DictationSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            accelerator: default_accelerator(),
            mode: DictationMode::Hold,
            auto_paste: false,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DictationConfigureRequest {
    pub enabled: bool,
    pub accelerator: String,
    pub mode: DictationMode,
    #[serde(default)]
    pub auto_paste: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DictationSnapshot {
    pub enabled: bool,
    pub accelerator: String,
    pub mode: DictationMode,
    pub auto_paste: bool,
    pub registered: bool,
    pub state: DictationPhase,
    pub session_id: Option<String>,
    pub seq: u64,
    pub elapsed_ms: u64,
    pub level: Option<f32>,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
    pub can_retry_copy: bool,
    pub warning_seconds_left: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DictationStateEvent {
    pub session_id: Option<String>,
    pub seq: u64,
    pub state: DictationPhase,
    pub elapsed_ms: u64,
    pub level: Option<f32>,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
    pub can_retry_copy: bool,
    pub warning_seconds_left: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DictationStartResponse {
    pub session_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DictationPrereqsReport {
    pub microphone_available: bool,
    pub microphone_name: Option<String>,
    pub stt_ready: bool,
    pub stt_detail: Option<String>,
}

struct PendingCopy {
    session_id: String,
    text: String,
    expires_at: Instant,
}

struct RecordingControl {
    stop_flag: Arc<AtomicBool>,
    cancel_flag: Arc<AtomicBool>,
}

struct ControllerInner {
    settings: DictationSettings,
    registered_accelerator: Option<String>,
    state: DictationPhase,
    session_id: Option<String>,
    seq: u64,
    elapsed_ms: u64,
    level: Option<f32>,
    error_code: Option<String>,
    error_message: Option<String>,
    warning_seconds_left: Option<u64>,
    hotkey_held: bool,
    start_clipboard_seq: Option<u32>,
    recording_control: Option<RecordingControl>,
    pending_copy: Option<PendingCopy>,
}

impl ControllerInner {
    fn new(settings: DictationSettings) -> Self {
        let initial_state = if settings.enabled {
            DictationPhase::Idle
        } else {
            DictationPhase::Disabled
        };
        Self {
            settings,
            registered_accelerator: None,
            state: initial_state,
            session_id: None,
            seq: 0,
            elapsed_ms: 0,
            level: None,
            error_code: None,
            error_message: None,
            warning_seconds_left: None,
            hotkey_held: false,
            start_clipboard_seq: None,
            recording_control: None,
            pending_copy: None,
        }
    }

    fn prune_expired_pending(&mut self) {
        if let Some(pending) = &self.pending_copy {
            if Instant::now() >= pending.expires_at {
                self.pending_copy = None;
            }
        }
    }

    fn can_retry_copy(&mut self) -> bool {
        self.prune_expired_pending();
        self.pending_copy.is_some()
    }

    fn snapshot(&mut self) -> DictationSnapshot {
        let can_retry = self.can_retry_copy();
        DictationSnapshot {
            enabled: self.settings.enabled,
            accelerator: self.settings.accelerator.clone(),
            mode: self.settings.mode,
            auto_paste: self.settings.auto_paste,
            registered: self.registered_accelerator.is_some(),
            state: self.state,
            session_id: self.session_id.clone(),
            seq: self.seq,
            elapsed_ms: self.elapsed_ms,
            level: self.level,
            error_code: self.error_code.clone(),
            error_message: self.error_message.clone(),
            can_retry_copy: can_retry,
            warning_seconds_left: self.warning_seconds_left,
        }
    }

    fn next_event(&mut self) -> DictationStateEvent {
        self.seq = self.seq.saturating_add(1);
        let can_retry = self.can_retry_copy();
        DictationStateEvent {
            session_id: self.session_id.clone(),
            seq: self.seq,
            state: self.state,
            elapsed_ms: self.elapsed_ms,
            level: self.level,
            error_code: self.error_code.clone(),
            error_message: self.error_message.clone(),
            can_retry_copy: can_retry,
            warning_seconds_left: self.warning_seconds_left,
        }
    }
}

/// Общий нативный помощник записи текста в системный буфер обмена (`arboard`).
pub fn write_clipboard_text(text: &str) -> Result<(), String> {
    let mut clipboard =
        arboard::Clipboard::new().map_err(|e| format!("clipboard unavailable: {e}"))?;
    clipboard
        .set_text(text.to_string())
        .map_err(|e| format!("clipboard write failed: {e}"))?;
    Ok(())
}

/// На Windows возвращает системный номер изменения буфера обмена (не читает содержимое!).
#[cfg(target_os = "windows")]
fn clipboard_sequence_number() -> Option<u32> {
    // SAFETY: Win32 `GetClipboardSequenceNumber` не принимает указателей и не читает буфер.
    Some(unsafe { windows_sys::Win32::System::DataExchange::GetClipboardSequenceNumber() })
}

#[cfg(not(target_os = "windows"))]
fn clipboard_sequence_number() -> Option<u32> {
    None
}

/// Синтезирует системную вставку (Ctrl+V на Windows/Linux, Cmd+V на macOS),
/// вызывается только если пользователь явно включил `auto_paste`.
#[cfg(target_os = "windows")]
fn synthesize_paste() -> Result<(), String> {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_KEYUP, VK_CONTROL, VK_V,
    };

    let key_input = |vk: u16, flags: u32| INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk,
                wScan: 0,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };

    let inputs = [
        key_input(VK_CONTROL, 0),
        key_input(VK_V, 0),
        key_input(VK_V, KEYEVENTF_KEYUP),
        key_input(VK_CONTROL, KEYEVENTF_KEYUP),
    ];

    // SAFETY: `inputs` — валидный массив из 4 структур Win32 `INPUT`.
    let sent = unsafe {
        SendInput(
            inputs.len() as u32,
            inputs.as_ptr(),
            std::mem::size_of::<INPUT>() as i32,
        )
    };
    if sent == inputs.len() as u32 {
        Ok(())
    } else {
        Err("SendInput did not deliver Ctrl+V".to_string())
    }
}

#[cfg(target_os = "macos")]
fn synthesize_paste() -> Result<(), String> {
    let status = std::process::Command::new("osascript")
        .args([
            "-e",
            "tell application \"System Events\" to keystroke \"v\" using command down",
        ])
        .status()
        .map_err(|e| format!("osascript failed: {e}"))?;
    if status.success() {
        Ok(())
    } else {
        Err("osascript returned non-zero status".to_string())
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
fn synthesize_paste() -> Result<(), String> {
    if let Ok(status) = std::process::Command::new("wtype")
        .args(["-M", "ctrl", "v", "-m", "ctrl"])
        .status()
    {
        if status.success() {
            return Ok(());
        }
    }
    let status = std::process::Command::new("xdotool")
        .args(["key", "--clearmodifiers", "ctrl+v"])
        .status()
        .map_err(|e| format!("xdotool failed: {e}"))?;
    if status.success() {
        Ok(())
    } else {
        Err("xdotool returned non-zero status".to_string())
    }
}

/// Валидирует и нормализует сочетание клавиш: обязателен модификатор + основная клавиша.
pub fn validate_and_normalize_accelerator(raw: &str) -> Result<(String, Shortcut), String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Укажите сочетание клавиш, например Ctrl+Alt+D.".to_string());
    }
    let parts: Vec<&str> = trimmed
        .split('+')
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect();
    if parts.len() < 2 {
        return Err(
            "Нужен хотя бы один модификатор (Ctrl, Alt, Shift или Win) и клавиша.".to_string(),
        );
    }

    let mut has_ctrl = false;
    let mut has_alt = false;
    let mut has_shift = false;
    let mut has_super = false;
    let mut main_keys: Vec<String> = Vec::new();

    for part in parts {
        match part.to_ascii_lowercase().as_str() {
            "ctrl" | "control" | "commandorcontrol" | "cmdorctrl" => has_ctrl = true,
            "alt" | "option" => has_alt = true,
            "shift" => has_shift = true,
            "super" | "meta" | "win" | "cmd" | "command" => has_super = true,
            other => {
                let normalized = normalize_key_token(other)?;
                main_keys.push(normalized);
            }
        }
    }

    if !(has_ctrl || has_alt || has_shift || has_super) {
        return Err("Одиночная клавиша запрещена — добавьте Ctrl, Alt или Shift.".to_string());
    }
    if main_keys.len() != 1 {
        return Err("Укажите ровно одну основную клавишу вместе с модификаторами.".to_string());
    }

    let mut display_tokens = Vec::new();
    if has_ctrl {
        display_tokens.push("Ctrl".to_string());
    }
    if has_alt {
        display_tokens.push("Alt".to_string());
    }
    if has_shift {
        display_tokens.push("Shift".to_string());
    }
    if has_super {
        display_tokens.push("Super".to_string());
    }
    display_tokens.push(main_keys[0].clone());
    let canonical = display_tokens.join("+");

    let shortcut = Shortcut::from_str(&canonical)
        .map_err(|_| format!("Некорректное сочетание клавиш: {canonical}"))?;
    Ok((canonical, shortcut))
}

fn normalize_key_token(token: &str) -> Result<String, String> {
    if token.len() == 1 {
        let ch = token.chars().next().unwrap();
        if ch.is_ascii_alphabetic() {
            return Ok(ch.to_ascii_uppercase().to_string());
        }
        if ch.is_ascii_digit() {
            return Ok(ch.to_string());
        }
    }
    if let Some(rest) = token.strip_prefix('f') {
        if let Ok(num) = rest.parse::<u8>() {
            if (1..=12).contains(&num) {
                return Ok(format!("F{num}"));
            }
        }
    }
    match token {
        "space" | "spacebar" => Ok("Space".to_string()),
        "tab" => Ok("Tab".to_string()),
        "enter" | "return" => Ok("Enter".to_string()),
        "backspace" => Ok("Backspace".to_string()),
        "insert" => Ok("Insert".to_string()),
        "delete" | "del" => Ok("Delete".to_string()),
        "home" => Ok("Home".to_string()),
        "end" => Ok("End".to_string()),
        "pageup" => Ok("PageUp".to_string()),
        "pagedown" => Ok("PageDown".to_string()),
        "up" | "arrowup" => Ok("Up".to_string()),
        "down" | "arrowdown" => Ok("Down".to_string()),
        "left" | "arrowleft" => Ok("Left".to_string()),
        "right" | "arrowright" => Ok("Right".to_string()),
        "minus" | "-" => Ok("Minus".to_string()),
        "equal" | "=" => Ok("Equal".to_string()),
        "backquote" | "`" => Ok("Backquote".to_string()),
        "comma" | "," => Ok("Comma".to_string()),
        "period" | "." => Ok("Period".to_string()),
        "slash" | "/" => Ok("Slash".to_string()),
        "backslash" | "\\" => Ok("Backslash".to_string()),
        "semicolon" | ";" => Ok("Semicolon".to_string()),
        "quote" | "'" => Ok("Quote".to_string()),
        "bracketleft" | "[" => Ok("BracketLeft".to_string()),
        "bracketright" | "]" => Ok("BracketRight".to_string()),
        _ => Err(format!("Клавиша «{token}» не поддерживается для глобального сочетания.")),
    }
}

/// Кодирует моно PCM16 LE 16 кГц в WAV в памяти.
pub fn encode_pcm16_mono_wav(samples: &[i16], sample_rate: u32) -> Vec<u8> {
    let data_bytes = (samples.len() * 2) as u32;
    let riff_size = 36u32.saturating_add(data_bytes);
    let byte_rate = sample_rate.saturating_mul(2);
    let mut wav = Vec::with_capacity(44 + data_bytes as usize);
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&riff_size.to_le_bytes());
    wav.extend_from_slice(b"WAVE");
    wav.extend_from_slice(b"fmt ");
    wav.extend_from_slice(&16u32.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes()); // PCM
    wav.extend_from_slice(&1u16.to_le_bytes()); // Mono
    wav.extend_from_slice(&sample_rate.to_le_bytes());
    wav.extend_from_slice(&byte_rate.to_le_bytes());
    wav.extend_from_slice(&2u16.to_le_bytes()); // BlockAlign
    wav.extend_from_slice(&16u16.to_le_bytes()); // BitsPerSample
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&data_bytes.to_le_bytes());
    for &s in samples {
        wav.extend_from_slice(&s.to_le_bytes());
    }
    wav
}

/// Линейный ресемплер моно f32 -> PCM16 LE целевой частоты дискретизации.
pub fn resample_mono_to_pcm16(input: &[f32], src_rate: u32, dst_rate: u32) -> Vec<i16> {
    if input.is_empty() || src_rate == 0 || dst_rate == 0 {
        return Vec::new();
    }
    if src_rate == dst_rate {
        return input
            .iter()
            .map(|&v| (v.clamp(-1.0, 1.0) * 32767.0) as i16)
            .collect();
    }
    let ratio = src_rate as f64 / dst_rate as f64;
    let out_len = ((input.len() as f64) / ratio).round().max(1.0) as usize;
    let mut out = Vec::with_capacity(out_len);
    for i in 0..out_len {
        let pos = i as f64 * ratio;
        let idx = pos.floor() as usize;
        let frac = (pos - idx as f64) as f32;
        let s0 = input.get(idx).copied().unwrap_or(0.0);
        let s1 = input.get(idx + 1).copied().unwrap_or(s0);
        let val = s0 + (s1 - s0) * frac;
        out.push((val.clamp(-1.0, 1.0) * 32767.0) as i16);
    }
    out
}

/// Проверяет, содержит ли запись достаточно длинный и не тихий речевой сигнал.
pub fn is_silence_or_too_short(samples_16k: &[i16]) -> bool {
    let min_samples = ((TARGET_SAMPLE_RATE as u64) * MIN_AUDIO_MS / 1000) as usize;
    if samples_16k.len() < min_samples {
        return true;
    }
    let mut peak: i32 = 0;
    let mut sum_sq: f64 = 0.0;
    for &s in samples_16k {
        let abs = (s as i32).abs();
        if abs > peak {
            peak = abs;
        }
        let f = s as f64;
        sum_sq += f * f;
    }
    let rms = (sum_sq / (samples_16k.len() as f64)).sqrt();
    peak < 320 && rms < 110.0
}

/// Строит multipart/form-data для локального GigaAM-v4 СТРОГО без поля `language`.
pub fn build_local_gigaam_multipart(wav_bytes: &[u8], boundary: &str) -> Vec<u8> {
    let mut body = Vec::with_capacity(wav_bytes.len() + 512);
    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"model\"\r\n\r\ngigaam-v4\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"response_format\"\r\n\r\njson\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"dictation.wav\"\r\nContent-Type: audio/wav\r\n\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(wav_bytes);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    body
}

fn clean_text(raw: &str) -> String {
    let collapsed: String = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let trimmed = collapsed.trim();
    if trimmed.is_empty() || !trimmed.chars().any(|c| c.is_alphanumeric()) {
        String::new()
    } else {
        trimmed.to_string()
    }
}

fn settings_path() -> PathBuf {
    resolve_data_dir().join("dictation_settings.json")
}

fn load_settings_from_disk() -> DictationSettings {
    let path = settings_path();
    let Ok(raw) = std::fs::read_to_string(path) else {
        return DictationSettings::default();
    };
    serde_json::from_str::<DictationSettings>(&raw).unwrap_or_default()
}

fn save_settings_to_disk(settings: &DictationSettings) {
    let path = settings_path();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_string_pretty(settings) {
        let _ = std::fs::write(path, json);
    }
}

/// Единый потокобезопасный контроллер диктовки, хранимый в `tauri::State`.
#[derive(Clone)]
pub struct DictationController {
    inner: Arc<Mutex<ControllerInner>>,
}

impl DictationController {
    pub fn new() -> Self {
        let settings = load_settings_from_disk();
        Self {
            inner: Arc::new(Mutex::new(ControllerInner::new(settings))),
        }
    }

    /// Восстанавливает регистрацию глобального хоткея при старте (если диктовка включена).
    pub fn init_on_startup(&self, app: &AppHandle) {
        let settings = {
            let guard = self.inner.lock().unwrap();
            guard.settings.clone()
        };
        if !settings.enabled {
            return;
        }
        if let Ok((canonical, shortcut)) = validate_and_normalize_accelerator(&settings.accelerator) {
            match app.global_shortcut().register(shortcut) {
                Ok(()) => {
                    let mut guard = self.inner.lock().unwrap();
                    guard.settings.accelerator = canonical.clone();
                    guard.registered_accelerator = Some(canonical);
                    guard.state = DictationPhase::Idle;
                    guard.error_code = None;
                    guard.error_message = None;
                }
                Err(_) => {
                    let mut guard = self.inner.lock().unwrap();
                    guard.registered_accelerator = None;
                    guard.state = DictationPhase::Error;
                    guard.error_code = Some("hotkey_conflict".to_string());
                    guard.error_message =
                        Some("Сочетание занято другим приложением — выберите другое.".to_string());
                }
            }
        }
    }

    /// Снимает регистрацию хоткея, отменяет запись и стирает буферы при выходе.
    pub fn shutdown(&self, app: &AppHandle) {
        let prev_reg = {
            let mut guard = self.inner.lock().unwrap();
            if let Some(ctrl) = guard.recording_control.take() {
                ctrl.cancel_flag.store(true, Ordering::SeqCst);
                ctrl.stop_flag.store(true, Ordering::SeqCst);
            }
            guard.pending_copy = None;
            guard.session_id = None;
            guard.state = DictationPhase::Disabled;
            guard.registered_accelerator.take()
        };
        if let Some(acc) = prev_reg {
            if let Ok((_, shortcut)) = validate_and_normalize_accelerator(&acc) {
                let _ = app.global_shortcut().unregister(shortcut);
            }
        }
    }

    pub fn snapshot(&self) -> DictationSnapshot {
        let mut guard = self.inner.lock().unwrap();
        guard.snapshot()
    }

    fn emit_event(app: &AppHandle, evt: DictationStateEvent) {
        let _ = app.emit(DICTATION_EVENT_NAME, evt);
    }

    /// Обновляет настройки и безопасно перерегистрирует глобальный хоткей (с откатом при конфликте).
    pub fn configure(
        &self,
        app: &AppHandle,
        req: DictationConfigureRequest,
    ) -> Result<DictationSnapshot, String> {
        let (canonical, new_shortcut) = validate_and_normalize_accelerator(&req.accelerator)?;

        let (prev_settings, prev_registered) = {
            let guard = self.inner.lock().unwrap();
            (guard.settings.clone(), guard.registered_accelerator.clone())
        };

        if !req.enabled {
            // Отключение: отменяем активный сеанс, снимаем хоткей, чистим RAM.
            let evt = {
                let mut guard = self.inner.lock().unwrap();
                if let Some(ctrl) = guard.recording_control.take() {
                    ctrl.cancel_flag.store(true, Ordering::SeqCst);
                    ctrl.stop_flag.store(true, Ordering::SeqCst);
                }
                guard.pending_copy = None;
                guard.session_id = None;
                guard.hotkey_held = false;
                guard.elapsed_ms = 0;
                guard.level = None;
                guard.warning_seconds_left = None;
                guard.error_code = None;
                guard.error_message = None;
                guard.state = DictationPhase::Disabled;
                guard.settings = DictationSettings {
                    enabled: false,
                    accelerator: canonical,
                    mode: req.mode,
                    auto_paste: req.auto_paste,
                };
                guard.registered_accelerator = None;
                save_settings_to_disk(&guard.settings);
                guard.next_event()
            };
            if let Some(old_acc) = prev_registered {
                if let Ok((_, old_shortcut)) = validate_and_normalize_accelerator(&old_acc) {
                    let _ = app.global_shortcut().unregister(old_shortcut);
                }
            }
            Self::emit_event(app, evt);
            return Ok(self.snapshot());
        }

        // Включение или смена сочетания: сначала регистрируем новое, при сбое откатываем старое.
        let need_register = prev_registered.as_deref() != Some(canonical.as_str());
        if need_register {
            if let Err(_) = app.global_shortcut().register(new_shortcut) {
                // Откатываем прежнее состояние без поломки рабочего сочетания.
                let mut guard = self.inner.lock().unwrap();
                guard.settings = prev_settings;
                return Err(
                    "Сочетание занято другим приложением — выберите другое сочетание клавиш."
                        .to_string(),
                );
            }
            if let Some(old_acc) = prev_registered {
                if old_acc != canonical {
                    if let Ok((_, old_shortcut)) = validate_and_normalize_accelerator(&old_acc) {
                        let _ = app.global_shortcut().unregister(old_shortcut);
                    }
                }
            }
        }

        let evt = {
            let mut guard = self.inner.lock().unwrap();
            guard.settings = DictationSettings {
                enabled: true,
                accelerator: canonical.clone(),
                mode: req.mode,
                auto_paste: req.auto_paste,
            };
            guard.registered_accelerator = Some(canonical);
            if matches!(guard.state, DictationPhase::Disabled | DictationPhase::Error) {
                guard.state = DictationPhase::Idle;
                guard.error_code = None;
                guard.error_message = None;
            }
            save_settings_to_disk(&guard.settings);
            guard.next_event()
        };
        Self::emit_event(app, evt);
        Ok(self.snapshot())
    }

    /// Обработка глобального хоткея из `tauri-plugin-global-shortcut`.
    pub fn handle_global_shortcut(&self, app: &AppHandle, state: ShortcutState) {
        let action = {
            let mut guard = self.inner.lock().unwrap();
            if !guard.settings.enabled {
                return;
            }
            match guard.settings.mode {
                DictationMode::Hold => match state {
                    ShortcutState::Pressed => {
                        if guard.hotkey_held {
                            return; // Игнорируем автоповтор удерживаемой клавиши
                        }
                        guard.hotkey_held = true;
                        match guard.state {
                            DictationPhase::Idle
                            | DictationPhase::Copied
                            | DictationPhase::Cancelled
                            | DictationPhase::Error => Some(ShortcutAction::Start),
                            _ => None,
                        }
                    }
                    ShortcutState::Released => {
                        guard.hotkey_held = false;
                        match guard.state {
                            DictationPhase::Starting => {
                                guard.session_id.clone().map(ShortcutAction::Cancel)
                            }
                            DictationPhase::Recording => {
                                guard.session_id.clone().map(ShortcutAction::Stop)
                            }
                            _ => None,
                        }
                    }
                },
                DictationMode::Toggle => match state {
                    ShortcutState::Pressed => {
                        if guard.hotkey_held {
                            return; // В toggle учитываем только новое нажатие после отпускания
                        }
                        guard.hotkey_held = true;
                        match guard.state {
                            DictationPhase::Idle
                            | DictationPhase::Copied
                            | DictationPhase::Cancelled
                            | DictationPhase::Error => Some(ShortcutAction::Start),
                            DictationPhase::Starting => {
                                guard.session_id.clone().map(ShortcutAction::Cancel)
                            }
                            DictationPhase::Recording => {
                                guard.session_id.clone().map(ShortcutAction::Stop)
                            }
                            _ => None,
                        }
                    }
                    ShortcutState::Released => {
                        guard.hotkey_held = false;
                        None
                    }
                },
            }
        };

        match action {
            Some(ShortcutAction::Start) => {
                let _ = self.start_session(app);
            }
            Some(ShortcutAction::Stop(sid)) => {
                let _ = self.stop_session(app, Some(&sid));
            }
            Some(ShortcutAction::Cancel(sid)) => {
                let _ = self.cancel_session(app, Some(&sid));
            }
            None => {}
        }
    }

    /// Переключение из системного трея (начать или завершить текущую диктовку).
    pub fn toggle_from_tray(&self, app: &AppHandle) {
        let action = {
            let guard = self.inner.lock().unwrap();
            match guard.state {
                DictationPhase::Recording => guard.session_id.clone().map(ShortcutAction::Stop),
                DictationPhase::Starting => guard.session_id.clone().map(ShortcutAction::Cancel),
                DictationPhase::Transcribing | DictationPhase::Copying => None,
                _ => Some(ShortcutAction::Start),
            }
        };
        match action {
            Some(ShortcutAction::Start) => {
                let _ = self.start_session(app);
            }
            Some(ShortcutAction::Stop(sid)) => {
                let _ = self.stop_session(app, Some(&sid));
            }
            Some(ShortcutAction::Cancel(sid)) => {
                let _ = self.cancel_session(app, Some(&sid));
            }
            None => {}
        }
    }

    /// Запуск нового сеанса записи диктовки.
    pub fn start_session(&self, app: &AppHandle) -> Result<DictationStartResponse, String> {
        let session_id = format!("dict_{}", Uuid::new_v4().simple());
        let stop_flag = Arc::new(AtomicBool::new(false));
        let cancel_flag = Arc::new(AtomicBool::new(false));

        let evt = {
            let mut guard = self.inner.lock().unwrap();
            if matches!(
                guard.state,
                DictationPhase::Starting
                    | DictationPhase::Recording
                    | DictationPhase::Transcribing
                    | DictationPhase::Copying
            ) {
                return Err("Диктовка уже выполняется.".to_string());
            }
            guard.pending_copy = None;
            guard.session_id = Some(session_id.clone());
            guard.state = DictationPhase::Starting;
            guard.elapsed_ms = 0;
            guard.level = Some(0.0);
            guard.error_code = None;
            guard.error_message = None;
            guard.warning_seconds_left = None;
            guard.start_clipboard_seq = clipboard_sequence_number();
            guard.recording_control = Some(RecordingControl {
                stop_flag: stop_flag.clone(),
                cancel_flag: cancel_flag.clone(),
            });
            guard.next_event()
        };
        Self::emit_event(app, evt);

        let controller = self.clone();
        let app_clone = app.clone();
        let sid_clone = session_id.clone();
        std::thread::Builder::new()
            .name("callega-dictation-mic".to_string())
            .spawn(move || {
                controller.run_capture_thread(app_clone, sid_clone, stop_flag, cancel_flag);
            })
            .map_err(|e| format!("Не удалось запустить поток захвата микрофона: {e}"))?;

        Ok(DictationStartResponse { session_id })
    }

    /// Остановка активной записи и переход к распознаванию.
    pub fn stop_session(&self, _app: &AppHandle, session_id: Option<&str>) -> Result<bool, String> {
        let guard = self.inner.lock().unwrap();
        if let Some(expected) = session_id {
            if guard.session_id.as_deref() != Some(expected) {
                return Ok(false);
            }
        }
        if !matches!(
            guard.state,
            DictationPhase::Starting | DictationPhase::Recording
        ) {
            return Ok(false);
        }
        if let Some(ctrl) = &guard.recording_control {
            ctrl.stop_flag.store(true, Ordering::SeqCst);
            return Ok(true);
        }
        Ok(false)
    }

    /// Отмена активной диктовки на любом этапе до записи в буфер.
    pub fn cancel_session(&self, app: &AppHandle, session_id: Option<&str>) -> Result<bool, String> {
        let evt = {
            let mut guard = self.inner.lock().unwrap();
            if let Some(expected) = session_id {
                if guard.session_id.as_deref() != Some(expected) {
                    return Ok(false);
                }
            }
            if let Some(ctrl) = guard.recording_control.take() {
                ctrl.cancel_flag.store(true, Ordering::SeqCst);
                ctrl.stop_flag.store(true, Ordering::SeqCst);
            }
            guard.pending_copy = None;
            guard.session_id = None;
            guard.elapsed_ms = 0;
            guard.level = None;
            guard.warning_seconds_left = None;
            guard.error_code = None;
            guard.error_message = None;
            guard.state = if guard.settings.enabled {
                DictationPhase::Cancelled
            } else {
                DictationPhase::Disabled
            };
            guard.next_event()
        };
        Self::emit_event(app, evt);

        // Возвращаемся в idle после короткой паузы, если не начата новая сессия.
        let controller = self.clone();
        let app_clone = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(800)).await;
            let maybe_evt = {
                let mut guard = controller.inner.lock().unwrap();
                if guard.state == DictationPhase::Cancelled && guard.session_id.is_none() {
                    guard.state = if guard.settings.enabled {
                        DictationPhase::Idle
                    } else {
                        DictationPhase::Disabled
                    };
                    Some(guard.next_event())
                } else {
                    None
                }
            };
            if let Some(e) = maybe_evt {
                Self::emit_event(&app_clone, e);
            }
        });

        Ok(true)
    }

    /// Повторная запись распознанного текста в буфер из RAM (без повторного STT, до 60 с).
    pub fn retry_copy(&self, app: &AppHandle, session_id: Option<&str>) -> Result<bool, String> {
        let text_to_copy = {
            let mut guard = self.inner.lock().unwrap();
            guard.prune_expired_pending();
            let Some(pending) = guard.pending_copy.as_ref() else {
                return Err("Срок хранения текста истёк. Надиктуйте фразу ещё раз.".to_string());
            };
            if let Some(expected) = session_id {
                if pending.session_id != expected {
                    return Err("Сеанс диктовки уже устарел.".to_string());
                }
            }
            pending.text.clone()
        };

        write_clipboard_text(&text_to_copy)?;

        let (copied_evt, active_sid) = {
            let mut guard = self.inner.lock().unwrap();
            guard.pending_copy = None;
            guard.state = DictationPhase::Copied;
            guard.error_code = None;
            guard.error_message = None;
            let sid = guard.session_id.clone();
            (guard.next_event(), sid)
        };
        Self::emit_event(app, copied_evt);
        self.schedule_idle_after_copied(app, active_sid);
        Ok(true)
    }

    /// Удаляет ожидающий текст из RAM и возвращает автомат в idle.
    pub fn discard_pending(&self, app: &AppHandle, session_id: Option<&str>) -> Result<bool, String> {
        let evt = {
            let mut guard = self.inner.lock().unwrap();
            if let Some(expected) = session_id {
                if let Some(p) = &guard.pending_copy {
                    if p.session_id != expected {
                        return Ok(false);
                    }
                }
            }
            guard.pending_copy = None;
            guard.session_id = None;
            guard.error_code = None;
            guard.error_message = None;
            guard.state = if guard.settings.enabled {
                DictationPhase::Idle
            } else {
                DictationPhase::Disabled
            };
            guard.next_event()
        };
        Self::emit_event(app, evt);
        Ok(true)
    }

    /// Проверка готовности микрофона и локального GigaAM-v4 (без внешних запросов).
    pub async fn check_prereqs(&self) -> DictationPrereqsReport {
        let (mic_ok, mic_name) = match cpal::default_host().default_input_device() {
            Some(dev) => (true, dev.name().ok()),
            None => (false, None),
        };

        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_millis(800))
            .timeout(Duration::from_secs(2))
            .build();

        let (stt_ready, stt_detail) = match client {
            Ok(http) => match http.get(LOCAL_GIGAAM_MODELS_URL).send().await {
                Ok(resp) if resp.status().is_success() => (true, None),
                Ok(resp) => (
                    false,
                    Some(format!("Локальное распознавание вернуло HTTP {}", resp.status())),
                ),
                Err(_) => (
                    false,
                    Some("Локальная модель распознавания не запущена на 127.0.0.1:8765".to_string()),
                ),
            },
            Err(e) => (false, Some(e.to_string())),
        };

        DictationPrereqsReport {
            microphone_available: mic_ok,
            microphone_name: mic_name,
            stt_ready,
            stt_detail,
        }
    }

    fn fail_session(&self, app: &AppHandle, session_id: &str, code: &str, message: &str) {
        let maybe_evt = {
            let mut guard = self.inner.lock().unwrap();
            if guard.session_id.as_deref() != Some(session_id) {
                return;
            }
            guard.recording_control = None;
            guard.state = DictationPhase::Error;
            guard.level = None;
            guard.warning_seconds_left = None;
            guard.error_code = Some(code.to_string());
            guard.error_message = Some(message.to_string());
            Some(guard.next_event())
        };
        if let Some(evt) = maybe_evt {
            Self::emit_event(app, evt);
        }
    }

    fn schedule_idle_after_copied(&self, app: &AppHandle, session_id: Option<String>) {
        let controller = self.clone();
        let app_clone = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_secs(2)).await;
            let maybe_evt = {
                let mut guard = controller.inner.lock().unwrap();
                if guard.state == DictationPhase::Copied && guard.session_id == session_id {
                    guard.session_id = None;
                    guard.elapsed_ms = 0;
                    guard.level = None;
                    guard.warning_seconds_left = None;
                    guard.state = if guard.settings.enabled {
                        DictationPhase::Idle
                    } else {
                        DictationPhase::Disabled
                    };
                    Some(guard.next_event())
                } else {
                    None
                }
            };
            if let Some(e) = maybe_evt {
                Self::emit_event(&app_clone, e);
            }
        });
    }

    fn run_capture_thread(
        &self,
        app: AppHandle,
        session_id: String,
        stop_flag: Arc<AtomicBool>,
        cancel_flag: Arc<AtomicBool>,
    ) {
        let host = cpal::default_host();
        let Some(device) = host.default_input_device() else {
            self.fail_session(&app, &session_id, "no_mic", "Подключите микрофон.");
            return;
        };

        let config = match device.default_input_config() {
            Ok(cfg) => cfg,
            Err(err) => {
                let msg = err.to_string().to_ascii_lowercase();
                if msg.contains("denied") || msg.contains("access") || msg.contains("permission") {
                    self.fail_session(
                        &app,
                        &session_id,
                        "mic_denied",
                        "Разрешите доступ к микрофону в настройках Windows.",
                    );
                } else {
                    self.fail_session(
                        &app,
                        &session_id,
                        "no_mic",
                        "Микрофон недоступен или занят другим приложением.",
                    );
                }
                return;
            }
        };

        let src_rate = config.sample_rate().0;
        let channels = config.channels().max(1) as usize;
        let mono_buffer: Arc<Mutex<Vec<f32>>> = Arc::new(Mutex::new(Vec::with_capacity(src_rate as usize * 10)));
        let first_frame = Arc::new(AtomicBool::new(false));
        let latest_level = Arc::new(Mutex::new(0.0f32));
        let stream_broken = Arc::new(AtomicBool::new(false));

        let err_flag = stream_broken.clone();
        let err_fn = move |_err| {
            err_flag.store(true, Ordering::SeqCst);
        };

        let stream_res = match config.sample_format() {
            cpal::SampleFormat::F32 => {
                let buf = mono_buffer.clone();
                let ff = first_frame.clone();
                let lvl = latest_level.clone();
                device.build_input_stream(
                    &config.into(),
                    move |data: &[f32], _| {
                        push_interleaved_f32(data, channels, &buf, &ff, &lvl);
                    },
                    err_fn,
                    None,
                )
            }
            cpal::SampleFormat::I16 => {
                let buf = mono_buffer.clone();
                let ff = first_frame.clone();
                let lvl = latest_level.clone();
                device.build_input_stream(
                    &config.into(),
                    move |data: &[i16], _| {
                        let converted: Vec<f32> =
                            data.iter().map(|&s| s as f32 / 32768.0).collect();
                        push_interleaved_f32(&converted, channels, &buf, &ff, &lvl);
                    },
                    err_fn,
                    None,
                )
            }
            cpal::SampleFormat::U16 => {
                let buf = mono_buffer.clone();
                let ff = first_frame.clone();
                let lvl = latest_level.clone();
                device.build_input_stream(
                    &config.into(),
                    move |data: &[u16], _| {
                        let converted: Vec<f32> = data
                            .iter()
                            .map(|&s| (s as f32 - 32768.0) / 32768.0)
                            .collect();
                        push_interleaved_f32(&converted, channels, &buf, &ff, &lvl);
                    },
                    err_fn,
                    None,
                )
            }
            _ => {
                self.fail_session(
                    &app,
                    &session_id,
                    "no_mic",
                    "Неподдерживаемый формат аудиоустройства.",
                );
                return;
            }
        };

        let stream = match stream_res {
            Ok(s) => s,
            Err(err) => {
                let lower = err.to_string().to_ascii_lowercase();
                let code = if lower.contains("denied") || lower.contains("access") {
                    "mic_denied"
                } else {
                    "no_mic"
                };
                self.fail_session(
                    &app,
                    &session_id,
                    code,
                    if code == "mic_denied" {
                        "Разрешите доступ к микрофону в настройках Windows."
                    } else {
                        "Не удалось открыть микрофон."
                    },
                );
                return;
            }
        };

        if stream.play().is_err() {
            drop(stream);
            self.fail_session(&app, &session_id, "no_mic", "Не удалось запустить запись с микрофона.");
            return;
        }

        let started_at = Instant::now();
        let mut entered_recording = false;
        let mut last_tick = Instant::now();

        loop {
            if cancel_flag.load(Ordering::SeqCst) {
                drop(stream);
                if let Ok(mut b) = mono_buffer.lock() {
                    b.clear();
                }
                return;
            }
            if stream_broken.load(Ordering::SeqCst) {
                drop(stream);
                if let Ok(mut b) = mono_buffer.lock() {
                    b.clear();
                }
                self.fail_session(
                    &app,
                    &session_id,
                    "no_mic",
                    "Микрофон отключился во время записи.",
                );
                return;
            }

            let elapsed = started_at.elapsed();
            if !entered_recording && first_frame.load(Ordering::SeqCst) {
                entered_recording = true;
                let maybe_evt = {
                    let mut guard = self.inner.lock().unwrap();
                    if guard.session_id.as_deref() == Some(session_id.as_str())
                        && guard.state == DictationPhase::Starting
                    {
                        guard.state = DictationPhase::Recording;
                        guard.elapsed_ms = elapsed.as_millis() as u64;
                        Some(guard.next_event())
                    } else {
                        None
                    }
                };
                if let Some(evt) = maybe_evt {
                    Self::emit_event(&app, evt);
                }
            }

            if stop_flag.load(Ordering::SeqCst) || elapsed >= Duration::from_secs(MAX_RECORDING_SECS) {
                break;
            }

            // Если за 2.5с не пришло ни одного аудиокадра — устройство не отдаёт звук
            if !entered_recording && elapsed >= Duration::from_millis(2500) {
                drop(stream);
                self.fail_session(
                    &app,
                    &session_id,
                    "mic_denied",
                    "Микрофон не передаёт звук. Проверьте разрешение в настройках Windows.",
                );
                return;
            }

            if entered_recording && last_tick.elapsed() >= Duration::from_millis(120) {
                last_tick = Instant::now();
                let lvl = latest_level.lock().map(|v| *v).unwrap_or(0.0);
                let elapsed_secs = elapsed.as_secs();
                let warn_left = if elapsed_secs >= MAX_RECORDING_SECS - WARN_BEFORE_END_SECS {
                    Some(MAX_RECORDING_SECS.saturating_sub(elapsed_secs))
                } else {
                    None
                };
                let maybe_evt = {
                    let mut guard = self.inner.lock().unwrap();
                    if guard.session_id.as_deref() == Some(session_id.as_str())
                        && guard.state == DictationPhase::Recording
                    {
                        guard.elapsed_ms = elapsed.as_millis() as u64;
                        guard.level = Some(lvl);
                        guard.warning_seconds_left = warn_left;
                        Some(guard.next_event())
                    } else {
                        None
                    }
                };
                if let Some(evt) = maybe_evt {
                    Self::emit_event(&app, evt);
                }
            }

            std::thread::sleep(Duration::from_millis(20));
        }

        // Важно: закрываем микрофон ДО распознавания!
        drop(stream);

        if cancel_flag.load(Ordering::SeqCst) {
            if let Ok(mut b) = mono_buffer.lock() {
                b.clear();
            }
            return;
        }

        let raw_mono = {
            let mut b = mono_buffer.lock().unwrap();
            std::mem::take(&mut *b)
        };
        let pcm16 = resample_mono_to_pcm16(&raw_mono, src_rate, TARGET_SAMPLE_RATE);
        drop(raw_mono);

        if is_silence_or_too_short(&pcm16) {
            self.fail_session(
                &app,
                &session_id,
                "empty_speech",
                "Не расслышал. Попробуйте ещё раз.",
            );
            return;
        }

        let wav_bytes = encode_pcm16_mono_wav(&pcm16, TARGET_SAMPLE_RATE);
        drop(pcm16);

        // Переходим в стадию распознавания
        let maybe_evt = {
            let mut guard = self.inner.lock().unwrap();
            if guard.session_id.as_deref() != Some(session_id.as_str()) {
                return;
            }
            guard.recording_control = None;
            guard.state = DictationPhase::Transcribing;
            guard.level = None;
            guard.warning_seconds_left = None;
            Some(guard.next_event())
        };
        if let Some(evt) = maybe_evt {
            Self::emit_event(&app, evt);
        }

        let controller = self.clone();
        let app_clone = app.clone();
        let sid_clone = session_id.clone();
        tauri::async_runtime::spawn(async move {
            controller
                .transcribe_and_copy(app_clone, sid_clone, wav_bytes)
                .await;
        });
    }

    async fn transcribe_and_copy(&self, app: AppHandle, session_id: String, wav_bytes: Vec<u8>) {
        let stt_result = transcribe_wav_locally(&wav_bytes).await;
        drop(wav_bytes);

        // Проверяем, что сеанс не был отменён или заменён за время STT
        let start_seq_snapshot = {
            let guard = self.inner.lock().unwrap();
            if guard.session_id.as_deref() != Some(session_id.as_str())
                || guard.state != DictationPhase::Transcribing
            {
                return;
            }
            guard.start_clipboard_seq
        };

        let text = match stt_result {
            Ok(t) => t,
            Err((code, msg)) => {
                self.fail_session(&app, &session_id, &code, &msg);
                return;
            }
        };

        if text.is_empty() {
            self.fail_session(
                &app,
                &session_id,
                "empty_speech",
                "Не расслышал. Попробуйте ещё раз.",
            );
            return;
        }

        // Переход в стадию copying
        let copying_evt = {
            let mut guard = self.inner.lock().unwrap();
            if guard.session_id.as_deref() != Some(session_id.as_str())
                || guard.state != DictationPhase::Transcribing
            {
                return;
            }
            guard.state = DictationPhase::Copying;
            Some(guard.next_event())
        };
        if let Some(evt) = copying_evt {
            Self::emit_event(&app, evt);
        }

        // На Windows проверяем, не изменился ли буфер за время записи/распознавания
        if let (Some(before), Some(now)) = (start_seq_snapshot, clipboard_sequence_number()) {
            if before != now {
                self.park_pending_copy(
                    &app,
                    &session_id,
                    text,
                    "clipboard_changed",
                    "Текст готов, но буфер обмена изменился во время диктовки.",
                );
                return;
            }
        }

        // Финальная проверка перед записью в буфер
        {
            let guard = self.inner.lock().unwrap();
            if guard.session_id.as_deref() != Some(session_id.as_str())
                || guard.state != DictationPhase::Copying
            {
                return;
            }
        }

        if let Err(_) = write_clipboard_text(&text) {
            self.park_pending_copy(
                &app,
                &session_id,
                text,
                "clipboard_busy",
                "Текст готов, но буфер обмена сейчас занят.",
            );
            return;
        }

        let (copied_evt, should_auto_paste) = {
            let mut guard = self.inner.lock().unwrap();
            if guard.session_id.as_deref() != Some(session_id.as_str()) {
                return;
            }
            guard.pending_copy = None;
            guard.state = DictationPhase::Copied;
            guard.error_code = None;
            guard.error_message = None;
            (guard.next_event(), guard.settings.auto_paste)
        };
        if should_auto_paste {
            tokio::time::sleep(Duration::from_millis(45)).await;
            let _ = synthesize_paste();
        }
        Self::emit_event(&app, copied_evt);
        self.schedule_idle_after_copied(&app, Some(session_id));
    }

    fn park_pending_copy(
        &self,
        app: &AppHandle,
        session_id: &str,
        text: String,
        code: &str,
        message: &str,
    ) {
        let expires_at = Instant::now() + Duration::from_secs(PENDING_COPY_TTL_SECS);
        let evt = {
            let mut guard = self.inner.lock().unwrap();
            if guard.session_id.as_deref() != Some(session_id) {
                return;
            }
            guard.pending_copy = Some(PendingCopy {
                session_id: session_id.to_string(),
                text,
                expires_at,
            });
            guard.state = DictationPhase::Error;
            guard.error_code = Some(code.to_string());
            guard.error_message = Some(message.to_string());
            guard.next_event()
        };
        Self::emit_event(app, evt);

        // Забываем текст из RAM ровно через 60 с
        let controller = self.clone();
        let app_clone = app.clone();
        let sid = session_id.to_string();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_secs(PENDING_COPY_TTL_SECS)).await;
            let maybe_evt = {
                let mut guard = controller.inner.lock().unwrap();
                if guard
                    .pending_copy
                    .as_ref()
                    .is_some_and(|p| p.session_id == sid)
                {
                    guard.pending_copy = None;
                    if guard.session_id.as_deref() == Some(sid.as_str())
                        && guard.state == DictationPhase::Error
                    {
                        guard.session_id = None;
                        guard.error_code = None;
                        guard.error_message = None;
                        guard.state = if guard.settings.enabled {
                            DictationPhase::Idle
                        } else {
                            DictationPhase::Disabled
                        };
                    }
                    Some(guard.next_event())
                } else {
                    None
                }
            };
            if let Some(e) = maybe_evt {
                Self::emit_event(&app_clone, e);
            }
        });
    }
}

enum ShortcutAction {
    Start,
    Stop(String),
    Cancel(String),
}

fn push_interleaved_f32(
    data: &[f32],
    channels: usize,
    buf: &Arc<Mutex<Vec<f32>>>,
    first_frame: &Arc<AtomicBool>,
    latest_level: &Arc<Mutex<f32>>,
) {
    if data.is_empty() {
        return;
    }
    first_frame.store(true, Ordering::SeqCst);
    let mut sum_sq = 0.0f32;
    let mut count = 0usize;
    if let Ok(mut guard) = buf.lock() {
        for frame in data.chunks(channels) {
            let mono = frame.iter().copied().sum::<f32>() / (frame.len() as f32);
            guard.push(mono);
            sum_sq += mono * mono;
            count += 1;
        }
    }
    if count > 0 {
        let rms = (sum_sq / count as f32).sqrt();
        let normalized = (rms * 5.5).clamp(0.0, 1.0);
        if let Ok(mut l) = latest_level.lock() {
            *l = normalized;
        }
    }
}

/// Вызывает локальный STT (сначала `callega-daemon /api/v1/dictation/transcribe`,
/// при недоступном демоне — напрямую локальный GigaAM-v4 `:8765` без `language` + `:8767` postprocess).
async fn transcribe_wav_locally(wav_bytes: &[u8]) -> Result<String, (String, String)> {
    let http = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(2))
        .timeout(Duration::from_secs(STT_TIMEOUT_SECS))
        .build()
        .map_err(|_| (
            "stt_unavailable".to_string(),
            "Не удалось инициализировать локальный HTTP-клиент.".to_string(),
        ))?;

    // 1. Предпочитаем эндпоинт callega-daemon на 127.0.0.1
    let daemon_url = format!(
        "{}/api/v1/dictation/transcribe?postprocess=true",
        resolve_daemon_base_url()
    );
    match http
        .post(&daemon_url)
        .header(reqwest::header::CONTENT_TYPE, "audio/wav")
        .header("X-Callega-Agent-Name", "desktop-dictation")
        .body(wav_bytes.to_vec())
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => {
            let json: serde_json::Value = resp.json().await.map_err(|_| (
                "stt_invalid".to_string(),
                "Не удалось распознать на этом компьютере.".to_string(),
            ))?;
            let text = json
                .get("text")
                .and_then(|v| v.as_str())
                .ok_or_else(|| (
                    "stt_invalid".to_string(),
                    "Не удалось распознать на этом компьютере.".to_string(),
                ))?;
            return Ok(clean_text(text));
        }
        Ok(resp) => {
            let status = resp.status();
            if status == reqwest::StatusCode::GATEWAY_TIMEOUT {
                return Err((
                    "stt_timeout".to_string(),
                    "Не удалось распознать на этом компьютере (истекло время ожидания).".to_string(),
                ));
            }
            return Err((
                "stt_unavailable".to_string(),
                "Не удалось распознать на этом компьютере.".to_string(),
            ));
        }
        Err(err) if !err.is_connect() => {
            return Err((
                if err.is_timeout() { "stt_timeout" } else { "stt_unavailable" }.to_string(),
                "Не удалось распознать на этом компьютере.".to_string(),
            ));
        }
        Err(_) => {
            // Демон не запущен — пробуем локальный GigaAM-v4 напрямую на 127.0.0.1:8765
        }
    }

    let boundary = format!("----CallegaNativeDictation{}", Uuid::new_v4().simple());
    let multipart = build_local_gigaam_multipart(wav_bytes, &boundary);
    let resp = http
        .post(LOCAL_GIGAAM_URL)
        .header(
            reqwest::header::CONTENT_TYPE,
            format!("multipart/form-data; boundary={boundary}"),
        )
        .header(reqwest::header::ACCEPT, "application/json")
        .body(multipart)
        .send()
        .await
        .map_err(|err| (
            if err.is_timeout() { "stt_timeout" } else { "stt_unavailable" }.to_string(),
            "Не удалось распознать на этом компьютере.".to_string(),
        ))?;

    if !resp.status().is_success() {
        return Err((
            "stt_unavailable".to_string(),
            "Не удалось распознать на этом компьютере.".to_string(),
        ));
    }

    let json: serde_json::Value = resp.json().await.map_err(|_| (
        "stt_invalid".to_string(),
        "Не удалось распознать на этом компьютере.".to_string(),
    ))?;
    let raw_text = json
        .get("text")
        .and_then(|v| v.as_str())
        .ok_or_else(|| (
            "stt_invalid".to_string(),
            "Не удалось распознать на этом компьютере.".to_string(),
        ))?;

    let cleaned = clean_text(raw_text);
    if cleaned.is_empty() {
        return Ok(String::new());
    }

    // Опциональная постобработка на 127.0.0.1:8767 (при сбое возвращаем исходный текст)
    if let Ok(pp_client) = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_millis(700))
        .timeout(Duration::from_secs(3))
        .build()
    {
        if let Ok(pp_resp) = pp_client
            .post(LOCAL_POSTPROCESS_URL)
            .json(&serde_json::json!({ "text": cleaned, "lang": "ru" }))
            .send()
            .await
        {
            if pp_resp.status().is_success() {
                if let Ok(pp_json) = pp_resp.json::<serde_json::Value>().await {
                    if let Some(polished) = pp_json.get("text").and_then(|v| v.as_str()) {
                        let c = clean_text(polished);
                        if !c.is_empty() {
                            return Ok(c);
                        }
                    }
                }
            }
        }
    }

    Ok(cleaned)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accelerator_validation_requires_modifier_and_key() {
        let (canon, _) = validate_and_normalize_accelerator("ctrl+alt+d").expect("valid");
        assert_eq!(canon, "Ctrl+Alt+D");

        let (canon2, _) = validate_and_normalize_accelerator("Alt+Shift+Space").expect("valid");
        assert_eq!(canon2, "Alt+Shift+Space");

        assert!(validate_and_normalize_accelerator("D").is_err());
        assert!(validate_and_normalize_accelerator("Ctrl").is_err());
        assert!(validate_and_normalize_accelerator("").is_err());
    }

    #[test]
    fn wav_encoding_and_silence_detection() {
        let silence = vec![0i16; 8000];
        assert!(is_silence_or_too_short(&silence));

        let short_loud = vec![10_000i16; 1000];
        assert!(is_silence_or_too_short(&short_loud));

        let speech: Vec<i16> = (0..8000).map(|i| if i % 2 == 0 { 4000 } else { -4000 }).collect();
        assert!(!is_silence_or_too_short(&speech));

        let wav = encode_pcm16_mono_wav(&speech, 16_000);
        assert_eq!(&wav[0..4], b"RIFF");
        assert_eq!(&wav[8..12], b"WAVE");
        assert_eq!(wav.len(), 44 + speech.len() * 2);
    }

    #[test]
    fn native_gigaam_multipart_strictly_omits_language() {
        let wav = encode_pcm16_mono_wav(&[100, -100, 200, -200], 16_000);
        let body = build_local_gigaam_multipart(&wav, "----Bound");
        let text = String::from_utf8_lossy(&body);
        assert!(text.contains("name=\"model\"\r\n\r\ngigaam-v4"));
        assert!(text.contains("name=\"response_format\"\r\n\r\njson"));
        assert!(text.contains("filename=\"dictation.wav\""));
        assert!(!text.contains("name=\"language\""));
    }

    #[test]
    fn resample_preserves_duration() {
        let input = vec![0.5f32; 48_000];
        let out = resample_mono_to_pcm16(&input, 48_000, 16_000);
        assert_eq!(out.len(), 16_000);
        assert!(out[100] > 15_000);
    }

    #[test]
    fn auto_paste_defaults_to_false_and_roundtrips() {
        let defaults = DictationSettings::default();
        assert!(!defaults.auto_paste);

        let legacy: DictationSettings = serde_json::from_str(
            r#"{"enabled":true,"accelerator":"Alt+Space","mode":"toggle"}"#
        )
        .expect("legacy json");
        assert!(!legacy.auto_paste);

        let req: DictationConfigureRequest = serde_json::from_str(
            r#"{"enabled":true,"accelerator":"Alt+Space","mode":"hold","autoPaste":true}"#
        )
        .expect("camelCase req");
        assert!(req.auto_paste);
    }
}
