#pragma once

#include <cstdint>

namespace dinoforge::vscode_host {

/// Configures the in-process `127.0.0.1:<port>` -> `AF_UNIX` loopback bridge so
/// Gecko (`libnspr4.so` / `libxul.so`) connects cleanly to the local Node.js workbench server.
void set_loopback_bridge(uint16_t port, const char* unix_sock_path);

/// Clears the loopback bridge target.
void clear_loopback_bridge();

/// Attaches the Rust `PendingConsentGuard` enforcing `allow_net = false` on non-loopback sockets
/// until explicit user consent (`DF_SYS_PERM_CHECK` / `PendingConsentQueue`).
void set_consent_guard(void* guard);

/// Executes a direct HTTP/1.1 request against `127.0.0.1:<port>` (exercising the real
/// `socket` + `connect` loopback path) and returns the parsed HTTP status code (`200`, `401`, `403`, etc.)
/// or `-1` on transport error.
int http_get_loopback(uint16_t port, const char* path_and_query, char* out_body, int out_body_cap);

} // namespace dinoforge::vscode_host
