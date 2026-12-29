#include "loopback_bridge.hpp"
#include "host_log.hpp"
#include "node_launcher.hpp"

#include <arpa/inet.h>
#include <cerrno>
#include <cstdio>
#include <cstring>
#include <dinoforge/abi.h>
#include <dlfcn.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <pthread.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

extern "C" {
int df_vscode_consent_request(
    void* guard_ptr,
    uint32_t scope_kind,
    const uint8_t* target,
    size_t target_len,
    uint32_t* out_req_id
);
}

namespace {

using SocketFn = int (*)(int, int, int);
using ConnectFn = int (*)(int, const struct sockaddr*, socklen_t);
using GetsockoptFn = int (*)(int, int, int, void*, socklen_t*);
using SetsockoptFn = int (*)(int, int, int, const void*, socklen_t);
using GetpeernameFn = int (*)(int, struct sockaddr*, socklen_t*);
using GetsocknameFn = int (*)(int, struct sockaddr*, socklen_t*);
using CloseFn = int (*)(int);

struct RealLibcOps {
    SocketFn      socket_fn = nullptr;
    ConnectFn     connect_fn = nullptr;
    GetsockoptFn  getsockopt_fn = nullptr;
    SetsockoptFn  setsockopt_fn = nullptr;
    GetpeernameFn getpeername_fn = nullptr;
    GetsocknameFn getsockname_fn = nullptr;
    CloseFn       close_fn = nullptr;
};

RealLibcOps g_real{};
pthread_once_t g_real_once = PTHREAD_ONCE_INIT;

void init_real_libc() {
    auto resolve_sym = [](const char* name) -> void* {
        void* p = ::dlsym(RTLD_NEXT, name);
        if (!p) {
            void* libc = ::dlopen("libc.so", RTLD_NOLOAD | RTLD_LAZY);
            if (!libc) {
                libc = ::dlopen("/lib/libc.so", RTLD_LAZY);
            }
            if (libc) {
                p = ::dlsym(libc, name);
            }
        }
        return p;
    };
    g_real.socket_fn = reinterpret_cast<SocketFn>(resolve_sym("socket"));
    g_real.connect_fn = reinterpret_cast<ConnectFn>(resolve_sym("connect"));
    g_real.getsockopt_fn = reinterpret_cast<GetsockoptFn>(resolve_sym("getsockopt"));
    g_real.setsockopt_fn = reinterpret_cast<SetsockoptFn>(resolve_sym("setsockopt"));
    g_real.getpeername_fn = reinterpret_cast<GetpeernameFn>(resolve_sym("getpeername"));
    g_real.getsockname_fn = reinterpret_cast<GetsocknameFn>(resolve_sym("getsockname"));
    g_real.close_fn = reinterpret_cast<CloseFn>(resolve_sym("close"));
}

inline void ensure_real_libc() {
    ::pthread_once(&g_real_once, init_real_libc);
}

constexpr int kMaxTrackedFds = 128;

struct BridgedFdEntry {
    int      fd = -1;
    uint16_t peer_port = 0;
    uint16_t local_port = 0;
    bool     pending_unix_fallback = false;
};

pthread_mutex_t g_bridge_mu = PTHREAD_MUTEX_INITIALIZER;
uint16_t        g_bridge_port = 0;
char            g_unix_sock_path[256] = {};
uint16_t        g_next_ephemeral = 51000;
BridgedFdEntry  g_bridged[kMaxTrackedFds] = {};
void*           g_consent_guard = nullptr;

bool kernel_net_consented() {
    static constexpr char kAppId[] = "org.dinoforge.vscode";
    df_ssize_t rc = df_syscall6(
        DF_SYS_PERM_CHECK,
        reinterpret_cast<uint64_t>(kAppId),
        sizeof(kAppId) - 1,
        2u /* PERM_KIND_NET */,
        0, 0, 0);
    return rc == 1;
}

void record_bridged_fd(int fd, uint16_t peer_port, bool pending_fallback = false) {
    ::pthread_mutex_lock(&g_bridge_mu);
    int free_idx = -1;
    for (int i = 0; i < kMaxTrackedFds; ++i) {
        if (g_bridged[i].fd == fd) {
            g_bridged[i].peer_port = peer_port;
            g_bridged[i].pending_unix_fallback = pending_fallback;
            ::pthread_mutex_unlock(&g_bridge_mu);
            return;
        }
        if (free_idx < 0 && g_bridged[i].fd < 0) {
            free_idx = i;
        }
    }
    if (free_idx >= 0) {
        g_bridged[free_idx].fd = fd;
        g_bridged[free_idx].peer_port = peer_port;
        g_bridged[free_idx].local_port = g_next_ephemeral++;
        g_bridged[free_idx].pending_unix_fallback = pending_fallback;
        if (g_next_ephemeral < 51000) {
            g_next_ephemeral = 51000;
        }
    }
    ::pthread_mutex_unlock(&g_bridge_mu);
}

bool lookup_bridged_fd(int fd, BridgedFdEntry* out) {
    if (fd < 0) return false;
    ::pthread_mutex_lock(&g_bridge_mu);
    for (int i = 0; i < kMaxTrackedFds; ++i) {
        if (g_bridged[i].fd == fd) {
            if (out) *out = g_bridged[i];
            ::pthread_mutex_unlock(&g_bridge_mu);
            return true;
        }
    }
    ::pthread_mutex_unlock(&g_bridge_mu);
    return false;
}

bool remove_bridged_fd(int fd) {
    if (fd < 0) return false;
    bool was_bridged = false;
    ::pthread_mutex_lock(&g_bridge_mu);
    for (int i = 0; i < kMaxTrackedFds; ++i) {
        if (g_bridged[i].fd == fd) {
            was_bridged = !g_bridged[i].pending_unix_fallback;
            g_bridged[i].fd = -1;
            g_bridged[i].peer_port = 0;
            g_bridged[i].local_port = 0;
            g_bridged[i].pending_unix_fallback = false;
        }
    }
    ::pthread_mutex_unlock(&g_bridge_mu);
    return was_bridged;
}

void fill_loopback_sockaddr(uint16_t port, struct sockaddr* addr, socklen_t* addrlen) {
    struct sockaddr_in sin {};
    sin.sin_family = AF_INET;
    sin.sin_port = htons(port);
    sin.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    const socklen_t copy_len = (*addrlen < sizeof(sin)) ? *addrlen : static_cast<socklen_t>(sizeof(sin));
    std::memcpy(addr, &sin, copy_len);
    *addrlen = sizeof(sin);
}

} // namespace

