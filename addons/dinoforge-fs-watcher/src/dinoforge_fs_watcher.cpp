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
#include <dirent.h>
#include <map>
#include <string>
#include <sys/stat.h>
#include <unistd.h>
#include <vector>

namespace {

struct FileFingerprint {
    uint64_t ino = 0;
    uint64_t size = 0;
    int64_t mtime_sec = 0;
    int64_t mtime_nsec = 0;
    uint32_t mode = 0;

    bool operator==(const FileFingerprint& o) const {
        return ino == o.ino &&
               size == o.size &&
               mtime_sec == o.mtime_sec &&
               mtime_nsec == o.mtime_nsec &&
               mode == o.mode;
    }
    bool operator!=(const FileFingerprint& o) const { return !(*this == o); }
};

struct FsEvent {
    std::string path;
    std::string type;  // "create" | "update" | "delete"
};

static std::string normalize_path(const std::string& p) {
    if (p.empty()) return "/";
    std::string out;
    out.reserve(p.size());
    bool prev_slash = false;
    for (char ch : p) {
        if (ch == '/') {
            if (!prev_slash) {
                out.push_back('/');
            }
            prev_slash = true;
        } else {
            out.push_back(ch);
            prev_slash = false;
        }
    }
    while (out.size() > 1 && out.back() == '/') {
        out.pop_back();
    }
    return out;
}

static bool match_ignore(const std::string& full_path,
                         const std::string& base_name,
                         const std::vector<std::string>& ignores) {
    for (const auto& ig : ignores) {
        if (ig.empty()) continue;
        if (base_name == ig || full_path == ig) return true;
        if (ig.front() == '.' && ig.find('/') == std::string::npos &&
            base_name.size() >= ig.size() &&
            base_name.compare(base_name.size() - ig.size(), ig.size(), ig) == 0 &&
            (ig == ".swp" || ig == ".tmp")) {
            return true;
        }
        std::string seg = "/" + ig;
        if (full_path.size() >= seg.size() &&
            full_path.compare(full_path.size() - seg.size(), seg.size(), seg) == 0) {
            return true;
        }
        std::string mid = "/" + ig + "/";
        if (full_path.find(mid) != std::string::npos) {
            return true;
        }
        if (full_path.rfind(ig + "/", 0) == 0) {
            return true;
        }
    }
    return false;
}

static void walk_tree(const std::string& path,
                      const std::vector<std::string>& ignores,
                      std::map<std::string, FileFingerprint>& out,
                      int depth) {
    if (depth > 32) return;
    struct stat st {};
    if (::lstat(path.c_str(), &st) != 0) {
        return;
    }

    FileFingerprint fp {};
    fp.ino = static_cast<uint64_t>(st.st_ino);
    fp.size = static_cast<uint64_t>(st.st_size);
    fp.mtime_sec = static_cast<int64_t>(st.st_mtim.tv_sec);
    fp.mtime_nsec = static_cast<int64_t>(st.st_mtim.tv_nsec);
    fp.mode = static_cast<uint32_t>(st.st_mode);

    out[path] = fp;

    if (!S_ISDIR(st.st_mode)) {
        return;
    }

    DIR* dir = ::opendir(path.c_str());
    if (!dir) {
        return;
    }
    struct dirent* ent = nullptr;
    while ((ent = ::readdir(dir)) != nullptr) {
        const char* name = ent->d_name;
        if (!name || std::strcmp(name, ".") == 0 || std::strcmp(name, "..") == 0) {
            continue;
        }
        std::string bname(name);
        std::string child = (path == "/") ? ("/" + bname) : (path + "/" + bname);
        if (match_ignore(child, bname, ignores)) {
            continue;
        }
        walk_tree(child, ignores, out, depth + 1);
    }
    ::closedir(dir);
}

static std::map<std::string, FileFingerprint> take_snapshot(
    const std::string& root,
    const std::vector<std::string>& ignores) {
    std::map<std::string, FileFingerprint> snap;
    std::string norm = normalize_path(root);
    walk_tree(norm, ignores, snap, 0);
    return snap;
}

static std::vector<FsEvent> diff_snapshots(
    const std::map<std::string, FileFingerprint>& prev,
    const std::map<std::string, FileFingerprint>& next) {
    std::vector<FsEvent> events;
    for (const auto& [path, fp] : next) {
        auto it = prev.find(path);
        if (it == prev.end()) {
            events.push_back({ path, "create" });
        } else if (it->second != fp) {
            events.push_back({ path, "update" });
        }
    }
    for (const auto& [path, fp] : prev) {
        (void)fp;
        if (next.find(path) == next.end()) {
            events.push_back({ path, "delete" });
        }
    }
    return events;
}

struct WatchSession {
    napi_env env = nullptr;
    uv_loop_t* loop = nullptr;
    std::string root;
    std::vector<std::string> ignores;
    uint64_t debounce_ms = 50;

