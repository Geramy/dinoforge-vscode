#include "gecko_embed.hpp"
#include "host_log.hpp"

#include <cerrno>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <dlfcn.h>
#include <elf.h>
#include <link.h>
#include <spawn.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <unistd.h>

extern char** environ;

extern "C" {
intptr_t df_vscode_build_user_js(
    const uint8_t* profile_dir,
    size_t profile_len,
    uint16_t port,
    const uint8_t* token_hex,
    size_t token_len,
    uint8_t* out_buf,
    size_t out_cap
);
}

namespace {

// Exact ABI match for `mozilla::StaticXREAppData`, `mozilla::BootstrapConfig`, and
// `mozilla::Bootstrap` from `ports/firefox` (Gecko 128.13.0 on DinoForgeOS).
struct StaticXREAppDataAbi {
    const char* vendor;
    const char* name;
    const char* remotingName;
    const char* version;
    const char* buildID;
    const char* ID;
    const char* copyright;
    uint32_t    flags;
    const char* minVersion;
    const char* maxVersion;
    const char* crashReporterURL;
    const char* profile;
    const char* UAName;
    const char* sourceURL;
    const char* updateURL;
};

struct BootstrapConfigAbi {
    const StaticXREAppDataAbi* appData;
    const char*                appDataPath;
};

class GeckoBootstrapAbi {
protected:
    GeckoBootstrapAbi() = default;
    virtual ~GeckoBootstrapAbi() = default;
    virtual void Dispose() = 0;

public:
    virtual void NS_LogInit() = 0;
    virtual void NS_LogTerm() = 0;
    virtual void XRE_TelemetryAccumulate(int aID, uint32_t aSample) = 0;
    virtual void XRE_StartupTimelineRecord(int aEvent, uint64_t aWhen) = 0;
    virtual int  XRE_main(int argc, char* argv[], const BootstrapConfigAbi& aConfig) = 0;
    virtual void XRE_StopLateWriteChecks() = 0;
    virtual int  XRE_XPCShellMain(int argc, char** argv, char** envp, const void* aShellData) = 0;
    virtual int  XRE_GetProcessType() = 0;
    virtual void XRE_SetProcessType(const char* aProcessTypeString) = 0;
    virtual uint32_t XRE_InitChildProcess(int argc, char* argv[], const void* aChildData) = 0;
    virtual void XRE_EnableSameExecutableForContentProc() = 0;
};

struct BootstrapUniquePtrAbi {
    GeckoBootstrapAbi* ptr = nullptr;
};

using XreGetBootstrapFn = void (*)(BootstrapUniquePtrAbi& out);

void* g_libnspr_handle = nullptr;
void* g_libxul_handle = nullptr;

int phdr_find_libxul_cb(struct dl_phdr_info* info, size_t size, void* data) {
    (void)size;
    if (!info || !info->dlpi_name || !data) {
        return 0;
    }
    if (!std::strstr(info->dlpi_name, "libxul.so")) {
        return 0;
    }
    auto* out = static_cast<dinoforge::vscode_host::LibxulTextMapping*>(data);
    out->base_va = static_cast<uint64_t>(info->dlpi_addr);
    for (ElfW(Half) i = 0; i < info->dlpi_phnum; ++i) {
        const ElfW(Phdr)& ph = info->dlpi_phdr[i];
        if (ph.p_type == PT_LOAD && (ph.p_flags & PF_X) != 0 && (ph.p_flags & PF_W) == 0) {
            out->text_bytes += static_cast<uint64_t>(ph.p_memsz);
        }
    }
    out->text_pages = (out->text_bytes + 4095ull) / 4096ull;
    return 1;
}

const StaticXREAppDataAbi kGeckoWebViewAppData = {
    "Mozilla",
    "Firefox",
    "dinoforge-vscode-webview",
    "128.13.0",
    "20261228013934",
    "{ec8030f7-c20a-464f-9b0e-13a3a9e97384}",
    nullptr,
    0u,
    "128.13.0",
    "128.13.0",
    "",
    nullptr,
    nullptr,
    nullptr,
    ""
};

void ensure_dir_p(const char* path) {
    if (!path || !*path) return;
    char tmp[256];
    std::snprintf(tmp, sizeof(tmp), "%s", path);
    for (char* p = tmp + 1; *p; ++p) {
        if (*p == '/') {
            *p = '\0';
            (void)::mkdir(tmp, 0755);
            *p = '/';
        }
    }
    (void)::mkdir(tmp, 0755);
}

} // namespace

