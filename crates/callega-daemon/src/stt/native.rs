//! The daemon has one process-wide transcribe.cpp backend registry and one hot
//! session. Never expose library-owned pointers or unload a library under ggml.
#![allow(unsafe_code)]
#![deny(unsafe_op_in_unsafe_fn)]
use libloading::Library;
use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::path::{Path, PathBuf};
use std::ptr::{null, null_mut, NonNull};
use std::sync::Mutex;

pub(super) const LIBRARY: &str = if cfg!(windows) {
    "transcribe.dll"
} else if cfg!(target_os = "macos") {
    "libtranscribe.dylib"
} else {
    "libtranscribe.so"
};

type Handle = *mut c_void;
type Borrowed = *const c_void;
type Init = unsafe extern "C" fn(*const c_char) -> c_int;
type Open = unsafe extern "C" fn(*const c_char, Borrowed, Borrowed, *mut Handle) -> c_int;
type Run = unsafe extern "C" fn(Handle, *const f32, c_int, Borrowed) -> c_int;
type Text = unsafe extern "C" fn(Borrowed) -> *const c_char;
type Free = unsafe extern "C" fn(Handle);
type GetModel = unsafe extern "C" fn(Borrowed) -> Borrowed;
type Status = unsafe extern "C" fn(c_int) -> *const c_char;

struct Runtime {
    dir: PathBuf,
    session: Option<(PathBuf, NonNull<c_void>)>,
    open: Open,
    run: Run,
    full_text: Text,
    free: Free,
    backend: Option<(GetModel, Text)>,
    status: Status,
    _library: Library,
}
// SAFETY: transcribe.h permits moving a session between threads, but not
// concurrent access. Only blocking tasks holding RUNTIME may operate on it.
unsafe impl Send for Runtime {}
static RUNTIME: Mutex<Option<Runtime>> = Mutex::new(None);

fn path_string(path: &Path) -> Result<CString, String> {
    CString::new(path.to_str().ok_or("STT path is not UTF-8")?)
        .map_err(|_| "NUL in STT path".into())
}

fn should_disable_windows_vulkan(
    is_windows: bool,
    vk_visible_set: bool,
    opt_in_vulkan: Option<&str>,
) -> bool {
    if !is_windows || vk_visible_set {
        return false;
    }
    !matches!(
        opt_in_vulkan.map(str::trim),
        Some("1" | "true" | "TRUE" | "yes" | "YES")
    )
}

fn configure_vulkan_env_if_needed() {
    let vk_visible_set = std::env::var_os("GGML_VK_VISIBLE_DEVICES").is_some();
    let opt_in = std::env::var("CALLEGA_STT_VULKAN").ok();
    if should_disable_windows_vulkan(cfg!(windows), vk_visible_set, opt_in.as_deref()) {
        // Avoid ggml-vulkan.dll crashes (0xc0000409) on Windows AMD iGPUs by defaulting to CPU
        // unless the user explicitly sets GGML_VK_VISIBLE_DEVICES or CALLEGA_STT_VULKAN=1.
        std::env::set_var("GGML_VK_VISIBLE_DEVICES", "");
    }
}