    std::map<std::string, FileFingerprint> tracked;
    std::map<std::string, std::pair<std::string, uint64_t>> pending;

    uv_timer_t timer {};
    uv_async_t wakeup_async {};
    int open_handles = 0;
    bool timer_inited = false;
    bool timer_closing = false;
    bool async_inited = false;
    bool async_closing = false;
    bool closed = false;

    napi_ref callback_ref = nullptr;
    napi_ref self_ref = nullptr;
    napi_deferred unsubscribe_deferred = nullptr;

    static void on_handle_close(uv_handle_t* handle) {
        auto* self = static_cast<WatchSession*>(handle->data);
        if (!self) return;
        self->open_handles--;
        if (self->open_handles <= 0) {
            if (self->unsubscribe_deferred) {
                napi_handle_scope scope = nullptr;
                if (napi_open_handle_scope(self->env, &scope) == napi_ok) {
                    napi_value undef = nullptr;
                    napi_get_undefined(self->env, &undef);
                    napi_resolve_deferred(self->env, self->unsubscribe_deferred, undef);
                    napi_close_handle_scope(self->env, scope);
                }
                self->unsubscribe_deferred = nullptr;
            }
            if (self->callback_ref) {
                napi_delete_reference(self->env, self->callback_ref);
                self->callback_ref = nullptr;
            }
            if (self->self_ref) {
                napi_delete_reference(self->env, self->self_ref);
                self->self_ref = nullptr;
            }
            delete self;
        }
    }

    void close_handles() {
        if (closed) return;
        closed = true;
        if (timer_inited && !timer_closing) {
            timer_closing = true;
            uv_timer_stop(&timer);
            uv_close(reinterpret_cast<uv_handle_t*>(&timer), on_handle_close);
        }
        if (async_inited && !async_closing) {
            async_closing = true;
            uv_close(reinterpret_cast<uv_handle_t*>(&wakeup_async), on_handle_close);
        }
    }

    void queue_event(const std::string& path, const std::string& kind, uint64_t now_ms) {
        auto it = pending.find(path);
        if (it == pending.end()) {
            pending[path] = { kind, now_ms };
            return;
        }
        const std::string& prev = it->second.first;
        if (prev == "create" && kind == "update") {
            it->second.second = now_ms;
        } else if (prev == "create" && kind == "delete") {
            pending.erase(it);
        } else if (prev == "delete" && kind == "create") {
            it->second = { "update", now_ms };
        } else {
            it->second = { kind, now_ms };
        }
    }