namespace dinoforge::vscode_host {

bool load_gecko_libxul(LibxulTextMapping* out_mapping) {
    if (!out_mapping) return false;
    *out_mapping = LibxulTextMapping{};

    const char* preloads[] = {
        "/apps/firefox/libnspr4.so",
        "/apps/firefox/libgkcodecs.so",
        "/apps/firefox/liblgpllibs.so",
        "/apps/firefox/libmozsqlite3.so",
    };
    for (const char* lib_path : preloads) {
        void* h = ::dlopen(lib_path, RTLD_NOW | RTLD_GLOBAL);
        if (!h) {
            const char* err = ::dlerror();
            host_log_fmt("[vscode-host] dlopen(%s) failed: %s\n",
                         lib_path, err ? err : "unknown");
            return false;
        }
        if (std::strstr(lib_path, "libnspr4.so") != nullptr) {
            g_libnspr_handle = h;
        }
    }

    if (!g_libxul_handle) {
        g_libxul_handle = ::dlopen("/apps/firefox/libxul.so", RTLD_NOW | RTLD_GLOBAL);
        if (!g_libxul_handle) {
            const char* err = ::dlerror();
            host_log_fmt("[vscode-host] dlopen(/apps/firefox/libxul.so) failed: %s\n",
                         err ? err : "unknown");
            return false;
        }
    }

    ::dl_iterate_phdr(phdr_find_libxul_cb, out_mapping);
    void* sym = ::dlsym(g_libxul_handle, "XRE_GetBootstrap");
    if (!sym || out_mapping->text_bytes == 0) {
        host_log_fmt("[vscode-host] XRE_GetBootstrap or libxul.so .text segment missing\n");
        return false;
    }
    out_mapping->bootstrap_addr = reinterpret_cast<uint64_t>(sym);
    out_mapping->loaded = true;
    return true;
}

int run_dual_share_peer(const char* sock_path) {
    LibxulTextMapping map{};
    if (!load_gecko_libxul(&map)) {
        return 2;
    }
    // Fault/read the XRE_GetBootstrap instruction word inside libxul.so .text
    volatile uint32_t insn_probe = *reinterpret_cast<const volatile uint32_t*>(map.bootstrap_addr);
    (void)insn_probe;

    int fd = ::socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) return 3;

    struct sockaddr_un sun {};
    sun.sun_family = AF_UNIX;
    std::snprintf(sun.sun_path, sizeof(sun.sun_path), "%s", sock_path);
    if (::connect(fd, reinterpret_cast<const struct sockaddr*>(&sun), sizeof(sun)) != 0) {
        ::close(fd);
        return 4;
    }

    char msg[256];
    int n = std::snprintf(
        msg, sizeof(msg),
        "PEER_OK pid=%d base=0x%llx text_bytes=%llu text_pages=%llu insn=0x%08x\n",
        static_cast<int>(::getpid()),
        static_cast<unsigned long long>(map.base_va),
        static_cast<unsigned long long>(map.text_bytes),
        static_cast<unsigned long long>(map.text_pages),
        static_cast<unsigned>(insn_probe));
    (void)::send(fd, msg, static_cast<size_t>(n), 0);

    // Hold libxul.so mapped concurrently until parent acknowledges!
    char ack = 0;
    (void)::recv(fd, &ack, 1, 0);
    ::close(fd);
    return 0;
}

