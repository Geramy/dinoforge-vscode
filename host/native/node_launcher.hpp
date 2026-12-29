#pragma once

#include <cstdint>
#include <sys/types.h>

namespace dinoforge::vscode_host {

struct NodeServerHandle {
    pid_t    pid = -1;
    uint16_t port = 0;
    char     wb_sock[256] = {};
    char     exthost_sock[256] = {};
    char     script_path[256] = {};
};

/// Launches the real VS Code Node.js workbench + Extension Host server script
/// (`/apps/vscode/server/workbench_server.js` or `DINOFORGE_VSCODE_SERVER_JS`),
/// spawns `/bin/node` via `posix_spawn` (`DF_SYS_TASK_SPAWN_EX`, zero `fork()`),
/// and waits until the AF_UNIX socket and Extension Host IPC channel are ready.
bool start_node_workbench_server(
    uint16_t port,
    const char* token_hex,
    const char* workspace_dir,
    NodeServerHandle* out_handle
);

/// Stops the spawned Node.js workbench server if still running.
void stop_node_workbench_server(NodeServerHandle* handle);

/// Reads any new bytes written by the Node.js workbench server log file and forwards them to console.
void pump_node_logs();

} // namespace dinoforge::vscode_host
