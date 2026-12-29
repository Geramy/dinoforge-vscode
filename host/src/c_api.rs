//! C ABI exports allowing DinoForgeOS native C++20 `dinoforge-vscode-host` to drive
//! Rust `WindowHost`, cryptographic `SessionToken` auth, and `GeckoEmbedConfig` directly.

use alloc::boxed::Box;
use alloc::slice;
use alloc::str;
use crate::ipc_auth::{
    AuthDecision, ConsentDecision, ConsentScope, GeckoEmbedConfig, PendingConsentGuard,
    SessionToken, validate_http_request_auth,
};
use crate::window_host::{DfWindowHandle, WindowHost};

/// Formats 32 random bytes into a NUL-terminated 64-char hex token (`out_hex_65` must hold >= 65 bytes).
/// Returns `0` on success, `-1` if entropy is all zero or pointers are invalid.
#[no_mangle]
pub unsafe extern "C" fn df_vscode_token_format_hex(
    entropy_32: *const u8,
    out_hex_65: *mut u8,
) -> i32 {
    if entropy_32.is_null() || out_hex_65.is_null() {
        return -1;
    }
    let raw = unsafe { slice::from_raw_parts(entropy_32, 32) };
    let Ok(arr): Result<[u8; 32], _> = raw.try_into() else {
        return -1;
    };
    let Some(tok) = SessionToken::from_entropy(&arr) else {
        return -1;
    };
    let hex_bytes = tok.as_hex().as_bytes();
    unsafe {
        core::ptr::copy_nonoverlapping(hex_bytes.as_ptr(), out_hex_65, 64);
        *out_hex_65.add(64) = 0;
    }
    0
}

/// Validates HTTP request auth against `expected_hex`, returning `200`, `401`, or `403`.
#[no_mangle]
pub unsafe extern "C" fn df_vscode_validate_auth(
    expected_hex: *const u8,
    expected_len: usize,
    target: *const u8,
    target_len: usize,
    auth_hdr: *const u8,
    auth_hdr_len: usize,
    x_tok: *const u8,
    x_tok_len: usize,
) -> i32 {
    if expected_hex.is_null() || target.is_null() {
        return AuthDecision::Unauthorized as i32;
    }
    let Ok(exp) = str::from_utf8(unsafe { slice::from_raw_parts(expected_hex, expected_len) }) else {
        return AuthDecision::Forbidden as i32;
    };
    let Ok(tgt) = str::from_utf8(unsafe { slice::from_raw_parts(target, target_len) }) else {
        return AuthDecision::Forbidden as i32;
    };
    let auth_opt = if !auth_hdr.is_null() && auth_hdr_len > 0 {
        str::from_utf8(unsafe { slice::from_raw_parts(auth_hdr, auth_hdr_len) }).ok()
    } else {
        None
    };
    let x_opt = if !x_tok.is_null() && x_tok_len > 0 {
        str::from_utf8(unsafe { slice::from_raw_parts(x_tok, x_tok_len) }).ok()
    } else {
        None
    };
    validate_http_request_auth(exp, tgt, auth_opt, x_opt) as i32
}

/// Writes Gecko WebView `user.js` contents for `(profile_dir, port, token_hex)` into `out_buf`.
/// Returns bytes written (excluding NUL) or `-1` on buffer overflow / invalid args.
#[no_mangle]
pub unsafe extern "C" fn df_vscode_build_user_js(
    profile_dir: *const u8,
    profile_len: usize,
    port: u16,
    token_hex: *const u8,
    token_len: usize,
    out_buf: *mut u8,
    out_cap: usize,
) -> isize {
    if profile_dir.is_null() || token_hex.is_null() || out_buf.is_null() || out_cap == 0 {
        return -1;
    }
    let Ok(prof) = str::from_utf8(unsafe { slice::from_raw_parts(profile_dir, profile_len) }) else {
        return -1;
    };
    let Ok(tok) = str::from_utf8(unsafe { slice::from_raw_parts(token_hex, token_len) }) else {
        return -1;
    };
    let cfg = GeckoEmbedConfig::new(prof, port, tok);
    let js = cfg.render_user_js();
    let bytes = js.as_bytes();
    if bytes.len() + 1 > out_cap {
        return -1;
    }
    unsafe {
        core::ptr::copy_nonoverlapping(bytes.as_ptr(), out_buf, bytes.len());
        *out_buf.add(bytes.len()) = 0;
    }
    bytes.len() as isize
}