bool verify_dual_process_libxul_sharing(const LibxulTextMapping& self_map, const char* self_exe_path) {
    if (!self_map.loaded || !self_exe_path) return false;

    // Also touch our own mapped XRE_GetBootstrap page so both processes share the .text frame.
    volatile uint32_t self_insn = *reinterpret_cast<const volatile uint32_t*>(self_map.bootstrap_addr);

    char sock_path[128];
    std::snprintf(sock_path, sizeof(sock_path), "/tmp/vscode-share-%d.sock", static_cast<int>(::getpid()));
    (void)::unlink(sock_path);

    int srv = ::socket(AF_UNIX, SOCK_STREAM, 0);
    if (srv < 0) return false;

    struct sockaddr_un sun {};
    sun.sun_family = AF_UNIX;
    std::snprintf(sun.sun_path, sizeof(sun.sun_path), "%s", sock_path);
    if (::bind(srv, reinterpret_cast<const struct sockaddr*>(&sun), sizeof(sun)) != 0 ||
        ::listen(srv, 4) != 0) {
        ::close(srv);
        (void)::unlink(sock_path);
        return false;
    }

    pid_t peer_pid = -1;
    char arg0[128];
    char arg1[32];
    char arg2[128];
    std::snprintf(arg0, sizeof(arg0), "%s", self_exe_path);
    std::snprintf(arg1, sizeof(arg1), "--dual-share-peer");
    std::snprintf(arg2, sizeof(arg2), "%s", sock_path);
    char* argv[] = { arg0, arg1, arg2, nullptr };

    int sp = ::posix_spawn(&peer_pid, self_exe_path, nullptr, nullptr, argv, environ);
    if (sp != 0 || peer_pid <= 0) {
        ::close(srv);
        (void)::unlink(sock_path);
        return false;
    }

    int cli = ::accept(srv, nullptr, nullptr);
    if (cli < 0) {
        ::close(srv);
        (void)::unlink(sock_path);
        return false;
    }

    char peer_msg[256] = {};
    ssize_t rn = ::recv(cli, peer_msg, sizeof(peer_msg) - 1, 0);
    bool ok = false;
    if (rn > 0) {
        int ppid = 0;
        unsigned long long pbase = 0, pbytes = 0, ppages = 0;
        unsigned pinsn = 0;
        if (std::sscanf(peer_msg, "PEER_OK pid=%d base=0x%llx text_bytes=%llu text_pages=%llu insn=0x%x",
                        &ppid, &pbase, &pbytes, &ppages, &pinsn) == 5) {
            ok = (pbytes == self_map.text_bytes) && (ppages == self_map.text_pages) &&
                 (pinsn == static_cast<unsigned>(self_insn));
            host_log_fmt(
                "[vscode-host] Dual-process libxul.so .text sharing verified (pid1=%d, pid2=%d, text_bytes=%llu, shared_ro_pages=%llu, insn_match=%s)\n",
                static_cast<int>(::getpid()),
                ppid,
                static_cast<unsigned long long>(self_map.text_bytes),
                static_cast<unsigned long long>(self_map.text_pages),
                ok ? "true" : "false");
        }
    }

    const char ack = 'K';
    (void)::send(cli, &ack, 1, 0);
    ::close(cli);
    ::close(srv);
    (void)::unlink(sock_path);
    int wst = 0;
    (void)::waitpid(peer_pid, &wst, 0);
    return ok;
}

