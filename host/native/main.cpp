#include "gecko_embed.hpp"
#include "host_log.hpp"
#include "loopback_bridge.hpp"
#include "node_launcher.hpp"

#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <dinoforge/abi.h>
#include <unistd.h>

extern "C" {
int df_vscode_token_format_hex(const uint8_t* entropy_32, uint8_t* out_hex_65);
int df_vscode_validate_auth(
    const uint8_t* expected_hex, size_t expected_len,
    const uint8_t* target, size_t target_len,
    const uint8_t* auth_hdr, size_t auth_hdr_len,
    const uint8_t* x_tok, size_t x_tok_len
);
void* df_vscode_consent_guard_new();
void df_vscode_consent_guard_free(void* guard_ptr);
}

namespace {

bool generate_crypto_token(char out_hex[65]) {
    uint8_t entropy[32] = {};
    df_ssize_t r = df_syscall6(
        DF_SYS_GETRANDOM,
        reinterpret_cast<uint64_t>(entropy),
        sizeof(entropy),
        0, 0, 0, 0);
    if (r != static_cast<df_ssize_t>(sizeof(entropy))) {
        dinoforge::vscode_host::host_log_fmt("[vscode-host] DF_SYS_GETRANDOM failed: %lld\n", static_cast<long long>(r));
        return false;
    }
    return df_vscode_token_format_hex(entropy, reinterpret_cast<uint8_t*>(out_hex)) == 0;
}

} // namespace

int main(int argc, char* argv[]) {
    if (argc >= 3 && std::strcmp(argv[1], "--dual-share-peer") == 0) {
        return dinoforge::vscode_host::run_dual_share_peer(argv[2]);
    }

    const char* self_exe = (argc > 0 && argv[0] && argv[0][0] == '/')
        ? argv[0]
        : "/bin/dinoforge-vscode-host";
    dinoforge::vscode_host::host_log_fmt(
        "[vscode-host] Starting dinoforge-vscode-host (pid=%d, exe=%s)\n",
        static_cast<int>(::getpid()), self_exe);

    // 1. Initialize PendingConsentGuard (allow_net = false until explicit user consent)
    //    and generate 256-bit cryptographic per-session IPC token via DF_SYS_GETRANDOM
    void* consent_guard = df_vscode_consent_guard_new();
    if (!consent_guard) {
        return 1;
    }
    dinoforge::vscode_host::set_consent_guard(consent_guard);

    char token_hex[65] = {};
    if (!generate_crypto_token(token_hex)) {
        dinoforge::vscode_host::set_consent_guard(nullptr);
        df_vscode_consent_guard_free(consent_guard);
        return 1;
    }
    dinoforge::vscode_host::host_log_fmt("[vscode-host] Generated 256-bit DF_SYS_GETRANDOM session token (64 hex chars)\n");

    // 2. Spawn /bin/node authenticated workbench + Extension Host IPC server (zero fork())
    const uint16_t port = static_cast<uint16_t>(39200 + (static_cast<unsigned>(::getpid()) % 900u));
    const char* caller_workspace = ::getenv("DINOFORGE_VSCODE_WORKSPACE");
    dinoforge::vscode_host::NodeServerHandle node_srv{};
    if (!dinoforge::vscode_host::start_node_workbench_server(port, token_hex, caller_workspace, &node_srv)) {
        dinoforge::vscode_host::set_consent_guard(nullptr);
        df_vscode_consent_guard_free(consent_guard);
        return 1;
    }

    // 3. Activate 127.0.0.1:<port> loopback bridge and verify auth + Extension Host IPC round-trip
    dinoforge::vscode_host::set_loopback_bridge(port, node_srv.wb_sock);

    char body[1024] = {};
    const int unauth_rc = dinoforge::vscode_host::http_get_loopback(port, "/", body, sizeof(body));
    const int bad_tok_rc = dinoforge::vscode_host::http_get_loopback(port, "/?tkn=0000bad", body, sizeof(body));
    char ping_path[160];
    std::snprintf(ping_path, sizeof(ping_path), "/api/exthost/ping?tkn=%s", token_hex);
    const int auth_rc = dinoforge::vscode_host::http_get_loopback(port, ping_path, body, sizeof(body));

    dinoforge::vscode_host::host_log_fmt(
        "[vscode-host] Loopback HTTP auth check: unauth=%d bad_tkn=%d exthost_ping=%d body=%s\n",
        unauth_rc, bad_tok_rc, auth_rc, body);
    if (unauth_rc != 401 || bad_tok_rc != 403 || auth_rc != 200 || !std::strstr(body, "\"pong\":true")) {
        dinoforge::vscode_host::host_log_fmt("[vscode-host] Authenticated Node/ExtHost preflight failed!\n");
        dinoforge::vscode_host::stop_node_workbench_server(&node_srv);
        dinoforge::vscode_host::set_consent_guard(nullptr);
        df_vscode_consent_guard_free(consent_guard);
        return 1;
    }

    // 4. Load real compiled /apps/firefox/libxul.so + /apps/firefox/libnspr4.so
    dinoforge::vscode_host::LibxulTextMapping xul_map{};
    if (!dinoforge::vscode_host::load_gecko_libxul(&xul_map)) {
        dinoforge::vscode_host::stop_node_workbench_server(&node_srv);
        dinoforge::vscode_host::set_consent_guard(nullptr);
        df_vscode_consent_guard_free(consent_guard);
        return 1;
    }
    dinoforge::vscode_host::host_log_fmt(
        "[vscode-host] Loaded /apps/firefox/libxul.so .text base=0x%llx bytes=%llu pages=%llu (VmoMapFile shared_ro)\n",
        static_cast<unsigned long long>(xul_map.base_va),
        static_cast<unsigned long long>(xul_map.text_bytes),
        static_cast<unsigned long long>(xul_map.text_pages));

    // 5. Verify concurrent dual-process libxul.so .text sharing (shared_ro_vmos)
    if (!dinoforge::vscode_host::verify_dual_process_libxul_sharing(xul_map, self_exe)) {
        dinoforge::vscode_host::host_log_fmt("[vscode-host] Dual-process libxul.so sharing verification failed!\n");
        dinoforge::vscode_host::stop_node_workbench_server(&node_srv);
        dinoforge::vscode_host::set_consent_guard(nullptr);
        df_vscode_consent_guard_free(consent_guard);
        return 1;
    }

    // 6. Launch Gecko + WebRender-on-Loom WebView inside DfWindowHandle against http://127.0.0.1:<port>/?tkn=...
    char profile_dir[128];
    std::snprintf(profile_dir, sizeof(profile_dir), "/tmp/vscode-gecko-%d", static_cast<int>(::getpid()));
    char workbench_url[256];
    std::snprintf(workbench_url, sizeof(workbench_url), "http://127.0.0.1:%u/?tkn=%s",
                  static_cast<unsigned>(port), token_hex);

    const int xre_rc = dinoforge::vscode_host::launch_gecko_webview(
        xul_map, profile_dir, workbench_url, port, token_hex);

    dinoforge::vscode_host::clear_loopback_bridge();
    dinoforge::vscode_host::stop_node_workbench_server(&node_srv);
    dinoforge::vscode_host::set_consent_guard(nullptr);
    df_vscode_consent_guard_free(consent_guard);
    return xre_rc;
}