extern "C" {

int socket(int domain, int type, int protocol) {
    ensure_real_libc();
    if (!g_real.socket_fn) {
        errno = ENOSYS;
        return -1;
    }
    int fd = g_real.socket_fn(domain, type, protocol);
    if (fd < 0 && (domain == AF_INET || domain == AF_INET6) && (type & 0xF) == SOCK_STREAM) {
        uint16_t bport = 0;
        ::pthread_mutex_lock(&g_bridge_mu);
        bport = g_bridge_port;
        ::pthread_mutex_unlock(&g_bridge_mu);
        if (bport != 0) {
            const int extra_flags = type & ~0xF;
            const int ux = g_real.socket_fn(AF_UNIX, SOCK_STREAM | extra_flags, 0);
            if (ux >= 0) {
                record_bridged_fd(ux, 0, true);
                return ux;
            }
        }
    }
    return fd;
}

int connect(int fd, const struct sockaddr* addr, socklen_t addrlen) {
    ensure_real_libc();
    if (!g_real.connect_fn) {
        errno = ENOSYS;
        return -1;
    }

    uint16_t target_port = 0;
    char unix_path[256] = {};
    ::pthread_mutex_lock(&g_bridge_mu);
    target_port = g_bridge_port;
    std::memcpy(unix_path, g_unix_sock_path, sizeof(unix_path));
    ::pthread_mutex_unlock(&g_bridge_mu);

    BridgedFdEntry existing{};
    const bool is_tracked = lookup_bridged_fd(fd, &existing);

    bool matches_loopback_port = false;
    if (target_port != 0 && unix_path[0] != '\0' && addr &&
        addr->sa_family == AF_INET && addrlen >= sizeof(struct sockaddr_in)) {
        const auto* sin = reinterpret_cast<const struct sockaddr_in*>(addr);
        const uint32_t ip_host = ntohl(sin->sin_addr.s_addr);
        const uint16_t port_host = ntohs(sin->sin_port);
        matches_loopback_port = (ip_host == INADDR_LOOPBACK && port_host == target_port);
    }

    if (matches_loopback_port) {
        struct sockaddr_un sun {};
        sun.sun_family = AF_UNIX;
        const size_t plen = std::strlen(unix_path);
        if (plen >= sizeof(sun.sun_path)) {
            errno = ENAMETOOLONG;
            return -1;
        }
        std::memcpy(sun.sun_path, unix_path, plen + 1);

        if (is_tracked && existing.pending_unix_fallback) {
            if (g_real.connect_fn(fd, reinterpret_cast<const struct sockaddr*>(&sun), sizeof(sun)) != 0) {
                return -1;
            }
            record_bridged_fd(fd, target_port, false);
            return 0;
        }

        const int old_fl = ::fcntl(fd, F_GETFL, 0);
        const int old_fd = ::fcntl(fd, F_GETFD, 0);

        const int ux = g_real.socket_fn(AF_UNIX, SOCK_STREAM, 0);
        if (ux < 0) {
            return -1;
        }
        if (g_real.connect_fn(ux, reinterpret_cast<const struct sockaddr*>(&sun), sizeof(sun)) != 0) {
            const int saved_err = errno;
            g_real.close_fn(ux);
            errno = saved_err ? saved_err : ECONNREFUSED;
            return -1;
        }
        if (::dup2(ux, fd) < 0) {
            const int saved_err = errno;
            g_real.close_fn(ux);
            errno = saved_err;
            return -1;
        }
        g_real.close_fn(ux);
        if (old_fl >= 0 && (old_fl & O_NONBLOCK) != 0) {
            (void)::fcntl(fd, F_SETFL, old_fl);
        }
        if (old_fd >= 0 && (old_fd & FD_CLOEXEC) != 0) {
            (void)::fcntl(fd, F_SETFD, old_fd);
        }
        record_bridged_fd(fd, target_port, false);
        return 0;
    }

    if (is_tracked && existing.pending_unix_fallback) {
        errno = EACCES;
        return -1;
    }

    if (addr && (addr->sa_family == AF_INET || addr->sa_family == AF_INET6)) {
        bool is_loopback_addr = false;
        char target_buf[96] = {};
        if (addr->sa_family == AF_INET && addrlen >= sizeof(struct sockaddr_in)) {
            const auto* sin = reinterpret_cast<const struct sockaddr_in*>(addr);
            const uint32_t ip_host = ntohl(sin->sin_addr.s_addr);
            const uint16_t port_host = ntohs(sin->sin_port);
            is_loopback_addr = (ip_host == INADDR_LOOPBACK);
            if (!is_loopback_addr) {
                std::snprintf(target_buf, sizeof(target_buf), "%u.%u.%u.%u:%u",
                              (ip_host >> 24) & 0xffu, (ip_host >> 16) & 0xffu,
                              (ip_host >> 8) & 0xffu, ip_host & 0xffu,
                              static_cast<unsigned>(port_host));
            }
        } else if (addr->sa_family == AF_INET6 && addrlen >= sizeof(struct sockaddr_in6)) {
            const auto* sin6 = reinterpret_cast<const struct sockaddr_in6*>(addr);
            is_loopback_addr = IN6_IS_ADDR_LOOPBACK(&sin6->sin6_addr);
            if (!is_loopback_addr) {
                std::snprintf(target_buf, sizeof(target_buf), "ipv6:%u",
                              static_cast<unsigned>(ntohs(sin6->sin6_port)));
            }
        }
        if (!is_loopback_addr && target_buf[0] != '\0' && !kernel_net_consented()) {
            uint32_t req_id = 0;
            int decision = -2;
            ::pthread_mutex_lock(&g_bridge_mu);
            if (g_consent_guard != nullptr) {
                decision = df_vscode_consent_request(
                    g_consent_guard,
                    1u /* ConsentScope::NetworkHost */,
                    reinterpret_cast<const uint8_t*>(target_buf),
                    std::strlen(target_buf),
                    &req_id);
            }
            ::pthread_mutex_unlock(&g_bridge_mu);
            if (decision != 1) {
                dinoforge::vscode_host::host_log_fmt(
                    "[vscode-host] PendingConsentGuard blocked outbound net connect(%s, decision=%d, req_id=%u)\n",
                    target_buf, decision, static_cast<unsigned>(req_id));
                errno = EACCES;
                return -1;
            }
        }
    }

    return g_real.connect_fn(fd, addr, addrlen);
}

int setsockopt(int fd, int level, int optname, const void* optval, socklen_t optlen) {
    ensure_real_libc();
    if (level == IPPROTO_TCP && lookup_bridged_fd(fd, nullptr)) {
        return 0;
    }
    if (!g_real.setsockopt_fn) {
        errno = ENOSYS;
        return -1;
    }
    return g_real.setsockopt_fn(fd, level, optname, optval, optlen);
}

int getsockopt(int fd, int level, int optname, void* optval, socklen_t* optlen) {
    ensure_real_libc();
    if (level == SOL_SOCKET && optname == SO_ERROR && optval && optlen && *optlen >= sizeof(int)) {
        if (lookup_bridged_fd(fd, nullptr)) {
            *static_cast<int*>(optval) = 0;
            *optlen = sizeof(int);
            return 0;
        }
    }
    if (!g_real.getsockopt_fn) {
        errno = ENOSYS;
        return -1;
    }
    return g_real.getsockopt_fn(fd, level, optname, optval, optlen);
}

int getpeername(int fd, struct sockaddr* addr, socklen_t* addrlen) {
    ensure_real_libc();
    BridgedFdEntry entry{};
    if (addr && addrlen && lookup_bridged_fd(fd, &entry)) {
        fill_loopback_sockaddr(entry.peer_port, addr, addrlen);
        return 0;
    }
    if (!g_real.getpeername_fn) {
        errno = ENOSYS;
        return -1;
    }
    return g_real.getpeername_fn(fd, addr, addrlen);
}

int getsockname(int fd, struct sockaddr* addr, socklen_t* addrlen) {
    ensure_real_libc();
    BridgedFdEntry entry{};
    if (addr && addrlen && lookup_bridged_fd(fd, &entry)) {
        fill_loopback_sockaddr(entry.local_port, addr, addrlen);
        return 0;
    }
    if (!g_real.getsockname_fn) {
        errno = ENOSYS;
        return -1;
    }
    return g_real.getsockname_fn(fd, addr, addrlen);
}

int close(int fd) {
    ensure_real_libc();
    const bool was_bridged = remove_bridged_fd(fd);
    if (!g_real.close_fn) {
        errno = ENOSYS;
        return -1;
    }
    int rc = g_real.close_fn(fd);
    if (was_bridged) {
        dinoforge::vscode_host::pump_node_logs();
    }
    return rc;
}

} // extern "C"

