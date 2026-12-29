#pragma once

#include <cstdint>

namespace dinoforge::vscode_host {

struct LibxulTextMapping {
    uint64_t base_va = 0;
    uint64_t text_bytes = 0;
    uint64_t text_pages = 0;
    uint64_t bootstrap_addr = 0;
    bool     loaded = false;
};

/// Loads `/apps/firefox/libnspr4.so` and `/apps/firefox/libxul.so` via `ld-dino.so`,
/// inspects the `R E` `.text` segment via `dl_iterate_phdr`, and resolves `XRE_GetBootstrap`.
bool load_gecko_libxul(LibxulTextMapping* out_mapping);

/// Runs the dual-process `libxul.so` `.text` sharing verification peer.
int run_dual_share_peer(const char* sock_path);

/// Spawns a concurrent peer process mapping `/apps/firefox/libxul.so` alongside this
/// process and verifies identical `R E` `.text` segment size and `XRE_GetBootstrap` offset.
bool verify_dual_process_libxul_sharing(const LibxulTextMapping& self_map, const char* self_exe_path);

/// Writes `user.js` for the embedded Gecko WebView profile and executes `XRE_main`
/// against `http://127.0.0.1:<port>/?tkn=<token>` in chromeless WebView mode (`--kiosk`).
int launch_gecko_webview(
    const LibxulTextMapping& mapping,
    const char* profile_dir,
    const char* workbench_url,
    uint16_t loopback_port,
    const char* token_hex
);

} // namespace dinoforge::vscode_host