    void poll_once() {
        if (closed) return;
        uint64_t now_ms = uv_hrtime() / 1000000ULL;
        auto next = take_snapshot(root, ignores);
        auto diffs = diff_snapshots(tracked, next);
        tracked = std::move(next);

        for (const auto& ev : diffs) {
            queue_event(ev.path, ev.type, now_ms);
        }

        std::vector<FsEvent> ready;
        for (auto it = pending.begin(); it != pending.end();) {
            if (now_ms >= it->second.second && (now_ms - it->second.second) >= debounce_ms) {
                ready.push_back({ it->first, it->second.first });
                it = pending.erase(it);
            } else {
                ++it;
            }
        }

        if (ready.empty() || !callback_ref) {
            return;
        }

        napi_handle_scope scope = nullptr;
        if (napi_open_handle_scope(env, &scope) != napi_ok) {
            return;
        }
        napi_value cb = nullptr;
        if (napi_get_reference_value(env, callback_ref, &cb) == napi_ok && cb) {
            napi_value arr = nullptr;
            napi_create_array_with_length(env, ready.size(), &arr);
            for (size_t i = 0; i < ready.size(); ++i) {
                napi_value item = nullptr;
                napi_create_object(env, &item);
                napi_value p_val = nullptr, t_val = nullptr;
                napi_create_string_utf8(env, ready[i].path.c_str(), ready[i].path.size(), &p_val);
                napi_create_string_utf8(env, ready[i].type.c_str(), ready[i].type.size(), &t_val);
                napi_set_named_property(env, item, "path", p_val);
                napi_set_named_property(env, item, "type", t_val);
                napi_set_element(env, arr, static_cast<uint32_t>(i), item);
            }

            napi_value global = nullptr, null_err = nullptr, res = nullptr;
            napi_get_global(env, &global);
            napi_get_null(env, &null_err);
            napi_value argv[2] = { null_err, arr };
            napi_call_function(env, global, cb, 2, argv, &res);
            bool exc_pending = false;
            if (napi_is_exception_pending(env, &exc_pending) == napi_ok && exc_pending) {
                napi_value exc = nullptr;
                napi_get_and_clear_last_exception(env, &exc);
            }
        }
        napi_close_handle_scope(env, scope);
    }

    static void on_timer(uv_timer_t* handle) {
        auto* self = static_cast<WatchSession*>(handle->data);
        if (self) self->poll_once();
    }