namespace dinoforge::vscode_host {

void set_loopback_bridge(uint16_t port, const char* unix_sock_path) {
    ::pthread_mutex_lock(&g_bridge_mu);
    g_bridge_port = port;
    if (unix_sock_path) {
        std::snprintf(g_unix_sock_path, sizeof(g_unix_sock_path), "%s", unix_sock_path);
    } else {
        g_unix_sock_path[0] = '\0';
    }
    ::pthread_mutex_unlock(&g_bridge_mu);
}

void clear_loopback_bridge() {
    set_loopback_bridge(0, nullptr);
}

void set_consent_guard(void* guard) {
    ::pthread_mutex_lock(&g_bridge_mu);
    g_consent_guard = guard;
    ::pthread_mutex_unlock(&g_bridge_mu);
}

int http_get_loopback(uint16_t port, const char* path_and_query, char* out_body, int out_body_cap) {
    int fd = ::socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) {
        return -1;
    }
    struct sockaddr_in sin {};
    sin.sin_family = AF_INET;
    sin.sin_port = htons(port);
    sin.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    if (::connect(fd, reinterpret_cast<const struct sockaddr*>(&sin), sizeof(sin)) != 0) {
        ::close(fd);
        return -1;
    }

    char req[512];
    int rlen = std::snprintf(
        req, sizeof(req),
        "GET %s HTTP/1.0\r\nHost: 127.0.0.1:%u\r\nConnection: close\r\n\r\n",
        path_and_query ? path_and_query : "/", static_cast<unsigned>(port));
    if (rlen <= 0 || rlen >= static_cast<int>(sizeof(req))) {
        ::close(fd);
        return -1;
    }

