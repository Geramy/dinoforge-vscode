#include "node_launcher.hpp"
#include "host_log.hpp"

#include <cerrno>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <spawn.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <unistd.h>

extern char** environ;

namespace {

bool file_exists(const char* p) {
    struct stat st {};
    return ::stat(p, &st) == 0 && S_ISREG(st.st_mode);
}

bool wait_unix_ready(const char* sock_path, int max_wait_ms) {
    struct sockaddr_un sun {};
    sun.sun_family = AF_UNIX;
    if (std::strlen(sock_path) >= sizeof(sun.sun_path)) return false;
    std::snprintf(sun.sun_path, sizeof(sun.sun_path), "%s", sock_path);

    for (int elapsed = 0; elapsed < max_wait_ms; elapsed += 20) {
        int fd = ::socket(AF_UNIX, SOCK_STREAM, 0);
        if (fd >= 0) {
            if (::connect(fd, reinterpret_cast<const struct sockaddr*>(&sun), sizeof(sun)) == 0) {
                ::close(fd);
                return true;
            }
            ::close(fd);
        }
        ::usleep(20000);
    }
    return false;
}

pthread_mutex_t g_log_mu = PTHREAD_MUTEX_INITIALIZER;
char g_node_log_path[128] = {};
off_t g_node_log_off = 0;

} // namespace