    static void on_async(uv_async_t* handle) {
        auto* self = static_cast<WatchSession*>(handle->data);
        if (self) self->poll_once();
    }
};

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

static void parse_options(napi_env env,
                          napi_value opts,
                          std::vector<std::string>& ignores,
                          uint64_t& debounce_ms) {
    ignores = { ".git", "target", "node_modules", ".swp", ".tmp" };
    debounce_ms = 25;
    if (!opts) return;
    napi_valuetype ot = napi_undefined;
    if (napi_typeof(env, opts, &ot) != napi_ok || ot != napi_object) return;

    napi_value deb_val = nullptr;
    if (napi_get_named_property(env, opts, "debounceMs", &deb_val) == napi_ok) {
        int64_t d = 0;
        if (napi_get_value_int64(env, deb_val, &d) == napi_ok && d >= 0 && d <= 5000) {
            debounce_ms = static_cast<uint64_t>(d);
        }
    }

    napi_value ig_val = nullptr;
    if (napi_get_named_property(env, opts, "ignore", &ig_val) == napi_ok) {
        bool is_arr = false;
        if (napi_is_array(env, ig_val, &is_arr) == napi_ok && is_arr) {
            uint32_t len = 0;
            napi_get_array_length(env, ig_val, &len);
            for (uint32_t i = 0; i < len; ++i) {
                napi_value elem = nullptr;
                if (napi_get_element(env, ig_val, i, &elem) == napi_ok) {
                    napi_valuetype et = napi_undefined;
                    if (napi_typeof(env, elem, &et) == napi_ok && et == napi_string) {
                        std::string s = get_js_string(env, elem);
                        if (!s.empty()) ignores.push_back(std::move(s));
                    }
                }
            }
        }
    }
}

static napi_value js_unsubscribe(napi_env env, napi_callback_info info) {
    napi_value this_arg = nullptr;
    if (napi_get_cb_info(env, info, nullptr, nullptr, &this_arg, nullptr) != napi_ok) {
        return nullptr;
    }
    void* data = nullptr;
    WatchSession* session = nullptr;
    if (napi_unwrap(env, this_arg, &data) == napi_ok) {
        session = static_cast<WatchSession*>(data);
    }

    napi_deferred deferred = nullptr;
    napi_value promise = nullptr;
    napi_create_promise(env, &deferred, &promise);

    if (!session || session->closed || session->open_handles <= 0) {
        napi_value undef = nullptr;
        napi_get_undefined(env, &undef);
        napi_resolve_deferred(env, deferred, undef);
        return promise;
    }

    session->unsubscribe_deferred = deferred;
    session->close_handles();
    return promise;
}

static napi_value js_trigger_scan(napi_env env, napi_callback_info info) {
    napi_value this_arg = nullptr;
    if (napi_get_cb_info(env, info, nullptr, nullptr, &this_arg, nullptr) == napi_ok) {
        void* data = nullptr;
        if (napi_unwrap(env, this_arg, &data) == napi_ok && data) {
            auto* session = static_cast<WatchSession*>(data);
            if (!session->closed && session->async_inited && !session->async_closing) {
                uv_async_send(&session->wakeup_async);
            }
        }
    }
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

static napi_value js_subscribe(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value argv[3] = { nullptr, nullptr, nullptr };
    if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc < 2) {
        napi_throw_type_error(env, nullptr, "subscribe(dir, callback, options) requires dir and callback");
        return nullptr;
    }

    std::string dir = normalize_path(get_js_string(env, argv[0]));
    napi_valuetype cb_type = napi_undefined;
    if (dir.empty() || napi_typeof(env, argv[1], &cb_type) != napi_ok || cb_type != napi_function) {
        napi_throw_type_error(env, nullptr, "Invalid dir or callback");
        return nullptr;
    }

    struct stat st {};
    if (::stat(dir.c_str(), &st) != 0) {
        napi_deferred deferred = nullptr;
        napi_value promise = nullptr;
        napi_create_promise(env, &deferred, &promise);
        napi_value msg = nullptr, err = nullptr;
        std::string err_str = "Watch path does not exist: " + dir;
        napi_create_string_utf8(env, err_str.c_str(), err_str.size(), &msg);
        napi_create_error(env, nullptr, msg, &err);
        napi_reject_deferred(env, deferred, err);
        return promise;
    }

    uv_loop_t* loop = nullptr;
    if (napi_get_uv_event_loop(env, &loop) != napi_ok || !loop) {
        loop = uv_default_loop();
    }

    auto* session = new WatchSession();
    session->env = env;
    session->loop = loop;
    session->root = dir;
    parse_options(env, (argc >= 3) ? argv[2] : nullptr, session->ignores, session->debounce_ms);
    session->tracked = take_snapshot(session->root, session->ignores);

    napi_create_reference(env, argv[1], 1, &session->callback_ref);

    if (uv_timer_init(loop, &session->timer) == 0) {
        session->timer.data = session;
        session->timer_inited = true;
        session->open_handles++;
    }
    if (uv_async_init(loop, &session->wakeup_async, WatchSession::on_async) == 0) {
        session->wakeup_async.data = session;
        session->async_inited = true;
        session->open_handles++;
    }

    uint64_t poll_interval = (session->debounce_ms >= 20 && session->debounce_ms <= 250)
        ? session->debounce_ms
        : 40;
    if (session->timer_inited) {
        uv_timer_start(&session->timer, WatchSession::on_timer, poll_interval, poll_interval);
    }

    napi_value sub = nullptr;
    napi_create_object(env, &sub);
    napi_wrap(env, sub, session, nullptr, nullptr, nullptr);
    napi_create_reference(env, sub, 1, &session->self_ref);

    napi_property_descriptor props[] = {
        { "unsubscribe", nullptr, js_unsubscribe, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "triggerScan", nullptr, js_trigger_scan, nullptr, nullptr, nullptr, napi_default, nullptr },
    };
    napi_define_properties(env, sub, sizeof(props) / sizeof(props[0]), props);

    napi_deferred deferred = nullptr;
    napi_value promise = nullptr;
    napi_create_promise(env, &deferred, &promise);
    napi_resolve_deferred(env, deferred, sub);
    return promise;
}

static napi_value js_write_snapshot(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value argv[3] = { nullptr, nullptr, nullptr };
    if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc < 2) {
        napi_throw_type_error(env, nullptr, "writeSnapshot(dir, snapshotPath, options) requires dir and snapshotPath");
        return nullptr;
    }