/// Allocates a `WindowHost` from a 48-byte `DfWindowHandle` ABI buffer and attaches Gecko WebView metadata.
#[no_mangle]
pub unsafe extern "C" fn df_vscode_window_host_new(
    handle_bytes_48: *const u8,
    title: *const u8,
    title_len: usize,
    port: u16,
    token_hex: *const u8,
    token_len: usize,
) -> *mut WindowHost {
    if handle_bytes_48.is_null() || title.is_null() || token_hex.is_null() {
        return core::ptr::null_mut();
    }
    let raw_handle = unsafe { slice::from_raw_parts(handle_bytes_48, 48) };
    let Some(handle) = DfWindowHandle::from_le_bytes(raw_handle) else {
        return core::ptr::null_mut();
    };
    let title_str = str::from_utf8(unsafe { slice::from_raw_parts(title, title_len) })
        .unwrap_or("Visual Studio Code");
    let tok_str = str::from_utf8(unsafe { slice::from_raw_parts(token_hex, token_len) }).unwrap_or("");
    let Ok(mut host) = WindowHost::new(handle, title_str) else {
        return core::ptr::null_mut();
    };
    if host.attach_gecko_webview(port, tok_str).is_err() {
        return core::ptr::null_mut();
    }
    Box::into_raw(Box::new(host))
}

/// Dispatches a JSON-RPC 2.0 request against `WindowHost` and copies the JSON response into `out_buf`.
#[no_mangle]
pub unsafe extern "C" fn df_vscode_window_host_dispatch(
    host_ptr: *mut WindowHost,
    json_in: *const u8,
    json_len: usize,
    out_buf: *mut u8,
    out_cap: usize,
) -> isize {
    if host_ptr.is_null() || json_in.is_null() || out_buf.is_null() || out_cap == 0 {
        return -1;
    }
    let host = unsafe { &mut *host_ptr };
    let Ok(raw) = str::from_utf8(unsafe { slice::from_raw_parts(json_in, json_len) }) else {
        return -1;
    };
    let Ok(resp) = host.dispatch_ipc(raw) else {
        return -1;
    };
    let json = resp.to_json();
    let bytes = json.as_bytes();
    if bytes.len() + 1 > out_cap {
        return -1;
    }
    unsafe {
        core::ptr::copy_nonoverlapping(bytes.as_ptr(), out_buf, bytes.len());
        *out_buf.add(bytes.len()) = 0;
    }
    bytes.len() as isize
}

/// Frees a `WindowHost` previously created by `df_vscode_window_host_new`.
#[no_mangle]
pub unsafe extern "C" fn df_vscode_window_host_free(host_ptr: *mut WindowHost) {
    if !host_ptr.is_null() {
        unsafe {
            drop(Box::from_raw(host_ptr));
        }
    }
}

/// Allocates a `PendingConsentGuard` (starts empty; never auto-approves).
#[no_mangle]
pub extern "C" fn df_vscode_consent_guard_new() -> *mut PendingConsentGuard {
    Box::into_raw(Box::new(PendingConsentGuard::new()))
}

/// Frees a `PendingConsentGuard` created by `df_vscode_consent_guard_new`.
#[no_mangle]
pub unsafe extern "C" fn df_vscode_consent_guard_free(guard_ptr: *mut PendingConsentGuard) {
    if !guard_ptr.is_null() {
        unsafe {
            drop(Box::from_raw(guard_ptr));
        }
    }
}

/// Queries/queues a `PendingConsentGuard` decision for `(scope_kind, target)`:
/// - `scope_kind`: `0` = WorkspacePath, `1` = NetworkHost, `2` = ToolchainSpawn.
/// - Returns `1` (`Approved`), `0` (`Pending` with `*out_req_id = req_id`),
///   `-1` (`Denied`), or `-2` (invalid arguments).
#[no_mangle]
pub unsafe extern "C" fn df_vscode_consent_request(
    guard_ptr: *mut PendingConsentGuard,
    scope_kind: u32,
    target: *const u8,
    target_len: usize,
    out_req_id: *mut u32,
) -> i32 {
    if guard_ptr.is_null() || target.is_null() || target_len == 0 {
        return -2;
    }
    let scope = match scope_kind {
        0 => ConsentScope::WorkspacePath,
        1 => ConsentScope::NetworkHost,
        2 => ConsentScope::ToolchainSpawn,
        _ => return -2,
    };
    let Ok(tgt) = str::from_utf8(unsafe { slice::from_raw_parts(target, target_len) }) else {
        return -2;
    };
    let guard = unsafe { &mut *guard_ptr };
    match guard.request_access(scope, tgt) {
        ConsentDecision::Approved => 1,
        ConsentDecision::Pending(id) => {
            if !out_req_id.is_null() {
                unsafe {
                    *out_req_id = id;
                }
            }
            0
        }
        ConsentDecision::Denied => -1,
    }
}

/// Applies an explicit user consent decision (`approve != 0`) for a queued `req_id`.
/// Returns `0` on success or `-1` if `guard_ptr` is null or `req_id` is unknown.
#[no_mangle]
pub unsafe extern "C" fn df_vscode_consent_decide(
    guard_ptr: *mut PendingConsentGuard,
    req_id: u32,
    approve: i32,
) -> i32 {
    if guard_ptr.is_null() {
        return -1;
    }
    let guard = unsafe { &mut *guard_ptr };
    if guard.apply_decision(req_id, approve != 0) {
        0
    } else {
        -1
    }
}
