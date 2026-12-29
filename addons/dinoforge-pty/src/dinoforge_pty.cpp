#define NAPI_VERSION 8
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif

#include <node_api.h>
#include <uv.h>

#include <cerrno>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <mutex>
#include <signal.h>
#include <spawn.h>
#include <string>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <thread>
#include <unistd.h>
#include <vector>
#include <fcntl.h>

extern char** environ;

namespace {

std::mutex g_chdir_mutex;

static int resolve_executable(const std::string& file, std::string& resolved) {
    if (file.empty()) {
        return EINVAL;
    }
    struct stat st {};
    if (file.find('/') != std::string::npos) {
        if (::stat(file.c_str(), &st) != 0) {
            return errno;
        }
        if (S_ISDIR(st.st_mode)) {
            return EISDIR;
        }
        resolved = file;
        return 0;
    }
    const char* path_env = ::getenv("PATH");
    if (!path_env || !*path_env) {
        path_env = "/bin:/usr/bin:/apps";
    }
    std::string path_str(path_env);
    size_t start = 0;
    while (start <= path_str.size()) {
        size_t end = path_str.find(':', start);
        if (end == std::string::npos) {
            end = path_str.size();
        }
        std::string dir = path_str.substr(start, end - start);
        if (!dir.empty()) {
            std::string cand = dir + "/" + file;
            if (::stat(cand.c_str(), &st) == 0 && S_ISREG(st.st_mode)) {
                resolved = cand;
                return 0;
            }
        }
        start = end + 1;
    }
    return ENOENT;
}

static int parse_signal_arg(napi_env env, napi_value val) {
    napi_valuetype t = napi_undefined;
    if (napi_typeof(env, val, &t) != napi_ok || t == napi_undefined || t == napi_null) {
        return SIGTERM;
    }
    if (t == napi_number) {
        int32_t sig = SIGTERM;
        if (napi_get_value_int32(env, val, &sig) == napi_ok && sig > 0) {
            return sig;
        }
        return SIGTERM;
    }
    if (t == napi_string) {
        char buf[32];
        size_t len = 0;
        if (napi_get_value_string_utf8(env, val, buf, sizeof(buf), &len) == napi_ok) {
            std::string s(buf, len);
            if (s == "SIGKILL" || s == "KILL") return SIGKILL;
            if (s == "SIGINT" || s == "INT") return SIGINT;
            if (s == "SIGHUP" || s == "HUP") return SIGHUP;
            if (s == "SIGQUIT" || s == "QUIT") return SIGQUIT;
            if (s == "SIGTERM" || s == "TERM") return SIGTERM;
        }
    }
    return SIGTERM;
}

struct PtySession {
    napi_env env = nullptr;
    uv_loop_t* loop = nullptr;
    napi_ref self_ref = nullptr;

    pid_t pid = -1;
    int stdin_write_fd = -1;
    int stdout_read_fd = -1;
    uint16_t cols = 80;
    uint16_t rows = 24;
    std::string process_name;

    uv_poll_t stdout_poll {};
    uv_poll_t stdin_poll {};
    uv_async_t exit_async {};
    int open_handles = 0;

    bool stdout_poll_inited = false;
    bool stdout_poll_closing = false;
    bool stdin_poll_inited = false;
    bool stdin_poll_closing = false;
    bool exit_async_inited = false;
    bool exit_async_closing = false;

    bool paused = false;
    bool stdout_eof = false;
    bool reaped = false;
    bool exit_emitted = false;
    int exit_code = 0;
    int exit_signal = 0;

    std::deque<uint8_t> tx_queue;
    std::vector<napi_ref> data_listeners;
    std::vector<napi_ref> exit_listeners;