impl Runtime {
    fn load(dir: &Path) -> Result<Self, String> {
        configure_vulkan_env_if_needed();
        let path = dir.join(LIBRARY);
        let cdir = path_string(dir)?;
        // SAFETY: the release archive is SHA-pinned; the ABI below is v0.6.0.
        // Keep the library alive longer than all symbols, sessions and strings.
        unsafe {
            // Resolve siblings relative to this DLL, not the working directory;
            // do not mutate the process-wide Windows DLL search path.
            #[cfg(windows)]
            let loaded = libloading::os::windows::Library::load_with_flags(
                &path,
                libloading::os::windows::LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR
                    | libloading::os::windows::LOAD_LIBRARY_SEARCH_DEFAULT_DIRS,
            )
            .map(Library::from);
            #[cfg(not(windows))]
            let loaded = Library::new(&path);
            let lib = loaded.map_err(|e| format!("load {LIBRARY}: {e}"))?;
            macro_rules! symbol {
                ($name:literal,$ty:ty) => {
                    *lib.get::<$ty>($name.as_bytes())
                        .map_err(|e| format!("{}: {e}", $name))?
                };
            }
            let init = symbol!("transcribe_init_backends", Init);
            let runtime = Self {
                dir: dir.to_owned(),
                session: None,
                open: symbol!("transcribe_open", Open),
                run: symbol!("transcribe_run", Run),
                full_text: symbol!("transcribe_full_text", Text),
                free: symbol!("transcribe_session_free", Free),
                status: symbol!("transcribe_status_string", Status),
                backend: lib
                    .get::<GetModel>(b"transcribe_get_model")
                    .ok()
                    .zip(lib.get::<Text>(b"transcribe_model_backend").ok())
                    .map(|(get, backend)| (*get, *backend)),
                _library: lib,
            };
            runtime.check("transcribe_init_backends", init(cdir.as_ptr()))?;
            Ok(runtime)
        }
    }
    fn check(&self, operation: &str, code: c_int) -> Result<(), String> {
        if code == 0 {
            return Ok(());
        }
        // SAFETY: the library returns a static NUL-terminated status message.
        let message = unsafe {
            let p = (self.status)(code);
            if p.is_null() {
                "unknown status".into()
            } else {
                CStr::from_ptr(p).to_string_lossy()
            }
        };
        Err(format!("{operation}: {message} ({code})"))
    }
    fn unload(&mut self) {
        if let Some((_, session)) = self.session.take() {
            // SAFETY: take transfers the only live session handle to free.
            unsafe { (self.free)(session.as_ptr()) };
        }
    }
    fn ensure_session(&mut self, path: &Path) -> Result<Handle, String> {
        if let Some((active, handle)) = &self.session {
            if active == path {
                return Ok(handle.as_ptr());
            }
        }
        let file = path_string(path)?;
        self.unload();
        let mut handle = null_mut();
        // SAFETY: default params are nullable, file and out live for this call.
        self.check("transcribe_open", unsafe {
            (self.open)(file.as_ptr(), null(), null(), &mut handle)
        })?;
        self.session = Some((
            path.to_owned(),
            NonNull::new(handle).ok_or("transcribe_open: null session")?,
        ));
        Ok(handle)
    }
}

pub(super) fn infer(
    dir: &Path,
    model: &Path,
    pcm: Option<&[f32]>,
) -> Result<(String, Option<String>), String> {
    let mut slot = RUNTIME.lock().map_err(|_| "native STT lock poisoned")?;
    if !model.is_file() {
        return Err("STT model not installed".into());
    }
    let rt = match slot.as_mut() {
        Some(rt) => rt,
        None => slot.insert(Runtime::load(dir)?),
    };
    if rt.dir != dir {
        return Err("different STT runtime already initialized".into());
    }
    let session = rt.ensure_session(model)?;
    let mut text = String::new();
    // SAFETY: the lock excludes run/reload/free, decoded samples live throughout
    // the call, and borrowed C strings are copied before releasing the lock.
    unsafe {
        if let Some(pcm) = pcm {
            let n = c_int::try_from(pcm.len()).map_err(|_| "too many samples")?;
            if n == 0 {
                return Err("empty audio".into());
            }
            rt.check("transcribe_run", (rt.run)(session, pcm.as_ptr(), n, null()))?;
            let p = (rt.full_text)(session);
            if p.is_null() {
                return Err("transcribe_full_text: null result".into());
            }
            text = CStr::from_ptr(p).to_string_lossy().into_owned();
        }
        let backend = rt.backend.and_then(|(get, name)| {
            let model = get(session);
            if model.is_null() {
                return None;
            }
            let p = name(model);
            (!p.is_null()).then(|| CStr::from_ptr(p).to_string_lossy().into_owned())
        });
        Ok((text, backend))
    }
}

#[cfg(test)]
pub(super) fn release_fixture() {
    let mut rt = RUNTIME.lock().unwrap();
    assert!(rt.as_ref().unwrap().session.is_none());
    *rt = None;
}

pub(super) fn delete(model: &Path) -> Result<(), String> {
    let mut slot = RUNTIME.lock().map_err(|_| "native STT lock poisoned")?;
    if let Some(rt) = slot.as_mut() {
        if rt.session.as_ref().is_some_and(|(path, _)| path == model) {
            rt.unload();
        }
    }
    match std::fs::remove_file(model) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::should_disable_windows_vulkan;

    #[test]
    fn disables_vulkan_on_windows_by_default() {
        assert!(should_disable_windows_vulkan(true, false, None));
        assert!(should_disable_windows_vulkan(true, false, Some("0")));
        assert!(!should_disable_windows_vulkan(true, false, Some("1")));
        assert!(!should_disable_windows_vulkan(true, false, Some("true")));
        assert!(!should_disable_windows_vulkan(true, true, None));
        assert!(!should_disable_windows_vulkan(false, false, None));
    }
}
