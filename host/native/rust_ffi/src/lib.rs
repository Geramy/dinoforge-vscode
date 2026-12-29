pub use dinoforge_vscode_host::c_api::{
    df_vscode_build_user_js, df_vscode_consent_decide, df_vscode_consent_guard_free,
    df_vscode_consent_guard_new, df_vscode_consent_request, df_vscode_token_format_hex,
    df_vscode_validate_auth, df_vscode_window_host_dispatch, df_vscode_window_host_free,
    df_vscode_window_host_new,
};

#[repr(transparent)]
#[allow(dead_code)]
struct SyncFnPtr(*const ());

// Safety: Function pointers to static C-ABI entrypoints are immutable and safe to reference across threads.
unsafe impl Sync for SyncFnPtr {}

#[used]
static KEEP_EXPORTS: [SyncFnPtr; 10] = [
    SyncFnPtr(df_vscode_token_format_hex as *const ()),
    SyncFnPtr(df_vscode_validate_auth as *const ()),
    SyncFnPtr(df_vscode_build_user_js as *const ()),
    SyncFnPtr(df_vscode_window_host_new as *const ()),
    SyncFnPtr(df_vscode_window_host_dispatch as *const ()),
    SyncFnPtr(df_vscode_window_host_free as *const ()),
    SyncFnPtr(df_vscode_consent_guard_new as *const ()),
    SyncFnPtr(df_vscode_consent_guard_free as *const ()),
    SyncFnPtr(df_vscode_consent_request as *const ()),
    SyncFnPtr(df_vscode_consent_decide as *const ()),
];