    static void on_handle_close(uv_handle_t* handle) {
        auto* self = static_cast<PtySession*>(handle->data);
        if (!self) {
            return;
        }
        self->open_handles--;
        if (self->open_handles <= 0) {
            for (napi_ref ref : self->data_listeners) {
                if (ref) {
                    napi_delete_reference(self->env, ref);
                }
            }
            self->data_listeners.clear();
            for (napi_ref ref : self->exit_listeners) {
                if (ref) {
                    napi_delete_reference(self->env, ref);
                }
            }
            self->exit_listeners.clear();
            if (self->self_ref) {
                napi_delete_reference(self->env, self->self_ref);
                self->self_ref = nullptr;
            }
            delete self;
        }
    }

    void close_stdout_poll() {
        if (stdout_poll_inited && !stdout_poll_closing) {
            stdout_poll_closing = true;
            uv_poll_stop(&stdout_poll);
            uv_close(reinterpret_cast<uv_handle_t*>(&stdout_poll), on_handle_close);
        }
        if (stdout_read_fd >= 0) {
            ::close(stdout_read_fd);
            stdout_read_fd = -1;
        }
    }

    void close_stdin_poll() {
        if (stdin_poll_inited && !stdin_poll_closing) {
            stdin_poll_closing = true;
            uv_poll_stop(&stdin_poll);
            uv_close(reinterpret_cast<uv_handle_t*>(&stdin_poll), on_handle_close);
        }
        if (stdin_write_fd >= 0) {
            ::close(stdin_write_fd);
            stdin_write_fd = -1;
        }
        tx_queue.clear();
    }

    void close_exit_async() {
        if (exit_async_inited && !exit_async_closing) {
            exit_async_closing = true;
            uv_close(reinterpret_cast<uv_handle_t*>(&exit_async), on_handle_close);
        }
    }

    void emit_data(const char* buf, size_t len) {
        if (len == 0 || data_listeners.empty()) {
            return;
        }
        napi_handle_scope scope = nullptr;
        if (napi_open_handle_scope(env, &scope) != napi_ok) {
            return;
        }
        napi_value global = nullptr;
        napi_get_global(env, &global);
        napi_value str = nullptr;
        if (napi_create_string_utf8(env, buf, len, &str) == napi_ok) {
            std::vector<napi_ref> snapshot = data_listeners;
            for (napi_ref ref : snapshot) {
                if (!ref) continue;
                napi_value fn = nullptr;
                if (napi_get_reference_value(env, ref, &fn) == napi_ok && fn) {
                    napi_value argv[1] = { str };
                    napi_value res = nullptr;
                    napi_call_function(env, global, fn, 1, argv, &res);
                    bool pending = false;
                    if (napi_is_exception_pending(env, &pending) == napi_ok && pending) {
                        napi_value exc = nullptr;
                        napi_get_and_clear_last_exception(env, &exc);
                    }
                }
            }
        }
        napi_close_handle_scope(env, scope);
    }

    void emit_exit() {
        if (exit_emitted) {
            return;
        }
        exit_emitted = true;

        napi_handle_scope scope = nullptr;
        if (napi_open_handle_scope(env, &scope) == napi_ok) {
            napi_value global = nullptr;
            napi_get_global(env, &global);

            napi_value ev_obj = nullptr;
            napi_create_object(env, &ev_obj);
            napi_value code_val = nullptr;
            napi_create_int32(env, exit_code, &code_val);
            napi_set_named_property(env, ev_obj, "exitCode", code_val);

            napi_value sig_val = nullptr;
            if (exit_signal > 0) {
                napi_create_int32(env, exit_signal, &sig_val);
            } else {
                napi_get_null(env, &sig_val);
            }
            napi_set_named_property(env, ev_obj, "signal", sig_val);

            std::vector<napi_ref> snapshot = exit_listeners;
            for (napi_ref ref : snapshot) {
                if (!ref) continue;
                napi_value fn = nullptr;
                if (napi_get_reference_value(env, ref, &fn) == napi_ok && fn) {
                    napi_value argv[1] = { ev_obj };
                    napi_value res = nullptr;
                    napi_call_function(env, global, fn, 1, argv, &res);
                    bool pending = false;
                    if (napi_is_exception_pending(env, &pending) == napi_ok && pending) {
                        napi_value exc = nullptr;
                        napi_get_and_clear_last_exception(env, &exc);
                    }
                }
            }
            napi_close_handle_scope(env, scope);
        }

        close_stdout_poll();
        close_stdin_poll();
        close_exit_async();
    }

