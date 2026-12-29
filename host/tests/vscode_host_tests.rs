use dinoforge_vscode_host::{
    AuthDecision, ByteRingBuffer, ConsentDecision, ConsentScope, DamageRect, DfWindowHandle,
    DiagnosticSeverity, DinoforgeKernelBackend, FORM_FACTOR_DESKTOP, FORM_FACTOR_PHONE,
    FORM_FACTOR_TABLET, FileFingerprint, FormFactor, FsWatcher, GeckoEmbedConfig, InputRect,
    JsonRpcMessage, LoomTarget, LoopbackPtyBackend, LspBridge, PendingConsentGuard, PtyBridge,
    PtyError, PtySpawnConfig, SYS_PIPE_CREATE, SYS_TASK_SPAWN_EX, SYS_TASK_WAIT, SessionToken,
    SpawnExDesc, TIOCSWINSZ, TargetArch, WINDOW_FLAG_FOCUSED, WINDOW_FLAG_GPU_ACCELERATED,
    WINDOW_FLAG_OSK_VISIBLE, WINDOW_FLAG_VISIBLE, WatchEventKind, WebViewEngine, WindowHost,
    WindowHostError, c_api, format_publish_diagnostics_notification, parse_loomc_diagnostics,
    validate_http_request_auth,
};

fn sample_window_handle(form_factor: u32) -> DfWindowHandle {
    DfWindowHandle {
        window_id: 7,
        layer_id: 3,
        surface_vmo: 42,
        event_channel: 11,
        present_channel: 12,
        gpu_device_id: 1,
        width: 1920,
        height: 1080,
        stride_pixels: 1920,
        scale_milli: 2000,
        flags: WINDOW_FLAG_VISIBLE | WINDOW_FLAG_GPU_ACCELERATED,
        form_factor,
    }
}

#[test]
fn window_handle_abi_roundtrip_and_form_factor() {
    let handle = sample_window_handle(FORM_FACTOR_DESKTOP);
    assert_eq!(core::mem::size_of::<DfWindowHandle>(), 48);
    assert!(handle.is_valid());
    assert_eq!(handle.resolved_form_factor(), FormFactor::Desktop);

    let bytes = handle.to_le_bytes();
    let decoded = DfWindowHandle::from_le_bytes(&bytes).expect("decode 48B handle");
    assert_eq!(decoded, handle);

    let tablet = sample_window_handle(FORM_FACTOR_TABLET);
    assert_eq!(tablet.resolved_form_factor(), FormFactor::Tablet);

    let phone = sample_window_handle(FORM_FACTOR_PHONE);
    assert_eq!(phone.resolved_form_factor(), FormFactor::Phone);

    // Invalid geometry must be rejected.
    let mut bad = handle;
    bad.stride_pixels = 100;
    assert_eq!(
        WindowHost::new(bad, "Bad").err(),
        Some(WindowHostError::InvalidHandle)
    );
}

