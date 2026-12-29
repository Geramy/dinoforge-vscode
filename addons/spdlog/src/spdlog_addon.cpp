#define NAPI_VERSION 8
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif

#include <node_api.h>

#include <cerrno>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <ctime>
#include <mutex>
#include <string>
#include <sys/stat.h>
#include <sys/time.h>

namespace {

enum SpdLogLevel : int32_t {
    LEVEL_TRACE = 0,
    LEVEL_DEBUG = 1,
    LEVEL_INFO = 2,
    LEVEL_WARN = 3,
    LEVEL_ERROR = 4,
    LEVEL_CRITICAL = 5,
    LEVEL_OFF = 6,
};

std::mutex g_global_mutex;
int32_t g_flush_on = LEVEL_TRACE;

static const char* level_name(int32_t lvl) {
    switch (lvl) {
        case LEVEL_TRACE: return "trace";
        case LEVEL_DEBUG: return "debug";
        case LEVEL_INFO: return "info";
        case LEVEL_WARN: return "warning";
        case LEVEL_ERROR: return "error";
        case LEVEL_CRITICAL: return "critical";
        default: return "off";
    }
}

static void ensure_parent_dir(const std::string& filepath) {
    size_t pos = filepath.rfind('/');
    if (pos == std::string::npos || pos == 0) {
        return;
    }
    std::string dir = filepath.substr(0, pos);
    std::string cur;
    for (size_t i = 0; i < dir.size(); ++i) {
        cur.push_back(dir[i]);
        if (dir[i] == '/' || i + 1 == dir.size()) {
            if (!cur.empty() && cur != "/") {
                (void)::mkdir(cur.c_str(), 0755);
            }
        }
    }
}

struct LoggerHandle {
    std::mutex mu;
    std::string name;
    std::string filepath;
    uint64_t max_file_size = 5 * 1024 * 1024;
    uint32_t max_files = 1;
    int32_t level = LEVEL_INFO;
    bool use_formatter = true;
    std::string pattern = "%Y-%m-%d %H:%M:%S.%e [%l] %v";
    FILE* fp = nullptr;
    uint64_t current_size = 0;
    bool dropped = false;

    ~LoggerHandle() {
        std::lock_guard<std::mutex> lock(mu);
        if (fp) {
            std::fflush(fp);
            std::fclose(fp);
            fp = nullptr;
        }
    }

    bool open_locked() {
        if (dropped) return false;
        if (fp) return true;
        ensure_parent_dir(filepath);
        fp = std::fopen(filepath.c_str(), "ab");
        if (!fp) return false;
        struct stat st {};
        if (::stat(filepath.c_str(), &st) == 0 && st.st_size >= 0) {
            current_size = static_cast<uint64_t>(st.st_size);
        } else {
            current_size = 0;
        }
        return true;
    }

    void rotate_locked() {
        if (fp) {
            std::fflush(fp);
            std::fclose(fp);
            fp = nullptr;
        }
        if (max_files > 1) {
            for (uint32_t i = max_files - 1; i >= 1; --i) {
                std::string src = (i == 1) ? filepath : (filepath + "." + std::to_string(i - 1));
                std::string dst = filepath + "." + std::to_string(i);
                (void)::rename(src.c_str(), dst.c_str());
                if (i == 1) break;
            }
        } else {
            FILE* trunc = std::fopen(filepath.c_str(), "wb");
            if (trunc) std::fclose(trunc);
        }
        current_size = 0;
        (void)open_locked();
    }

    void write_line(int32_t lvl, const std::string& msg) {
        std::lock_guard<std::mutex> lock(mu);
        if (dropped || lvl < level || level >= LEVEL_OFF) {
            return;
        }
        if (!open_locked()) {
            return;
        }

        std::string line;
        if (use_formatter) {
            struct timeval tv {};
            ::gettimeofday(&tv, nullptr);
            struct tm tm_val {};
            time_t sec = tv.tv_sec;
            ::gmtime_r(&sec, &tm_val);
            char ts[64];
            std::snprintf(ts, sizeof(ts), "%04d-%02d-%02d %02d:%02d:%02d.%03ld",
                          tm_val.tm_year + 1900,
                          tm_val.tm_mon + 1,
                          tm_val.tm_mday,
                          tm_val.tm_hour,
                          tm_val.tm_min,
                          tm_val.tm_sec,
                          static_cast<long>(tv.tv_usec / 1000));
            line = std::string(ts) + " [" + level_name(lvl) + "] [" + name + "] " + msg + "\n";
        } else {
            line = msg + "\n";
        }

        if (max_file_size > 0 && current_size + line.size() > max_file_size) {
            rotate_locked();
        }

        if (fp) {
            size_t wrote = std::fwrite(line.data(), 1, line.size(), fp);
            current_size += wrote;
            int32_t flush_lvl = LEVEL_TRACE;
            {
                std::lock_guard<std::mutex> gl(g_global_mutex);
                flush_lvl = g_flush_on;
            }
            if (lvl >= flush_lvl) {
                std::fflush(fp);
            }
        }
    }