    void drain_stdout() {
        if (stdout_read_fd < 0) {
            return;
        }
        char buf[8192];
        for (;;) {
            ssize_t n = ::read(stdout_read_fd, buf, sizeof(buf));
            if (n > 0) {
                emit_data(buf, static_cast<size_t>(n));
            } else if (n == 0) {
                stdout_eof = true;
                close_stdout_poll();
                break;
            } else {
                if (errno == EINTR) {
                    continue;
                }
                if (errno == EAGAIN || errno == EWOULDBLOCK) {
                    break;
                }
                stdout_eof = true;
                close_stdout_poll();
                break;
            }
        }
    }

    void maybe_finish_exit() {
        if (reaped && stdout_eof) {
            emit_exit();
        }
    }

    static void on_stdout_poll(uv_poll_t* handle, int status, int events) {
        auto* self = static_cast<PtySession*>(handle->data);
        if (!self) {
            return;
        }
        if (status < 0) {
            self->stdout_eof = true;
            self->close_stdout_poll();
            self->maybe_finish_exit();
            return;
        }
        if ((events & UV_READABLE) != 0 && !self->paused) {
            self->drain_stdout();
        }
        if ((events & UV_DISCONNECT) != 0 && !self->stdout_eof) {
            self->drain_stdout();
            if (!self->stdout_eof) {
                self->stdout_eof = true;
                self->close_stdout_poll();
            }
        }
        self->maybe_finish_exit();
    }

    void flush_stdin_queue() {
        if (stdin_write_fd < 0) {
            tx_queue.clear();
            return;
        }
        while (!tx_queue.empty()) {
            uint8_t tmp[4096];
            size_t count = tx_queue.size() < sizeof(tmp) ? tx_queue.size() : sizeof(tmp);
            for (size_t i = 0; i < count; ++i) {
                tmp[i] = tx_queue[i];
            }
            ssize_t written = ::write(stdin_write_fd, tmp, count);
            if (written > 0) {
                tx_queue.erase(tx_queue.begin(), tx_queue.begin() + written);
            } else if (written < 0 && errno == EINTR) {
                continue;
            } else if (written < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
                break;
            } else {
                tx_queue.clear();
                break;
            }
        }
        if (tx_queue.empty() && stdin_poll_inited && !stdin_poll_closing) {
            uv_poll_stop(&stdin_poll);
        }
    }

    static void on_stdin_poll(uv_poll_t* handle, int status, int events) {
        auto* self = static_cast<PtySession*>(handle->data);
        if (!self) {
            return;
        }
        if (status < 0 || (events & UV_DISCONNECT) != 0) {
            self->close_stdin_poll();
            return;
        }
        if ((events & UV_WRITABLE) != 0) {
            self->flush_stdin_queue();
        }
    }