namespace dinoforge::vscode_host {

void pump_node_logs() {
    ::pthread_mutex_lock(&g_log_mu);
    if (g_node_log_path[0] == '\0') {
        ::pthread_mutex_unlock(&g_log_mu);
        return;
    }
    int fd = ::open(g_node_log_path, O_RDONLY);
    if (fd >= 0) {
        if (g_node_log_off > 0) {
            (void)::lseek(fd, g_node_log_off, SEEK_SET);
        }
        char buf[512];
        while (true) {
            ssize_t n = ::read(fd, buf, sizeof(buf));
            if (n > 0) {
                g_node_log_off += n;
                host_log_write(buf, static_cast<size_t>(n));
            } else {
                break;
            }
        }
        ::close(fd);
    }
    ::pthread_mutex_unlock(&g_log_mu);
}

bool start_node_workbench_server(
    uint16_t port,
    const char* token_hex,
    const char* workspace_dir,
    NodeServerHandle* out_handle
) {
    if (!token_hex || !out_handle) return false;
    *out_handle = NodeServerHandle{};
    out_handle->port = port;

    const int self_pid = static_cast<int>(::getpid());
    std::snprintf(out_handle->wb_sock, sizeof(out_handle->wb_sock),
                  "/tmp/vscode-wb-%d.sock", self_pid);
    std::snprintf(out_handle->exthost_sock, sizeof(out_handle->exthost_sock),
                  "/tmp/vscode-exthost-%d.sock", self_pid);
    (void)::unlink(out_handle->wb_sock);
    (void)::unlink(out_handle->exthost_sock);

    const char* custom_script = ::getenv("DINOFORGE_VSCODE_SERVER_JS");
    if (custom_script && file_exists(custom_script)) {
        std::snprintf(out_handle->script_path, sizeof(out_handle->script_path), "%s", custom_script);
    } else if (file_exists("/apps/vscode/server/workbench_server.js")) {
        std::snprintf(out_handle->script_path, sizeof(out_handle->script_path),
                      "/apps/vscode/server/workbench_server.js");
    } else {
        host_log_fmt("[vscode-host] ERROR: Missing real VS Code workbench server script "
                     "(/apps/vscode/server/workbench_server.js); set DINOFORGE_VSCODE_SERVER_JS or install /apps/vscode\n");
        return false;
    }

    char env_tok[128];
    char env_sock[300];
    char env_ext[300];
    char env_port[64];
    char env_ws[300];
    char env_os[32];
    char env_path[128];
    char env_log[160];
    char env_e2e[32];
    char log_path[128];

    std::snprintf(log_path, sizeof(log_path), "/tmp/vscode-node-%d.log", self_pid);
    (void)::unlink(log_path);
    const bool under_sessiond = (::getenv("DINO_COMPOSITOR_SOCK") != nullptr);
    const char* e2e_env = ::getenv("DINOFORGE_VSCODE_E2E");
    const bool e2e_mode = (e2e_env && std::strcmp(e2e_env, "1") == 0) ||
                          file_exists("/apps/vscode/server/.e2e");
    ::pthread_mutex_lock(&g_log_mu);
    if (under_sessiond) {
        std::snprintf(g_node_log_path, sizeof(g_node_log_path), "%s", log_path);
    } else {
        g_node_log_path[0] = '\0';
    }
    g_node_log_off = 0;
    ::pthread_mutex_unlock(&g_log_mu);

    std::snprintf(env_tok, sizeof(env_tok), "DINOFORGE_VSCODE_TOKEN=%s", token_hex);
    std::snprintf(env_sock, sizeof(env_sock), "DINOFORGE_VSCODE_SOCK=%s", out_handle->wb_sock);
    std::snprintf(env_ext, sizeof(env_ext), "DINOFORGE_VSCODE_EXTHOST_SOCK=%s", out_handle->exthost_sock);
    std::snprintf(env_port, sizeof(env_port), "DINOFORGE_VSCODE_PORT=%u", static_cast<unsigned>(port));
    std::snprintf(env_os, sizeof(env_os), "DINOFORGE_OS=1");
    std::snprintf(env_path, sizeof(env_path), "PATH=/bin:/apps/firefox:/apps");
    std::snprintf(env_log, sizeof(env_log), "DINOFORGE_VSCODE_LOG_PATH=%s",
                  under_sessiond ? log_path : "");

    char* child_env[12] = {};
    size_t env_idx = 0;
    child_env[env_idx++] = env_tok;
    child_env[env_idx++] = env_sock;
    child_env[env_idx++] = env_ext;
    child_env[env_idx++] = env_port;
    child_env[env_idx++] = env_os;
    child_env[env_idx++] = env_path;
    child_env[env_idx++] = env_log;
    if (workspace_dir && workspace_dir[0] != '\0') {
        std::snprintf(env_ws, sizeof(env_ws), "DINOFORGE_VSCODE_WORKSPACE=%s", workspace_dir);
        child_env[env_idx++] = env_ws;
    }
    if (e2e_mode) {
        std::snprintf(env_e2e, sizeof(env_e2e), "DINOFORGE_VSCODE_E2E=1");
        child_env[env_idx++] = env_e2e;
    }
    child_env[env_idx] = nullptr;

    char node_bin[32];
    char script_arg[256];
    std::snprintf(node_bin, sizeof(node_bin), "/bin/node");
    std::snprintf(script_arg, sizeof(script_arg), "%s", out_handle->script_path);
    char* child_argv[] = { node_bin, script_arg, nullptr };

    pid_t npid = -1;
    int rc = ::posix_spawn(&npid, node_bin, nullptr, nullptr, child_argv, child_env);
    if (rc != 0 || npid <= 0) {
        host_log_fmt("[vscode-host] posix_spawn(/bin/node) failed: rc=%d errno=%d\n", rc, errno);
        return false;
    }
    out_handle->pid = npid;

    if (!wait_unix_ready(out_handle->wb_sock, 15000)) {
        int wst = 0;
        pid_t wr = ::waitpid(npid, &wst, WNOHANG);
        host_log_fmt("[vscode-host] Timed out waiting for Node workbench server at %s (npid=%d waitpid=%d wst=0x%x errno=%d)\n",
                     out_handle->wb_sock, static_cast<int>(npid), static_cast<int>(wr), wst, errno);
        stop_node_workbench_server(out_handle);
        return false;
    }

    host_log_fmt("[vscode-host] Spawned /bin/node workbench server (pid=%d, port=%u, sock=%s)\n",
                 static_cast<int>(npid), static_cast<unsigned>(port), out_handle->wb_sock);
    pump_node_logs();
    return true;
}

void stop_node_workbench_server(NodeServerHandle* handle) {
    if (!handle) return;
    if (handle->pid > 0) {
        (void)::kill(handle->pid, SIGTERM);
        int st = 0;
        (void)::waitpid(handle->pid, &st, 0);
        handle->pid = -1;
    }
    if (handle->wb_sock[0] != '\0') {
        (void)::unlink(handle->wb_sock);
    }
    if (handle->exthost_sock[0] != '\0') {
        (void)::unlink(handle->exthost_sock);
    }
}

} // namespace dinoforge::vscode_host