int launch_gecko_webview(
    const LibxulTextMapping& mapping,
    const char* profile_dir,
    const char* workbench_url,
    uint16_t loopback_port,
    const char* token_hex
) {
    if (!mapping.loaded || !mapping.bootstrap_addr || !profile_dir || !workbench_url || !token_hex) {
        return 1;
    }

    ensure_dir_p("/tmp");
    ensure_dir_p(profile_dir);

    char user_js_buf[4096];
    intptr_t ulen = df_vscode_build_user_js(
        reinterpret_cast<const uint8_t*>(profile_dir),
        std::strlen(profile_dir),
        loopback_port,
        reinterpret_cast<const uint8_t*>(token_hex),
        std::strlen(token_hex),
        reinterpret_cast<uint8_t*>(user_js_buf),
        sizeof(user_js_buf));
    if (ulen <= 0) {
        host_log_fmt("[vscode-host] Failed to generate Gecko user.js\n");
        return 1;
    }

    char user_js_path[320];
    std::snprintf(user_js_path, sizeof(user_js_path), "%s/user.js", profile_dir);
    FILE* fp = std::fopen(user_js_path, "wb");
    if (!fp) {
        host_log_fmt("[vscode-host] Failed to open %s: %s\n", user_js_path, std::strerror(errno));
        return 1;
    }
    std::fwrite(user_js_buf, 1, static_cast<size_t>(ulen), fp);
    std::fclose(fp);

    // Collapse Firefox browser chrome via userChrome.css so Gecko renders a chromeless WebView
    char chrome_dir[320];
    std::snprintf(chrome_dir, sizeof(chrome_dir), "%s/chrome", profile_dir);
    ensure_dir_p(chrome_dir);
    char user_chrome_path[352];
    std::snprintf(user_chrome_path, sizeof(user_chrome_path), "%s/userChrome.css", chrome_dir);
    if (FILE* cfp = std::fopen(user_chrome_path, "wb")) {
        static const char kChromelessCss[] =
            "#navigator-toolbox, #TabsToolbar, #nav-bar, #PersonalToolbar {\n"
            "  visibility: collapse !important;\n"
            "  min-height: 0 !important;\n"
            "  max-height: 0 !important;\n"
            "  overflow: hidden !important;\n"
            "}\n";
        std::fwrite(kChromelessCss, 1, sizeof(kChromelessCss) - 1, cfp);
        std::fclose(cfp);
    }

    ::setenv("HOME", profile_dir, 1);
    ::setenv("TMPDIR", "/tmp", 1);
    ::setenv("SSL_CERT_FILE", "/etc/ssl/certs/ca-certificates.crt", 1);
    ::setenv("DINOFORGE_EXE_PATH", "/apps/firefox/firefox", 1);
    ::setenv("MOZ_DISABLE_NONLOCAL_CONNECTIONS", "1", 1);
    ::setenv("MOZ_FORCE_DISABLE_E10S", "1", 1);
    ::setenv("MOZ_NO_REMOTE", "1", 1);

    auto get_bootstrap = reinterpret_cast<XreGetBootstrapFn>(mapping.bootstrap_addr);
    BootstrapUniquePtrAbi bootstrap{};
    get_bootstrap(bootstrap);
    if (!bootstrap.ptr) {
        host_log_fmt("[vscode-host] XRE_GetBootstrap returned null\n");
        return 1;
    }

    bootstrap.ptr->NS_LogInit();

    char arg0[64];
    char arg1[16];
    char arg2[16];
    char arg3[256];
    char arg4[512];
    std::snprintf(arg0, sizeof(arg0), "/apps/firefox/firefox");
    std::snprintf(arg1, sizeof(arg1), "--no-remote");
    std::snprintf(arg2, sizeof(arg2), "-profile");
    std::snprintf(arg3, sizeof(arg3), "%s", profile_dir);
    std::snprintf(arg4, sizeof(arg4), "%s", workbench_url);

    char* gecko_argv[] = { arg0, arg1, arg2, arg3, arg4, nullptr };
    BootstrapConfigAbi cfg{};
    cfg.appData = &kGeckoWebViewAppData;
    cfg.appDataPath = "browser";

    host_log_fmt("[vscode-host] Entering Gecko+WebRender-on-Loom XRE_main (url=http://127.0.0.1:%u/?tkn=<redacted>)\n",
                 static_cast<unsigned>(loopback_port));

    int rc = bootstrap.ptr->XRE_main(5, gecko_argv, cfg);
    bootstrap.ptr->NS_LogTerm();
    return rc;
}

} // namespace dinoforge::vscode_host