    static void on_exit_async(uv_async_t* handle) {
        auto* self = static_cast<PtySession*>(handle->data);
        if (!self) {
            return;
        }
        self->reaped = true;
        if (!self->paused) {
            self->drain_stdout();
        }
        self->close_exit_async();
        self->maybe_finish_exit();
    }
};

static PtySession* unwrap_session(napi_env env, napi_callback_info info, size_t* argc, napi_value* argv, napi_value* this_arg) {
    if (napi_get_cb_info(env, info, argc, argv, this_arg, nullptr) != napi_ok) {
        return nullptr;
    }
    void* data = nullptr;
    if (napi_unwrap(env, *this_arg, &data) != napi_ok || !data) {
        return nullptr;
    }
    return static_cast<PtySession*>(data);
}

static napi_value js_write(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = { nullptr };
    napi_value this_arg = nullptr;
    PtySession* s = unwrap_session(env, info, &argc, argv, &this_arg);
    if (!s || s->stdin_write_fd < 0 || argc < 1) {
        napi_value undef = nullptr;
        napi_get_undefined(env, &undef);
        return undef;
    }

    std::vector<uint8_t> bytes;
    bool is_buf = false;
    if (napi_is_buffer(env, argv[0], &is_buf) == napi_ok && is_buf) {
        void* ptr = nullptr;
        size_t len = 0;
        if (napi_get_buffer_info(env, argv[0], &ptr, &len) == napi_ok && ptr && len > 0) {
            const auto* p = static_cast<const uint8_t*>(ptr);
            bytes.assign(p, p + len);
        }
    } else {
        size_t len = 0;
        if (napi_get_value_string_utf8(env, argv[0], nullptr, 0, &len) == napi_ok && len > 0) {
            bytes.resize(len + 1);
            size_t actual = 0;
            napi_get_value_string_utf8(env, argv[0], reinterpret_cast<char*>(bytes.data()), len + 1, &actual);
            bytes.resize(actual);
        }
    }

    if (!bytes.empty()) {
        size_t offset = 0;
        if (s->tx_queue.empty()) {
            while (offset < bytes.size()) {
                ssize_t n = ::write(s->stdin_write_fd, bytes.data() + offset, bytes.size() - offset);
                if (n > 0) {
                    offset += static_cast<size_t>(n);
                } else if (n < 0 && errno == EINTR) {
                    continue;
                } else {
                    break;
                }
            }
        }
        if (offset < bytes.size()) {
            s->tx_queue.insert(s->tx_queue.end(), bytes.begin() + static_cast<ptrdiff_t>(offset), bytes.end());
            if (s->stdin_poll_inited && !s->stdin_poll_closing) {
                uv_poll_start(&s->stdin_poll, UV_WRITABLE | UV_DISCONNECT, PtySession::on_stdin_poll);
            }
        }
    }

    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

static napi_value js_resize(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2] = { nullptr, nullptr };
    napi_value this_arg = nullptr;
    PtySession* s = unwrap_session(env, info, &argc, argv, &this_arg);
    if (!s || argc < 2) {
        napi_throw_type_error(env, nullptr, "Expected (cols, rows)");
        return nullptr;
    }
    int32_t cols = 80;
    int32_t rows = 24;
    if (napi_get_value_int32(env, argv[0], &cols) != napi_ok ||
        napi_get_value_int32(env, argv[1], &rows) != napi_ok ||
        cols <= 0 || rows <= 0 || cols > 65535 || rows > 65535) {
        napi_throw_range_error(env, nullptr, "Invalid PTY dimensions");
        return nullptr;
    }

    s->cols = static_cast<uint16_t>(cols);
    s->rows = static_cast<uint16_t>(rows);

    struct winsize ws {};
    ws.ws_col = s->cols;
    ws.ws_row = s->rows;
    ws.ws_xpixel = 0;
    ws.ws_ypixel = 0;
    if (s->stdin_write_fd >= 0) {
        (void)::ioctl(s->stdin_write_fd, TIOCSWINSZ, &ws);
    }

    napi_value cols_v = nullptr, rows_v = nullptr;
    napi_create_int32(env, cols, &cols_v);
    napi_create_int32(env, rows, &rows_v);
    napi_set_named_property(env, this_arg, "cols", cols_v);
    napi_set_named_property(env, this_arg, "rows", rows_v);

    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

static napi_value js_kill(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = { nullptr };
    napi_value this_arg = nullptr;
    PtySession* s = unwrap_session(env, info, &argc, argv, &this_arg);
    if (s && s->pid > 0 && !s->reaped) {
        int sig = (argc >= 1) ? parse_signal_arg(env, argv[0]) : SIGTERM;
        (void)::kill(s->pid, sig);
    }
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

static napi_value js_pause(napi_env env, napi_callback_info info) {
    size_t argc = 0;
    napi_value this_arg = nullptr;
    PtySession* s = unwrap_session(env, info, &argc, nullptr, &this_arg);
    if (s && !s->paused) {
        s->paused = true;
        if (s->stdout_poll_inited && !s->stdout_poll_closing) {
            uv_poll_stop(&s->stdout_poll);
        }
    }
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

static napi_value js_resume(napi_env env, napi_callback_info info) {
    size_t argc = 0;
    napi_value this_arg = nullptr;
    PtySession* s = unwrap_session(env, info, &argc, nullptr, &this_arg);
    if (s && s->paused) {
        s->paused = false;
        if (s->stdout_poll_inited && !s->stdout_poll_closing && !s->stdout_eof) {
            uv_poll_start(&s->stdout_poll, UV_READABLE | UV_DISCONNECT, PtySession::on_stdout_poll);
            s->drain_stdout();
            s->maybe_finish_exit();
        }
    }
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

static napi_value js_clear(napi_env env, napi_callback_info info) {
    (void)info;
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

struct ListenerDisposeCtx {
    PtySession* session = nullptr;
    bool is_exit = false;
    napi_ref fn_ref = nullptr;
};

static napi_value js_dispose_listener(napi_env env, napi_callback_info info) {
    void* data = nullptr;
    if (napi_get_cb_info(env, info, nullptr, nullptr, nullptr, &data) == napi_ok && data) {
        auto* ctx = static_cast<ListenerDisposeCtx*>(data);
        if (ctx->session && ctx->fn_ref) {
            auto& vec = ctx->is_exit ? ctx->session->exit_listeners : ctx->session->data_listeners;
            for (auto it = vec.begin(); it != vec.end(); ++it) {
                if (*it == ctx->fn_ref) {
                    vec.erase(it);
                    napi_delete_reference(env, ctx->fn_ref);
                    ctx->fn_ref = nullptr;
                    break;
                }
            }
        }
        ctx->session = nullptr;
    }
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

static void finalize_dispose_ctx(napi_env env, void* data, void* hint) {
    (void)env;
    (void)hint;
    delete static_cast<ListenerDisposeCtx*>(data);
}

static napi_value add_listener(napi_env env, napi_callback_info info, bool is_exit) {
    size_t argc = 1;
    napi_value argv[1] = { nullptr };
    napi_value this_arg = nullptr;
    PtySession* s = unwrap_session(env, info, &argc, argv, &this_arg);
    if (!s || argc < 1) {
        napi_throw_type_error(env, nullptr, "Expected callback function");
        return nullptr;
    }
    napi_valuetype t = napi_undefined;
    if (napi_typeof(env, argv[0], &t) != napi_ok || t != napi_function) {
        napi_throw_type_error(env, nullptr, "Listener must be a function");
        return nullptr;
    }

    napi_ref ref = nullptr;
    if (napi_create_reference(env, argv[0], 1, &ref) != napi_ok) {
        return nullptr;
    }
    if (is_exit) {
        s->exit_listeners.push_back(ref);
    } else {
        s->data_listeners.push_back(ref);
    }

    auto* ctx = new ListenerDisposeCtx { s, is_exit, ref };
    napi_value disp = nullptr;
    napi_create_object(env, &disp);
    napi_value disp_fn = nullptr;
    napi_create_function(env, "dispose", NAPI_AUTO_LENGTH, js_dispose_listener, ctx, &disp_fn);
    napi_set_named_property(env, disp, "dispose", disp_fn);
    napi_add_finalizer(env, disp, ctx, finalize_dispose_ctx, nullptr, nullptr);
    return disp;
}

static napi_value js_on_data(napi_env env, napi_callback_info info) {
    return add_listener(env, info, false);
}

static napi_value js_on_exit(napi_env env, napi_callback_info info) {
    return add_listener(env, info, true);
}

static std::string get_js_string(napi_env env, napi_value val) {
    size_t len = 0;
    if (napi_get_value_string_utf8(env, val, nullptr, 0, &len) != napi_ok) {
        return {};
    }
    std::string out(len + 1, '\0');
    size_t actual = 0;
    if (napi_get_value_string_utf8(env, val, out.data(), out.size(), &actual) != napi_ok) {
        return {};
    }
    out.resize(actual);
    return out;
}

static napi_value js_spawn(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value argv[3] = { nullptr, nullptr, nullptr };
    if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc < 1) {
        napi_throw_type_error(env, nullptr, "spawn(file, args, options) requires executable path");
        return nullptr;
    }

    std::string file = get_js_string(env, argv[0]);
    if (file.empty()) {
        napi_throw_type_error(env, nullptr, "Executable path must be a non-empty string");
        return nullptr;
    }

    std::vector<std::string> args_storage;
    args_storage.push_back(file);
    if (argc >= 2 && argv[1]) {
        bool is_arr = false;
        if (napi_is_array(env, argv[1], &is_arr) == napi_ok && is_arr) {
            uint32_t alen = 0;
            napi_get_array_length(env, argv[1], &alen);
            for (uint32_t i = 0; i < alen; ++i) {
                napi_value elem = nullptr;
                if (napi_get_element(env, argv[1], i, &elem) == napi_ok) {
                    napi_valuetype et = napi_undefined;
                    if (napi_typeof(env, elem, &et) == napi_ok && et == napi_string) {
                        args_storage.push_back(get_js_string(env, elem));
                    }
                }
            }
        }
    }

    uint16_t cols = 80;
    uint16_t rows = 24;
    std::string cwd;
    std::vector<std::string> env_storage;
    bool has_custom_env = false;

    if (argc >= 3 && argv[2]) {
        napi_valuetype ot = napi_undefined;
        if (napi_typeof(env, argv[2], &ot) == napi_ok && ot == napi_object) {
            napi_value v = nullptr;
            if (napi_get_named_property(env, argv[2], "cols", &v) == napi_ok) {
                int32_t c = 0;
                if (napi_get_value_int32(env, v, &c) == napi_ok && c > 0 && c <= 65535) {
                    cols = static_cast<uint16_t>(c);
                }
            }
            if (napi_get_named_property(env, argv[2], "rows", &v) == napi_ok) {
                int32_t r = 0;
                if (napi_get_value_int32(env, v, &r) == napi_ok && r > 0 && r <= 65535) {
                    rows = static_cast<uint16_t>(r);
                }
            }
            if (napi_get_named_property(env, argv[2], "cwd", &v) == napi_ok) {
                napi_valuetype ct = napi_undefined;
                if (napi_typeof(env, v, &ct) == napi_ok && ct == napi_string) {
                    cwd = get_js_string(env, v);
                }
            }
            if (napi_get_named_property(env, argv[2], "env", &v) == napi_ok) {
                napi_valuetype et = napi_undefined;
                if (napi_typeof(env, v, &et) == napi_ok && et == napi_object) {
                    has_custom_env = true;
                    napi_value keys = nullptr;
                    if (napi_get_property_names(env, v, &keys) == napi_ok) {
                        uint32_t klen = 0;
                        napi_get_array_length(env, keys, &klen);
                        for (uint32_t i = 0; i < klen; ++i) {
                            napi_value k = nullptr, val = nullptr;
                            if (napi_get_element(env, keys, i, &k) == napi_ok &&
                                napi_get_property(env, v, k, &val) == napi_ok) {
                                napi_valuetype vt = napi_undefined;
                                if (napi_typeof(env, val, &vt) == napi_ok && vt == napi_string) {
                                    std::string ks = get_js_string(env, k);
                                    std::string vs = get_js_string(env, val);
                                    if (ks != "COLUMNS" && ks != "LINES") {
                                        env_storage.push_back(ks + "=" + vs);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    if (!has_custom_env && environ) {
        for (char** ep = environ; *ep; ++ep) {
            std::string item(*ep);
            if (item.rfind("COLUMNS=", 0) != 0 && item.rfind("LINES=", 0) != 0) {
                env_storage.push_back(std::move(item));
            }
        }
    }
    env_storage.push_back("TERM=xterm-256color");
    env_storage.push_back("DINOFORGE_OS=1");
    env_storage.push_back("COLUMNS=" + std::to_string(cols));
    env_storage.push_back("LINES=" + std::to_string(rows));

    std::string resolved_path;
    int rerr = resolve_executable(file, resolved_path);
    if (rerr != 0) {
        std::string msg = "dinoforge-pty spawn failed to resolve '" + file + "': " + std::strerror(rerr);
        napi_throw_error(env, nullptr, msg.c_str());
        return nullptr;
    }

    int stdin_pipe[2] = { -1, -1 };
    int stdout_pipe[2] = { -1, -1 };
    if (::pipe2(stdin_pipe, O_CLOEXEC) != 0) {
        napi_throw_error(env, nullptr, "pipe2(stdin) failed");
        return nullptr;
    }
    if (::pipe2(stdout_pipe, O_CLOEXEC) != 0) {
        ::close(stdin_pipe[0]);
        ::close(stdin_pipe[1]);
        napi_throw_error(env, nullptr, "pipe2(stdout) failed");
        return nullptr;
    }

    (void)::fcntl(stdin_pipe[1], F_SETFL, O_NONBLOCK);
    (void)::fcntl(stdout_pipe[0], F_SETFL, O_NONBLOCK);

    posix_spawn_file_actions_t fa {};
    if (::posix_spawn_file_actions_init(&fa) != 0) {
        ::close(stdin_pipe[0]); ::close(stdin_pipe[1]);
        ::close(stdout_pipe[0]); ::close(stdout_pipe[1]);
        napi_throw_error(env, nullptr, "posix_spawn_file_actions_init failed");
        return nullptr;
    }
    (void)::posix_spawn_file_actions_adddup2(&fa, stdin_pipe[0], STDIN_FILENO);
    (void)::posix_spawn_file_actions_adddup2(&fa, stdout_pipe[1], STDOUT_FILENO);
    (void)::posix_spawn_file_actions_adddup2(&fa, stdout_pipe[1], STDERR_FILENO);

    std::vector<char*> c_argv;
    c_argv.reserve(args_storage.size() + 1);
    for (auto& a : args_storage) {
        c_argv.push_back(a.data());
    }
    c_argv.push_back(nullptr);

    std::vector<char*> c_envp;
    c_envp.reserve(env_storage.size() + 1);
    for (auto& e : env_storage) {
        c_envp.push_back(e.data());
    }
    c_envp.push_back(nullptr);

    pid_t child_pid = -1;
    int spawn_rc = 0;
    {
        std::lock_guard<std::mutex> lock(g_chdir_mutex);
        char saved_cwd[512] = {};
        bool restored = false;
        if (!cwd.empty()) {
            if (::getcwd(saved_cwd, sizeof(saved_cwd)) != nullptr) {
                restored = true;
            }
            if (::chdir(cwd.c_str()) != 0) {
                spawn_rc = errno;
            }
        }
        if (spawn_rc == 0) {
            spawn_rc = ::posix_spawn(&child_pid, resolved_path.c_str(), &fa, nullptr, c_argv.data(), c_envp.data());
        }
        if (!cwd.empty() && restored) {
            (void)::chdir(saved_cwd);
        }
    }

    ::posix_spawn_file_actions_destroy(&fa);
    ::close(stdin_pipe[0]);
    ::close(stdout_pipe[1]);

    if (spawn_rc != 0 || child_pid <= 0) {
        ::close(stdin_pipe[1]);
        ::close(stdout_pipe[0]);
        std::string msg = "posix_spawn(" + resolved_path + ") failed: " + std::strerror(spawn_rc ? spawn_rc : EIO);
        napi_throw_error(env, nullptr, msg.c_str());
        return nullptr;
    }

    uv_loop_t* loop = nullptr;
    if (napi_get_uv_event_loop(env, &loop) != napi_ok || !loop) {
        loop = uv_default_loop();
    }

    auto* session = new PtySession();
    session->env = env;
    session->loop = loop;
    session->pid = child_pid;
    session->stdin_write_fd = stdin_pipe[1];
    session->stdout_read_fd = stdout_pipe[0];
    session->cols = cols;
    session->rows = rows;
    size_t slash = resolved_path.rfind('/');
    session->process_name = (slash != std::string::npos) ? resolved_path.substr(slash + 1) : resolved_path;

    if (uv_poll_init(loop, &session->stdout_poll, session->stdout_read_fd) == 0) {
        session->stdout_poll.data = session;
        session->stdout_poll_inited = true;
        session->open_handles++;
    }
    if (uv_poll_init(loop, &session->stdin_poll, session->stdin_write_fd) == 0) {
        session->stdin_poll.data = session;
        session->stdin_poll_inited = true;
        session->open_handles++;
    }
    if (uv_async_init(loop, &session->exit_async, PtySession::on_exit_async) == 0) {
        session->exit_async.data = session;
        session->exit_async_inited = true;
        session->open_handles++;
    }

    napi_value obj = nullptr;
    napi_create_object(env, &obj);
    napi_wrap(env, obj, session, nullptr, nullptr, nullptr);
    napi_create_reference(env, obj, 1, &session->self_ref);

    napi_value v_pid = nullptr, v_cols = nullptr, v_rows = nullptr, v_proc = nullptr;
    napi_create_int32(env, static_cast<int32_t>(child_pid), &v_pid);
    napi_create_int32(env, static_cast<int32_t>(cols), &v_cols);
    napi_create_int32(env, static_cast<int32_t>(rows), &v_rows);
    napi_create_string_utf8(env, session->process_name.c_str(), session->process_name.size(), &v_proc);
    napi_set_named_property(env, obj, "pid", v_pid);
    napi_set_named_property(env, obj, "cols", v_cols);
    napi_set_named_property(env, obj, "rows", v_rows);
    napi_set_named_property(env, obj, "process", v_proc);

    napi_property_descriptor methods[] = {
        { "write", nullptr, js_write, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "resize", nullptr, js_resize, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "kill", nullptr, js_kill, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "pause", nullptr, js_pause, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "resume", nullptr, js_resume, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "clear", nullptr, js_clear, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "onData", nullptr, js_on_data, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "onExit", nullptr, js_on_exit, nullptr, nullptr, nullptr, napi_default, nullptr },
    };
    napi_define_properties(env, obj, sizeof(methods) / sizeof(methods[0]), methods);

    if (session->stdout_poll_inited) {
        uv_poll_start(&session->stdout_poll, UV_READABLE | UV_DISCONNECT, PtySession::on_stdout_poll);
    }

    std::thread([session, child_pid]() {
        int status = 0;
        pid_t rc = -1;
        do {
            rc = ::waitpid(child_pid, &status, 0);
        } while (rc == -1 && errno == EINTR);

        if (rc == child_pid) {
            if (WIFEXITED(status)) {
                session->exit_code = WEXITSTATUS(status);
                session->exit_signal = 0;
            } else if (WIFSIGNALED(status)) {
                session->exit_signal = WTERMSIG(status);
                session->exit_code = 128 + session->exit_signal;
            } else {
                session->exit_code = 0;
                session->exit_signal = 0;
            }
        } else {
            session->exit_code = 0;
            session->exit_signal = 0;
        }
        uv_async_send(&session->exit_async);
    }).detach();

    return obj;
}

static napi_value Init(napi_env env, napi_value exports) {
    napi_property_descriptor descs[] = {
        { "spawn", nullptr, js_spawn, nullptr, nullptr, nullptr, napi_default, nullptr },
    };
    if (napi_define_properties(env, exports, sizeof(descs) / sizeof(descs[0]), descs) != napi_ok) {
        return nullptr;
    }
    return exports;
}

}  // namespace

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