    int sent = 0;
    while (sent < rlen) {
        ssize_t w = ::send(fd, req + sent, static_cast<size_t>(rlen - sent), 0);
        if (w <= 0) {
            if (w < 0 && errno == EINTR) continue;
            ::close(fd);
            return -1;
        }
        sent += static_cast<int>(w);
    }

    char resp[4096];
    int total = 0;
    while (total < static_cast<int>(sizeof(resp)) - 1) {
        ssize_t n = ::recv(fd, resp + total, sizeof(resp) - 1 - static_cast<size_t>(total), 0);
        if (n > 0) {
            total += static_cast<int>(n);
        } else if (n == 0) {
            break;
        } else {
            if (errno == EINTR) continue;
            if (errno == EAGAIN || errno == EWOULDBLOCK) {
                ::usleep(1000);
                continue;
            }
            break;
        }
    }
    ::close(fd);
    resp[total] = '\0';

    int status = -1;
    if (std::sscanf(resp, "HTTP/1.%*d %d", &status) != 1) {
        return -1;
    }
    if (out_body && out_body_cap > 0) {
        const char* sep = std::strstr(resp, "\r\n\r\n");
        const char* body = sep ? (sep + 4) : "";
        std::snprintf(out_body, static_cast<size_t>(out_body_cap), "%s", body);
    }
    return status;
}

} // namespace dinoforge::vscode_host
