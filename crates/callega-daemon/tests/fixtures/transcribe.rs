//! Offline ABI fixture, built as a cdylib by the native pipeline test.
use std::ffi::{c_char, c_void};
use std::sync::atomic::{AtomicBool, Ordering};
static INIT: AtomicBool = AtomicBool::new(false);
#[no_mangle]
pub extern "C" fn transcribe_init_backends(dir: *const c_char) -> i32 {
    if dir.is_null() || INIT.swap(true, Ordering::SeqCst) {
        1
    } else {
        0
    }
}
#[no_mangle]
pub unsafe extern "C" fn transcribe_open(
    path: *const c_char,
    load: *const c_void,
    params: *const c_void,
    out: *mut *mut c_void,
) -> i32 {
    if path.is_null() || !load.is_null() || !params.is_null() || !INIT.load(Ordering::SeqCst) {
        return 2;
    }
    *out = Box::into_raw(Box::new(7u8)).cast();
    0
}
#[no_mangle]
pub unsafe extern "C" fn transcribe_run(
    session: *mut c_void,
    pcm: *const f32,
    n: i32,
    params: *const c_void,
) -> i32 {
    if session.is_null()
        || !params.is_null()
        || n != 2
        || std::slice::from_raw_parts(pcm, 2) != [0.5, -0.5]
    {
        3
    } else {
        0
    }
}
#[no_mangle]
pub extern "C" fn transcribe_full_text(_: *const c_void) -> *const c_char {
    c"привет".as_ptr()
}
#[no_mangle]
pub unsafe extern "C" fn transcribe_session_free(session: *mut c_void) {
    drop(Box::from_raw(session.cast::<u8>()));
}
#[no_mangle]
pub extern "C" fn transcribe_get_model(s: *const c_void) -> *const c_void {
    s
}
#[no_mangle]
pub extern "C" fn transcribe_model_backend(_: *const c_void) -> *const c_char {
    c"TestCPU".as_ptr()
}
#[no_mangle]
pub extern "C" fn transcribe_status_string(_: i32) -> *const c_char {
    c"test backend error".as_ptr()
}
