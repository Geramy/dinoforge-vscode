//! `dinoforge-vscode-host`: thin native DinoForgeOS OS-boundary host for Visual Studio Code.
//!
//! Replaces Electron's `BrowserWindow`/`ipcMain`, `node-pty`, and `@parcel/watcher` while
//! keeping upstream `microsoft/vscode` (workbench, Monaco editor, Extension Host, LSP client)
//! intact and reusing DinoForgeOS's Gecko+WebRender-on-Loom engine over `DfWindowHandle`.

#![no_std]

extern crate alloc;

pub mod fs_watcher;
pub mod lsp_bridge;
pub mod pty_bridge;
pub mod window_host;

pub use fs_watcher::{FileFingerprint, FsWatcher, IgnoreFilter, WatchEvent, WatchEventKind};
pub use lsp_bridge::{
    ClangdConfig, Diagnostic, DiagnosticSeverity, LoomTarget, LspBridge, TargetArch,
    format_publish_diagnostics_notification, parse_loomc_diagnostics,
};
pub use pty_bridge::{
    ByteRingBuffer, DinoforgeKernelBackend, LoopbackPtyBackend, PtyBackend, PtyBridge,
    PtyDimensions, PtyError, PtySession, PtySpawnConfig, SYS_PIPE_CREATE, SYS_TASK_SPAWN_EX,
    SYS_TASK_WAIT, SpawnExDesc, TIOCSWINSZ, Winsize,
};
pub use window_host::{
    DamageRect, DfWindowHandle, FORM_FACTOR_DESKTOP, FORM_FACTOR_PHONE, FORM_FACTOR_TABLET,
    FormFactor, InputRect, JsonRpcMessage, OskAvoidanceState, WINDOW_FLAG_FOCUSED,
    WINDOW_FLAG_FULLSCREEN, WINDOW_FLAG_GPU_ACCELERATED, WINDOW_FLAG_HW_KEYBOARD_ATTACHED,
    WINDOW_FLAG_OSK_VISIBLE, WINDOW_FLAG_VISIBLE, WebViewBinding, WebViewEngine, WindowHost,
    WindowHostError,
};