    std::string dir = normalize_path(get_js_string(env, argv[0]));
    std::string snap_path = get_js_string(env, argv[1]);
    std::vector<std::string> ignores;
    uint64_t debounce_ms = 25;
    parse_options(env, (argc >= 3) ? argv[2] : nullptr, ignores, debounce_ms);

    auto snap = take_snapshot(dir, ignores);
    FILE* f = std::fopen(snap_path.c_str(), "wb");
    if (f) {
        for (const auto& [p, fp] : snap) {
            std::fprintf(f, "%llu\t%llu\t%lld\t%lld\t%u\t%s\n",
                         static_cast<unsigned long long>(fp.ino),
                         static_cast<unsigned long long>(fp.size),
                         static_cast<long long>(fp.mtime_sec),
                         static_cast<long long>(fp.mtime_nsec),
                         fp.mode,
                         p.c_str());
        }
        std::fclose(f);
    }

    napi_deferred deferred = nullptr;
    napi_value promise = nullptr;
    napi_create_promise(env, &deferred, &promise);
    napi_value res = nullptr;
    napi_create_string_utf8(env, snap_path.c_str(), snap_path.size(), &res);
    napi_resolve_deferred(env, deferred, res);
    return promise;
}

static napi_value js_get_events_since(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value argv[3] = { nullptr, nullptr, nullptr };
    if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc < 2) {
        napi_throw_type_error(env, nullptr, "getEventsSince(dir, snapshotPath, options) requires dir and snapshotPath");
        return nullptr;
    }

    std::string dir = normalize_path(get_js_string(env, argv[0]));
    std::string snap_path = get_js_string(env, argv[1]);
    std::vector<std::string> ignores;
    uint64_t debounce_ms = 25;
    parse_options(env, (argc >= 3) ? argv[2] : nullptr, ignores, debounce_ms);

    std::map<std::string, FileFingerprint> prev;
    FILE* f = std::fopen(snap_path.c_str(), "rb");
    if (f) {
        char line[1024];
        while (std::fgets(line, sizeof(line), f)) {
            unsigned long long ino = 0, sz = 0;
            long long msec = 0, mnsec = 0;
            unsigned int mode = 0;
            char pbuf[512] = {};
            if (std::sscanf(line, "%llu\t%llu\t%lld\t%lld\t%u\t%511[^\n]",
                            &ino, &sz, &msec, &mnsec, &mode, pbuf) == 6) {
                FileFingerprint fp {};
                fp.ino = ino;
                fp.size = sz;
                fp.mtime_sec = msec;
                fp.mtime_nsec = mnsec;
                fp.mode = mode;
                prev[pbuf] = fp;
            }
        }
        std::fclose(f);
    }

    auto next = take_snapshot(dir, ignores);
    auto events = diff_snapshots(prev, next);

    napi_value arr = nullptr;
    napi_create_array_with_length(env, events.size(), &arr);
    for (size_t i = 0; i < events.size(); ++i) {
        napi_value item = nullptr;
        napi_create_object(env, &item);
        napi_value p_val = nullptr, t_val = nullptr;
        napi_create_string_utf8(env, events[i].path.c_str(), events[i].path.size(), &p_val);
        napi_create_string_utf8(env, events[i].type.c_str(), events[i].type.size(), &t_val);
        napi_set_named_property(env, item, "path", p_val);
        napi_set_named_property(env, item, "type", t_val);
        napi_set_element(env, arr, static_cast<uint32_t>(i), item);
    }

    napi_deferred deferred = nullptr;
    napi_value promise = nullptr;
    napi_create_promise(env, &deferred, &promise);
    napi_resolve_deferred(env, deferred, arr);
    return promise;
}

static napi_value Init(napi_env env, napi_value exports) {
    napi_property_descriptor descs[] = {
        { "subscribe", nullptr, js_subscribe, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "writeSnapshot", nullptr, js_write_snapshot, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "getEventsSince", nullptr, js_get_events_since, nullptr, nullptr, nullptr, napi_default, nullptr },
    };
    if (napi_define_properties(env, exports, sizeof(descs) / sizeof(descs[0]), descs) != napi_ok) {
        return nullptr;
    }
    return exports;
}

}  // namespace

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
