#pragma once

#include <cstdarg>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <dinoforge/abi.h>
#include <unistd.h>

namespace dinoforge::vscode_host {

inline void host_log_write(const char* buf, size_t len) {
    if (!buf || len == 0) return;
    const bool under_sessiond = (::getenv("DINO_COMPOSITOR_SOCK") != nullptr);
    if (under_sessiond) {
        size_t off = 0;
        while (off < len) {
            size_t chunk = len - off;
            if (chunk > 1024) chunk = 1024;
            (void)df_syscall6(
                DF_SYS_DEBUG_WRITE,
                reinterpret_cast<uint64_t>(buf + off),
                static_cast<uint64_t>(chunk),
                0, 0, 0, 0);
            off += chunk;
        }
    } else {
        size_t off = 0;
        while (off < len) {
            ssize_t w = ::write(STDOUT_FILENO, buf + off, len - off);
            if (w <= 0) break;
            off += static_cast<size_t>(w);
        }
    }
}

__attribute__((format(printf, 1, 2)))
inline void host_log_fmt(const char* fmt, ...) {
    char buf[1536];
    va_list ap;
    va_start(ap, fmt);
    int n = std::vsnprintf(buf, sizeof(buf), fmt, ap);
    va_end(ap);
    if (n <= 0) return;
    size_t len = static_cast<size_t>(n);
    if (len >= sizeof(buf)) len = sizeof(buf) - 1;
    host_log_write(buf, len);
}

} // namespace dinoforge::vscode_host