    void flush() {
        std::lock_guard<std::mutex> lock(mu);
        if (fp) {
            std::fflush(fp);
        }
    }

    void drop() {
        std::lock_guard<std::mutex> lock(mu);
        dropped = true;
        if (fp) {
            std::fflush(fp);
            std::fclose(fp);
            fp = nullptr;
        }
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

static void finalize_logger(napi_env env, void* data, void* hint) {
    (void)env;
    (void)hint;
    delete static_cast<LoggerHandle*>(data);
}

static LoggerHandle* unwrap_logger(napi_env env, napi_callback_info info, size_t* argc, napi_value* argv) {
    napi_value this_arg = nullptr;
    if (napi_get_cb_info(env, info, argc, argv, &this_arg, nullptr) != napi_ok) {
        return nullptr;
    }
    void* data = nullptr;
    if (napi_unwrap(env, this_arg, &data) != napi_ok) {
        return nullptr;
    }
    return static_cast<LoggerHandle*>(data);
}

static napi_value log_at_level(napi_env env, napi_callback_info info, int32_t lvl) {
    size_t argc = 1;
    napi_value argv[1] = { nullptr };
    LoggerHandle* h = unwrap_logger(env, info, &argc, argv);
    if (h && argc >= 1 && argv[0]) {
        std::string msg = get_js_string(env, argv[0]);
        h->write_line(lvl, msg);
    }
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

static napi_value js_trace(napi_env env, napi_callback_info info) { return log_at_level(env, info, LEVEL_TRACE); }
static napi_value js_debug(napi_env env, napi_callback_info info) { return log_at_level(env, info, LEVEL_DEBUG); }
static napi_value js_info(napi_env env, napi_callback_info info) { return log_at_level(env, info, LEVEL_INFO); }
static napi_value js_warn(napi_env env, napi_callback_info info) { return log_at_level(env, info, LEVEL_WARN); }
static napi_value js_error(napi_env env, napi_callback_info info) { return log_at_level(env, info, LEVEL_ERROR); }
static napi_value js_critical(napi_env env, napi_callback_info info) { return log_at_level(env, info, LEVEL_CRITICAL); }

static napi_value js_set_level(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = { nullptr };
    LoggerHandle* h = unwrap_logger(env, info, &argc, argv);
    if (h && argc >= 1) {
        int32_t lvl = LEVEL_INFO;
        if (napi_get_value_int32(env, argv[0], &lvl) == napi_ok) {
            std::lock_guard<std::mutex> lock(h->mu);
            h->level = lvl;
        }
    }
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

static napi_value js_get_level(napi_env env, napi_callback_info info) {
    size_t argc = 0;
    LoggerHandle* h = unwrap_logger(env, info, &argc, nullptr);
    int32_t lvl = LEVEL_INFO;
    if (h) {
        std::lock_guard<std::mutex> lock(h->mu);
        lvl = h->level;
    }
    napi_value v = nullptr;
    napi_create_int32(env, lvl, &v);
    return v;
}

static napi_value js_clear_formatters(napi_env env, napi_callback_info info) {
    size_t argc = 0;
    LoggerHandle* h = unwrap_logger(env, info, &argc, nullptr);
    if (h) {
        std::lock_guard<std::mutex> lock(h->mu);
        h->use_formatter = false;
    }
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

static napi_value js_set_pattern(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = { nullptr };
    LoggerHandle* h = unwrap_logger(env, info, &argc, argv);
    if (h && argc >= 1 && argv[0]) {
        std::string pat = get_js_string(env, argv[0]);
        std::lock_guard<std::mutex> lock(h->mu);
        h->use_formatter = true;
        h->pattern = std::move(pat);
    }
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

static napi_value js_flush(napi_env env, napi_callback_info info) {
    size_t argc = 0;
    LoggerHandle* h = unwrap_logger(env, info, &argc, nullptr);
    if (h) {
        h->flush();
    }
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

static napi_value js_drop(napi_env env, napi_callback_info info) {
    size_t argc = 0;
    LoggerHandle* h = unwrap_logger(env, info, &argc, nullptr);
    if (h) {
        h->drop();
    }
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

static napi_value build_logger_object(napi_env env,
                                      const std::string& name,
                                      const std::string& filepath,
                                      uint64_t max_file_size,
                                      uint32_t max_files) {
    auto* h = new LoggerHandle();
    h->name = name;
    h->filepath = filepath;
    h->max_file_size = max_file_size > 0 ? max_file_size : (5ULL * 1024ULL * 1024ULL);
    h->max_files = max_files > 0 ? max_files : 1U;
    {
        std::lock_guard<std::mutex> lock(h->mu);
        if (!h->open_locked()) {
            std::string err = "spdlog failed to open log file '" + filepath + "': " + std::strerror(errno);
            delete h;
            napi_throw_error(env, nullptr, err.c_str());
            return nullptr;
        }
    }

    napi_value obj = nullptr;
    napi_create_object(env, &obj);
    napi_wrap(env, obj, h, finalize_logger, nullptr, nullptr);

    napi_property_descriptor methods[] = {
        { "trace", nullptr, js_trace, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "debug", nullptr, js_debug, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "info", nullptr, js_info, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "warn", nullptr, js_warn, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "error", nullptr, js_error, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "critical", nullptr, js_critical, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "setLevel", nullptr, js_set_level, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "getLevel", nullptr, js_get_level, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "clearFormatters", nullptr, js_clear_formatters, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "setPattern", nullptr, js_set_pattern, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "flush", nullptr, js_flush, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "drop", nullptr, js_drop, nullptr, nullptr, nullptr, napi_default, nullptr },
    };
    napi_define_properties(env, obj, sizeof(methods) / sizeof(methods[0]), methods);
    return obj;
}

static napi_value js_set_flush_on(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = { nullptr };
    if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) == napi_ok && argc >= 1) {
        int32_t lvl = LEVEL_TRACE;
        if (napi_get_value_int32(env, argv[0], &lvl) == napi_ok) {
            std::lock_guard<std::mutex> lock(g_global_mutex);
            g_flush_on = lvl;
        }
    }
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

static napi_value js_create_rotating_logger(napi_env env, napi_callback_info info) {
    size_t argc = 4;
    napi_value argv[4] = { nullptr, nullptr, nullptr, nullptr };
    if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc < 2) {
        napi_throw_type_error(env, nullptr, "Expected (name, filepath[, maxFileSize, maxFiles])");
        return nullptr;
    }
    std::string name = get_js_string(env, argv[0]);
    std::string filepath = get_js_string(env, argv[1]);
    int64_t max_sz = 5LL * 1024LL * 1024LL;
    int32_t max_files = 1;
    if (argc >= 3 && argv[2]) (void)napi_get_value_int64(env, argv[2], &max_sz);
    if (argc >= 4 && argv[3]) (void)napi_get_value_int32(env, argv[3], &max_files);

    return build_logger_object(
        env,
        name,
        filepath,
        max_sz > 0 ? static_cast<uint64_t>(max_sz) : (5ULL * 1024ULL * 1024ULL),
        max_files > 0 ? static_cast<uint32_t>(max_files) : 1U);
}

static napi_value js_create_async_rotating_logger(napi_env env, napi_callback_info info) {
    napi_value logger = js_create_rotating_logger(env, info);
    napi_deferred deferred = nullptr;
    napi_value promise = nullptr;
    napi_create_promise(env, &deferred, &promise);
    if (!logger) {
        bool pending = false;
        if (napi_is_exception_pending(env, &pending) == napi_ok && pending) {
            napi_value exc = nullptr;
            napi_get_and_clear_last_exception(env, &exc);
            napi_reject_deferred(env, deferred, exc);
        }
        return promise;
    }
    napi_resolve_deferred(env, deferred, logger);
    return promise;
}

static napi_value Init(napi_env env, napi_value exports) {
    napi_value ver = nullptr;
    napi_create_int32(env, 11300, &ver);
    napi_set_named_property(env, exports, "version", ver);

    napi_property_descriptor descs[] = {
        { "setFlushOn", nullptr, js_set_flush_on, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "createRotatingLogger", nullptr, js_create_rotating_logger, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "createAsyncRotatingLogger", nullptr, js_create_async_rotating_logger, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "createLogger", nullptr, js_create_rotating_logger, nullptr, nullptr, nullptr, napi_default, nullptr },
    };
    if (napi_define_properties(env, exports, sizeof(descs) / sizeof(descs[0]), descs) != napi_ok) {
        return nullptr;
    }
    return exports;
}

}  // namespace

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