#[test]
fn window_host_lifecycle_gecko_webview_and_ipc_dispatch() {
    let mut host =
        WindowHost::new(sample_window_handle(FORM_FACTOR_DESKTOP), "Visual Studio Code")
            .expect("create host");

    // Attach Gecko+WebRender-on-Loom WebView over loopback IPC.
    let wv = host
        .attach_gecko_webview(39211, "df-token-1")
        .expect("attach webview");
    assert_eq!(wv.engine, WebViewEngine::GeckoWebRenderLoom);
    assert_eq!(
        wv.workbench_url,
        "http://127.0.0.1:39211/vscode-workbench/index.html"
    );
    assert!(!wv.ready);

    // Workbench ready handshake via JSON-RPC.
    let ready_resp = host
        .dispatch_ipc(r#"{"jsonrpc":"2.0","id":1,"method":"vscode:workbench.ready","params":{}}"#)
        .expect("dispatch ready");
    assert!(ready_resp.to_json().contains("gecko-webrender-loom"));
    assert!(host.webview().expect("webview").ready);

    // Query DfWindowHandle metadata via IPC.
    let handle_resp = host
        .dispatch_ipc(r#"{"jsonrpc":"2.0","id":2,"method":"vscode:window.getHandle","params":{}}"#)
        .expect("getHandle");
    let handle_json = handle_resp.to_json();
    assert!(handle_json.contains("\"windowId\":7"));
    assert!(handle_json.contains("\"surfaceVmo\":42"));
    assert!(handle_json.contains("\"formFactor\":\"desktop\""));

    // Resize + focus + title via JSON-RPC.
    let _ = host
        .dispatch_ipc(
            r#"{"jsonrpc":"2.0","id":3,"method":"vscode:window.setTitle","params":{"title":"main.loom — DinoForgeOS"}}"#,
        )
        .expect("setTitle");
    assert_eq!(host.title(), "main.loom — DinoForgeOS");

    let _ = host
        .dispatch_ipc(
            r#"{"jsonrpc":"2.0","id":4,"method":"vscode:window.resize","params":{"width":2560,"height":1440}}"#,
        )
        .expect("resize");
    assert_eq!(host.handle().width, 2560);
    assert_eq!(host.handle().height, 1440);

    let _ = host
        .dispatch_ipc(r#"{"jsonrpc":"2.0","id":5,"method":"vscode:window.focus","params":{}}"#)
        .expect("focus");
    assert_ne!(host.handle().flags & WINDOW_FLAG_FOCUSED, 0);

    // Damage accumulation & partial present flush.
    let initial = host.present_frame().expect("present initial");
    assert_eq!(
        initial,
        Some(DamageRect {
            x: 0,
            y: 0,
            width: 2560,
            height: 1440
        })
    );
    assert_eq!(host.frames_presented(), 1);
    assert_eq!(host.present_frame().expect("no-op present"), None);

    let _ = host
        .dispatch_ipc(
            r#"{"jsonrpc":"2.0","id":6,"method":"vscode:webview.markDamage","params":{"x":40,"y":60,"width":200,"height":120}}"#,
        )
        .expect("markDamage 1");
    host.mark_damage(100, 120, 300, 100);
    let merged = host.present_frame().expect("present merged");
    assert_eq!(
        merged,
        Some(DamageRect {
            x: 40,
            y: 60,
            width: 360,
            height: 160
        })
    );
    assert_eq!(host.frames_presented(), 2);

    // Framed JSON-RPC wire format check.
    let framed = String::from_utf8(ready_resp.to_framed_bytes()).expect("utf8");
    assert!(framed.starts_with("Content-Length: "));
    assert!(framed.contains("\r\n\r\n"));

    // Outbound events emitted by resize & focus.
    let outbound = host.drain_outbound_events();
    assert!(outbound.iter().any(|m| m.method.as_deref() == Some("vscode:host.didResize")));
    assert!(outbound.iter().any(|m| m.method.as_deref() == Some("vscode:host.focusChanged")));

    // Closing window rejects subsequent IPC.
    host.close();
    assert!(host.is_closed());
    assert_eq!(
        host.dispatch_ipc(r#"{"jsonrpc":"2.0","id":9,"method":"vscode:window.focus","params":{}}"#)
            .err(),
        Some(WindowHostError::WindowClosed)
    );
}

#[test]
fn window_host_osk_avoidance_and_hw_keyboard_suppression() {
    let mut handle = sample_window_handle(FORM_FACTOR_PHONE);
    handle.width = 1080;
    handle.height = 2400;
    handle.stride_pixels = 1080;

    let mut host = WindowHost::new(handle, "VS Code Mobile").expect("create phone host");

    // Focused input near bottom of screen must trigger viewport shift above OSK.
    let input = InputRect {
        x: 24,
        y: 1900,
        width: 1000,
        height: 48,
    };
    let shown = host.show_osk(700, Some(input)).expect("show osk");
    assert!(shown);
    assert_ne!(host.handle().flags & WINDOW_FLAG_OSK_VISIBLE, 0);
    // keyboard_top = 2400 - 700 = 1700; input_bottom + 16 margin = 1964 => shift = 264.
    assert_eq!(host.osk_state().viewport_shift_y, 264);

    // Dedicated OSK Hide action clears OSK and restores viewport shift.
    let hide_resp = host
        .dispatch_ipc(r#"{"jsonrpc":"2.0","id":10,"method":"vscode:window.oskHide","params":{}}"#)
        .expect("oskHide");
    assert!(hide_resp.to_json().contains("\"oskVisible\":false"));
    assert_eq!(host.osk_state().viewport_shift_y, 0);
    assert!(!host.osk_state().osk_visible);

    // Connecting a hardware keyboard automatically suppresses software OSK requests.
    host.set_hardware_keyboard_present(true)
        .expect("attach hw keyboard");
    let suppressed = host.show_osk(700, Some(input)).expect("suppressed osk");
    assert!(!suppressed);
    assert!(!host.osk_state().osk_visible);
    assert_eq!(host.osk_state().viewport_shift_y, 0);

    // Unknown RPC method returns JSON-RPC -32601 error without crashing.
    let unknown = host
        .dispatch_ipc(r#"{"jsonrpc":"2.0","id":11,"method":"vscode:unknown.op","params":{}}"#)
        .expect("unknown method");
    assert!(unknown.error.as_deref().unwrap_or("").contains("-32601"));
    assert_eq!(
        JsonRpcMessage::parse_request("not-json").err(),
        Some(WindowHostError::MalformedJsonRpc(
            "expected JSON object".to_string()
        ))
    );
}

#[test]
fn pty_bridge_spawn_io_resize_and_exit_loopback() {
    let mut bridge = PtyBridge::new(LoopbackPtyBackend::new());

    let cfg = PtySpawnConfig::new("/bin/sh", "/workspace/demo", 120, 40)
        .with_args(vec!["-l".to_string()]);
    let sid = bridge.spawn(cfg).expect("spawn /bin/sh");

    // Read initial session banner from pipe.
    let mut buf = [0u8; 256];
    let n = bridge.read_output(sid, &mut buf).expect("read banner");
    let banner = core::str::from_utf8(&buf[..n]).expect("utf8 banner");
    assert!(banner.contains("dinoforge-pty:/bin/sh:/workspace/demo"));

    // Write compiler command and verify non-blocking loopback echo.
    let cmd = b"/bin/clang++ --target=aarch64-unknown-dinoforge -std=c++23 main.cpp\n";
    let written = bridge.write_input(sid, cmd).expect("write cmd");
    assert_eq!(written, cmd.len());

    let n2 = bridge.read_output(sid, &mut buf).expect("read echoed");
    assert_eq!(&buf[..n2], cmd);

    // Resize terminal (`TIOCSWINSZ`) and confirm dimensions update.
    bridge.resize(sid, 160, 50).expect("resize pty");
    let pid = bridge.session(sid).expect("session").pid;
    let ws = bridge.backend().last_winsize(pid).expect("winsize");
    assert_eq!(ws.ws_col, 160);
    assert_eq!(ws.ws_row, 50);

    // Invalid resize rejected.
    assert_eq!(bridge.resize(sid, 0, 40), Err(PtyError::InvalidDimensions));

    // Process exit reaping via TaskWait.
    assert_eq!(bridge.poll_exit(sid).expect("running"), None);
    bridge.backend_mut().mark_exited(pid, 0);
    assert_eq!(bridge.poll_exit(sid).expect("exited"), Some(0));
    assert_eq!(
        bridge.write_input(sid, b"echo hi\n"),
        Err(PtyError::SessionExited(0))
    );
}

#[test]
fn pty_bridge_dinoforge_kernel_syscall_abi() {
    assert_eq!(core::mem::size_of::<SpawnExDesc>(), 64);

    let mut bridge = PtyBridge::new(DinoforgeKernelBackend::new());
    let cfg = PtySpawnConfig::new("/bin/loomc", "/workspace/shaders", 80, 24)
        .with_args(vec!["--target=rdna".to_string(), "saxpy.loom".to_string()]);
    let sid = bridge.spawn(cfg).expect("spawn loomc");
    let session = bridge.session(sid).expect("session");
    let pid = session.pid;

    assert_eq!(session.spawn_desc.stdin_h, session.stdin_pipe.read_cap);
    assert_eq!(session.spawn_desc.stdout_h, session.stdout_pipe.write_cap);
    assert_eq!(session.spawn_desc.stderr_h, session.stdout_pipe.write_cap);

    bridge.resize(sid, 100, 32).expect("resize");
    let backend = bridge.backend();
    assert!(
        backend
            .syscall_log
            .iter()
            .any(|(nr, _)| *nr == SYS_PIPE_CREATE)
    );
    assert!(
        backend
            .syscall_log
            .iter()
            .any(|(nr, _)| *nr == SYS_TASK_SPAWN_EX)
    );
    assert_eq!(backend.winsize_updates.len(), 1);
    assert_eq!(backend.winsize_updates[0].1, TIOCSWINSZ);

    bridge.backend_mut().mark_exited(pid, 0);
    assert_eq!(bridge.poll_exit(sid).expect("wait"), Some(0));
    assert!(
        bridge
            .backend()
            .syscall_log
            .iter()
            .any(|(nr, p)| *nr == SYS_TASK_WAIT && *p == pid)
    );

    // Ring buffer wrap-around check.
    let mut ring = ByteRingBuffer::<8>::new();
    assert_eq!(ring.push_slice(b"abcdef"), 6);
    let mut tmp = [0u8; 4];
    assert_eq!(ring.pop_slice(&mut tmp), 4);
    assert_eq!(&tmp, b"abcd");
    assert_eq!(ring.push_slice(b"123456"), 6);
    let mut all = [0u8; 8];
    assert_eq!(ring.pop_slice(&mut all), 8);
    assert_eq!(&all, b"ef123456");
}

#[test]
fn fs_watcher_ignore_filters_debouncing_and_coalescing() {
    let mut watcher = FsWatcher::new("/workspace/project", 100);

    // Seed initial DinoFS tree including ignored directories (.git, target, node_modules).
    watcher.seed_snapshot(vec![
        (
            "/workspace/project/src/main.cpp".to_string(),
            FileFingerprint::file(512, 0x1111, 1000),
        ),
        (
            "/workspace/project/shaders/blur.loom".to_string(),
            FileFingerprint::file(300, 0x2222, 1000),
        ),
        (
            "/workspace/project/.git/HEAD".to_string(),
            FileFingerprint::file(23, 0x3333, 1000),
        ),
        (
            "/workspace/project/target/debug/app".to_string(),
            FileFingerprint::file(99999, 0x4444, 1000),
        ),
        (
            "/workspace/project/node_modules/pkg/index.js".to_string(),
            FileFingerprint::file(128, 0x5555, 1000),
        ),
    ]);
    assert_eq!(watcher.tracked_count(), 2);

    // Snapshot with:
    // - modified main.cpp
    // - created utils.hpp
    // - deleted blur.loom
    // - ignored changes inside .git / target / node_modules
    watcher.ingest_snapshot(
        vec![
            (
                "/workspace/project/src/main.cpp".to_string(),
                FileFingerprint::file(640, 0x1112, 1100),
            ),
            (
                "/workspace/project/src/utils.hpp".to_string(),
                FileFingerprint::file(200, 0x6666, 1100),
            ),
            (
                "/workspace/project/.git/index".to_string(),
                FileFingerprint::file(400, 0x7777, 1100),
            ),
            (
                "/workspace/project/target/release/app".to_string(),
                FileFingerprint::file(80000, 0x8888, 1100),
            ),
        ],
        1100,
    );

    // Before debounce window elapses, nothing is flushed.
    assert!(watcher.flush_ready(1150).is_empty());

    // A quick follow-up modification on utils.hpp coalesces Created + Modified -> Created.
    watcher.notify_path(
        "/workspace/project/src/utils.hpp",
        Some(FileFingerprint::file(250, 0x6667, 1160)),
        1160,
    );

    // A transient temp file Created then Deleted within debounce window cancels out completely.
    watcher.notify_path(
        "/workspace/project/src/scratch.cpp",
        Some(FileFingerprint::file(10, 0x9999, 1170)),
        1170,
    );
    watcher.notify_path("/workspace/project/src/scratch.cpp", None, 1180);

    // Flush at t=1300 (> 100ms after all edits).
    let events = watcher.flush_ready(1300);
    assert_eq!(events.len(), 3);
    assert_eq!(events[0].path, "/workspace/project/shaders/blur.loom");
    assert_eq!(events[0].kind, WatchEventKind::Deleted);
    assert_eq!(events[1].path, "/workspace/project/src/main.cpp");
    assert_eq!(events[1].kind, WatchEventKind::Modified);
    assert_eq!(events[2].path, "/workspace/project/src/utils.hpp");
    assert_eq!(events[2].kind, WatchEventKind::Created);
}

#[test]
fn lsp_bridge_clangd_launch_config_and_loomc_diagnostics() {
    let mut lsp = LspBridge::new("/workspace/engine", TargetArch::Aarch64);

    // Verify clangd auto-injected --query-driver=/bin/clang++ and sysroot C++23 flags.
    let argv = lsp.clangd_config().build_argv();
    assert!(argv.iter().any(|a| a == "--query-driver=/bin/clang++"));
    assert!(argv
        .iter()
        .any(|a| a == "--compile-commands-dir=/workspace/engine/build"));

    let flags = lsp.clangd_config().build_fallback_flags();
    assert!(flags.iter().any(|f| f == "-std=c++23"));
    assert!(flags.iter().any(|f| f == "--target=aarch64-unknown-dinoforge"));
    assert!(flags.iter().any(|f| f == "--sysroot=/sdk/sysroot"));
    assert!(flags.iter().any(|f| f == "/sdk/sysroot/include"));

    // Verify compile_commands.json generation for C++23 and C23 files.
    let cc = lsp
        .clangd_config()
        .generate_compile_commands_json("/workspace/engine", &["src/app.cpp", "src/shim.c"]);
    assert!(cc.contains("/bin/clang++"));
    assert!(cc.contains("/bin/clang "));
    assert!(cc.contains("-std=c++23"));
    assert!(cc.contains("-std=c23"));

    // Verify loomc target flags for all 4 supported GPU families.
    for (target, expected_flag, expected_isa) in [
        (LoomTarget::Rdna, "--target=rdna", "gfx1151"),
        (LoomTarget::Agx, "--target=agx", "apple-m5-max-gpu"),
        (LoomTarget::Adreno, "--target=adreno", "adreno-830"),
        (LoomTarget::Maxwell, "--target=maxwell", "sm_53"),
    ] {
        let (bin, args) =
            lsp.build_loomc_command("shaders/saxpy.loom", target, Some("out/saxpy.lco"));
        assert_eq!(bin, "/bin/loomc");
        assert!(args.iter().any(|a| a == expected_flag));
        assert!(args.iter().any(|a| a == &format!("--isa={expected_isa}")));
        assert!(args.iter().any(|a| a == "out/saxpy.lco"));
    }

    // Parse multi-format loomc compiler stderr into LSP Diagnostics.
    let stderr = "\
shaders/saxpy.loom:27:15: error[E0104]: unknown intrinsic '@loom.bad_id'
shaders/saxpy.loom:31:9: warning[W0012]: implicit f64 to f32 narrowing conversion
shaders/saxpy.loom:40: note: previous declaration was here
[loomc] ERROR shaders/blur.loom:12:4: workgroup size exceeds Maxwell sm_53 limit
loomc: error: missing target manifest
";
    let diags = lsp.ingest_loomc_output(stderr);
    assert_eq!(diags.len(), 5);

    assert_eq!(diags[0].file, "shaders/saxpy.loom");
    assert_eq!(diags[0].line, 27);
    assert_eq!(diags[0].column, 15);
    assert_eq!(diags[0].lsp_line(), 26);
    assert_eq!(diags[0].lsp_character(), 14);
    assert_eq!(diags[0].severity, DiagnosticSeverity::Error);
    assert_eq!(diags[0].code.as_deref(), Some("E0104"));
    assert_eq!(diags[0].source, "loomc");
    assert_eq!(diags[0].message, "unknown intrinsic '@loom.bad_id'");

    assert_eq!(diags[1].severity, DiagnosticSeverity::Warning);
    assert_eq!(diags[1].code.as_deref(), Some("W0012"));

    assert_eq!(diags[2].line, 40);
    assert_eq!(diags[2].column, 1);
    assert_eq!(diags[2].severity, DiagnosticSeverity::Information);

    assert_eq!(diags[3].file, "shaders/blur.loom");
    assert_eq!(diags[3].line, 12);
    assert_eq!(diags[3].column, 4);
    assert_eq!(diags[3].severity, DiagnosticSeverity::Error);

    assert_eq!(diags[4].file, "");
    assert_eq!(diags[4].severity, DiagnosticSeverity::Error);

    assert_eq!(lsp.diagnostics_for("shaders/saxpy.loom").len(), 3);

    // Verify LSP textDocument/publishDiagnostics JSON-RPC serialization.
    let notif = format_publish_diagnostics_notification(
        "file:///workspace/engine/shaders/saxpy.loom",
        lsp.diagnostics_for("shaders/saxpy.loom"),
    );
    assert!(notif.contains("\"method\":\"textDocument/publishDiagnostics\""));
    assert!(notif.contains("\"code\":\"E0104\""));
    assert!(notif.contains("\"source\":\"loomc\""));
    assert!(parse_loomc_diagnostics("").is_empty());
}

#[test]
fn session_token_auth_rejects_unauthenticated_and_accepts_valid() {
    assert!(SessionToken::from_entropy(&[0u8; 32]).is_none());

    let mut entropy = [0u8; 32];
    for (i, b) in entropy.iter_mut().enumerate() {
        *b = (i as u8).wrapping_mul(17).wrapping_add(0x3a);
    }
    let tok = SessionToken::from_entropy(&entropy).expect("valid non-zero entropy");
    assert_eq!(tok.as_hex().len(), 64);
    assert!(tok.matches_constant_time(tok.as_hex()));

    // Missing token -> 401 Unauthorized
    assert_eq!(
        validate_http_request_auth(tok.as_hex(), "/", None, None),
        AuthDecision::Unauthorized
    );
    // Wrong query token or Bearer token -> 403 Forbidden
    assert_eq!(
        validate_http_request_auth(tok.as_hex(), "/?tkn=deadbeef", None, None),
        AuthDecision::Forbidden
    );
    assert_eq!(
        validate_http_request_auth(tok.as_hex(), "/api/rpc", Some("Bearer wrong"), None),
        AuthDecision::Forbidden
    );
    // Valid ?tkn= or Bearer or X-Dinoforge-Token -> 200 Authorized
    let target = format!("/?tkn={}", tok.as_hex());
    assert_eq!(
        validate_http_request_auth(tok.as_hex(), &target, None, None),
        AuthDecision::Authorized
    );
    let bearer = format!("Bearer {}", tok.as_hex());
    assert_eq!(
        validate_http_request_auth(tok.as_hex(), "/api/exthost/ping", Some(&bearer), None),
        AuthDecision::Authorized
    );
    assert_eq!(
        validate_http_request_auth(tok.as_hex(), "/api/rpc", None, Some(tok.as_hex())),
        AuthDecision::Authorized
    );
}

#[test]
fn gecko_embed_config_and_pending_consent_guard() {
    let cfg = GeckoEmbedConfig::new("/tmp/vscode-gecko-12", 44123, "abcd1234");
    assert_eq!(cfg.xul_lib_path, "/apps/firefox/libxul.so");
    assert_eq!(cfg.nspr_lib_path, "/apps/firefox/libnspr4.so");
    assert_eq!(cfg.workbench_url, "http://127.0.0.1:44123/?tkn=abcd1234");

    let user_js = cfg.render_user_js();
    assert!(user_js.contains("user_pref(\"gfx.webrender.all\", true);"));
    assert!(user_js.contains("http://127.0.0.1:44123/?tkn=abcd1234"));

    let argv = cfg.build_xre_argv();
    assert_eq!(argv[0], "/apps/firefox/firefox");
    assert_eq!(argv[1], "--kiosk");
    assert_eq!(argv[2], "--no-remote");
    assert_eq!(argv[3], "-profile");
    assert_eq!(argv[4], "/tmp/vscode-gecko-12");
    assert_eq!(argv[5], "http://127.0.0.1:44123/?tkn=abcd1234");

    // PendingConsentGuard must never auto-approve workspace/net/toolchain requests.
    let mut guard = PendingConsentGuard::new();
    let d1 = guard.request_access(ConsentScope::WorkspacePath, "/workspace/demo");
    let req_id = match d1 {
        ConsentDecision::Pending(id) => id,
        other => panic!("expected Pending, got {other:?}"),
    };
    assert_eq!(
        guard.request_access(ConsentScope::WorkspacePath, "/workspace/demo"),
        ConsentDecision::Pending(req_id)
    );
    assert_eq!(guard.pending_count(), 1);
    assert!(guard.apply_decision(req_id, true));
    assert_eq!(
        guard.request_access(ConsentScope::WorkspacePath, "/workspace/demo"),
        ConsentDecision::Approved
    );

    let net_req = match guard.request_access(ConsentScope::NetworkHost, "marketplace.visualstudio.com") {
        ConsentDecision::Pending(id) => id,
        other => panic!("expected Pending, got {other:?}"),
    };
    assert!(guard.apply_decision(net_req, false));
    assert_eq!(
        guard.request_access(ConsentScope::NetworkHost, "marketplace.visualstudio.com"),
        ConsentDecision::Denied
    );
}

#[test]
fn c_abi_bridge_clipboard_file_hooks_and_exthost_ping() {
    let mut entropy = [0x5au8; 32];
    entropy[0] = 0x12;
    let mut hex_buf = [0u8; 65];
    let rc = unsafe { c_api::df_vscode_token_format_hex(entropy.as_ptr(), hex_buf.as_mut_ptr()) };
    assert_eq!(rc, 0);
    assert_eq!(hex_buf[64], 0);
    let hex_str = core::str::from_utf8(&hex_buf[..64]).expect("utf8 hex");

    let target = format!("/?tkn={hex_str}");
    let auth_ok = unsafe {
        c_api::df_vscode_validate_auth(
            hex_str.as_ptr(),
            hex_str.len(),
            target.as_ptr(),
            target.len(),
            core::ptr::null(),
            0,
            core::ptr::null(),
            0,
        )
    };
    assert_eq!(auth_ok, 200);

    let auth_missing = unsafe {
        c_api::df_vscode_validate_auth(
            hex_str.as_ptr(),
            hex_str.len(),
            b"/".as_ptr(),
            1,
            core::ptr::null(),
            0,
            core::ptr::null(),
            0,
        )
    };
    assert_eq!(auth_missing, 401);

    let handle_bytes = sample_window_handle(FORM_FACTOR_DESKTOP).to_le_bytes();
    let title = b"Visual Studio Code";
    let ptr = unsafe {
        c_api::df_vscode_window_host_new(
            handle_bytes.as_ptr(),
            title.as_ptr(),
            title.len(),
            39211,
            hex_str.as_ptr(),
            hex_str.len(),
        )
    };
    assert!(!ptr.is_null());

    let mut out_json = [0u8; 1024];
    for req in [
        r#"{"jsonrpc":"2.0","id":1,"method":"vscode:clipboard.writeText","params":{"text":"loomc --target=rdna"}}"#,
        r#"{"jsonrpc":"2.0","id":2,"method":"vscode:clipboard.readText","params":{}}"#,
        r#"{"jsonrpc":"2.0","id":3,"method":"vscode:file.requestOpen","params":{"path":"/workspace/main.loom"}}"#,
        r#"{"jsonrpc":"2.0","id":4,"method":"vscode:exthost.ping","params":{}}"#,
    ] {
        let n = unsafe {
            c_api::df_vscode_window_host_dispatch(
                ptr,
                req.as_ptr(),
                req.len(),
                out_json.as_mut_ptr(),
                out_json.len(),
            )
        };
        assert!(n > 0);
    }
    let last_resp = core::str::from_utf8(&out_json[..out_json.iter().position(|&b| b == 0).unwrap()]).unwrap();
    assert!(last_resp.contains("\"pong\":true"));
    unsafe { c_api::df_vscode_window_host_free(ptr) };

    // Verify PendingConsentGuard C ABI enforces non-auto-approved consent flow.
    let guard = c_api::df_vscode_consent_guard_new();
    assert!(!guard.is_null());
    let mut req_id = 0u32;
    let host_target = b"example.com:443";
    let d1 = unsafe {
        c_api::df_vscode_consent_request(guard, 1, host_target.as_ptr(), host_target.len(), &mut req_id)
    };
    assert_eq!(d1, 0);
    assert!(req_id >= 1);
    // Decision = deny (-1) stays denied, never auto-approved.
    assert_eq!(unsafe { c_api::df_vscode_consent_decide(guard, req_id, 0) }, 0);
    let d2 = unsafe {
        c_api::df_vscode_consent_request(guard, 1, host_target.as_ptr(), host_target.len(), &mut req_id)
    };
    assert_eq!(d2, -1);
    // Second target explicitly approved -> returns 1.
    let ws_target = b"/workspace/app";
    let mut req_id2 = 0u32;
    assert_eq!(
        unsafe { c_api::df_vscode_consent_request(guard, 0, ws_target.as_ptr(), ws_target.len(), &mut req_id2) },
        0
    );
    assert_eq!(unsafe { c_api::df_vscode_consent_decide(guard, req_id2, 1) }, 0);
    assert_eq!(
        unsafe { c_api::df_vscode_consent_request(guard, 0, ws_target.as_ptr(), ws_target.len(), &mut req_id2) },
        1
    );
    unsafe { c_api::df_vscode_consent_guard_free(guard) };
}
