#!/usr/bin/env python3
"""
End-to-end live QEMU IDE verification for DinoForgeOS VS Code (Milestone dinoforgeos-b2u.5).
Stages isolated target/b2u5-work/qemu-{aarch64,x86_64}/ with:
  - /apps/vscode/{manifest.toml,bin/dinoforge-vscode-host,bin/rg,server/workbench_server.js,workbench/**}
  - /apps/firefox/{firefox,libxul.so,omni.ja,libnspr4.so,libnss3.so,...} (shared RO VMO)
  - /bin/node + /lib/libuv.so + dinoforge-pty.node + dinoforge-fs-watcher.node + spdlog.node
  - /bin/{clang,clang++,ld.lld,clangd,cmake,ninja,loomc,python3} + /sdk/sysroot/{include,lib}
  - /workspace/app/{CMakeLists.txt,shaders/glass.loom,src/main.cpp}
Boots DinoForgeOS (1280x800 VirtIO-GPU, QMP socket, --timeout 240), exercises:
  1. dinoforge-dev + dinoforge-pty.node + dinoforge-fs-watcher.node + clangd + cmake -G Ninja + ninja + loomc + python3
  2. sessiond (loom-ui) + dinoforge-vscode-host + Gecko/WebRender-on-Loom + upstream VS Code 1.152.0 workbench
  3. QMP input + screendump -> target/b2u5-work/qemu-{aarch64,x86_64}/vscode-ide-e2e.png
Guarantees zero stray qemu-system-* processes on exit.
"""

from __future__ import annotations

import argparse
import json
import os
import pty
import re
import select
import shutil
import signal
import socket
import struct
import subprocess
import sys
import threading
import time
import zlib
from pathlib import Path


IDE_SCRIPT = r"""
'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

function dlopenAddon(name) {
  for (const p of [`/lib/node_modules/${name}.node`, `/apps/vscode/lib/node_modules/${name}.node`]) {
    if (fs.existsSync(p)) {
      const m = { exports: {} };
      process.dlopen(m, p);
      return m.exports;
    }
  }
  throw new Error('Missing addon: ' + name);
}

function runPty(ptyMod, file, args, cwd) {
  return new Promise((resolve) => {
    let out = '';
    const s = ptyMod.spawn(file, args, {
      cols: 120,
      rows: 36,
      cwd,
      env: { ...process.env, PATH: '/bin:/apps/firefox:/apps', DINOFORGE_OS: '1', TERM: 'xterm-256color' },
    });
    s.onData((d) => {
      out += d;
      process.stdout.write(d);
    });
    s.onExit((ev) => {
      resolve({ exitCode: ev.exitCode, out, pid: s.pid });
    });
  });
}

async function main() {
  const ptyMod = dlopenAddon('dinoforge-pty');
  const watcher = dlopenAddon('dinoforge-fs-watcher');
  const spdlog = dlopenAddon('spdlog');
  const tc = require('/apps/vscode/workbench/extensions/dinoforge-dev/out/toolchain.js');

  const ws = '/workspace/app';
  const triple = process.arch === 'x64' ? 'x86_64-unknown-dinoforge' : 'aarch64-unknown-dinoforge';

  // 1. dinoforge-fs-watcher on /workspace/app
  const events = [];
  const sub = await watcher.subscribe(ws, (err, evs) => {
    if (!err && evs) events.push(...evs);
  }, { debounceMs: 100 });

  // 2. dinoforge-dev clangd C++23 workspace configuration
  const ccRes = tc.writeClangdWorkspaceFiles(ws, {
    clangPath: '/bin/clang++',
    cCompilerPath: '/bin/clang',
    targetTriple: triple,
    sysroot: '/sdk/sysroot',
  });
  if (!fs.existsSync(ccRes.outFile) || ccRes.entries < 1) {
    console.error('DEBUG_CC_FAIL', {
      ccRes,
      outExists: fs.existsSync(ccRes.outFile),
      wsList: fs.readdirSync(ws),
      srcList: fs.existsSync(ws + '/src') ? fs.readdirSync(ws + '/src') : null,
      srcStatDir: fs.existsSync(ws + '/src') ? fs.statSync(ws + '/src').isDirectory() : null,
      srcMode: fs.existsSync(ws + '/src') ? fs.statSync(ws + '/src').mode.toString(8) : null,
    });
  }
  assert.ok(fs.existsSync(ccRes.outFile) && ccRes.entries >= 1, 'compile_commands.json written');
  assert.ok(fs.existsSync(ccRes.clangdFile), '.clangd written');
  console.log('B2U5_CLANGD_CONFIG_OK', { entries: ccRes.entries, triple });

  // 3. Integrated terminal (dinoforge-pty.node): cmake -G Ninja + ninja + loomc + execute + clangd --check
  const rCmake = await runPty(ptyMod, '/bin/cmake', ['-S', '/workspace/app', '-B', '/workspace/build', '-G', 'Ninja', '-DCMAKE_SYSTEM_NAME=DinoForge'], ws);
  assert.strictEqual(rCmake.exitCode, 0, 'cmake failed:\n' + rCmake.out);
  console.log('B2U5_PTY_CMAKE_OK', { pid: rCmake.pid });

  const rNinja = await runPty(ptyMod, '/bin/ninja', ['-C', '/workspace/build', '-j1', '-v'], ws);
  assert.strictEqual(rNinja.exitCode, 0, 'ninja failed:\n' + rNinja.out);
  console.log('B2U5_PTY_NINJA_LOOMC_OK', { pid: rNinja.pid });

  // Package the compiled binary into a manifest-scoped /apps/dino_loom_app bundle so it can read workspace/build/loom/
  const appBundleDir = '/apps/dino_loom_app';
  fs.mkdirSync(appBundleDir, { recursive: true });
  fs.writeFileSync(appBundleDir + '/dino_loom_app', fs.readFileSync('/workspace/build/dino_loom_app'));
  fs.writeFileSync(
    appBundleDir + '/manifest.toml',
    'id = "org.dinoforge.demo.loom"\n' +
      'name = "Dino Loom App"\n' +
      'exec = "/apps/dino_loom_app/dino_loom_app"\n' +
      'services = ["fs"]\n' +
      'allow_paths = ["workspace/", "lib/"]\n' +
      'allow_net = false\n' +
      'max_vmo_mib = 128\n',
    'utf8'
  );

  const rApp = await runPty(ptyMod, appBundleDir + '/dino_loom_app', [], ws);
  if (rApp.exitCode !== 0) {
    const lbinPath = '/workspace/build/loom/glass_shaders/gfx1151/glass.lbin';
    console.error('DEBUG_APP_FAIL', {
      ninjaOut: rNinja.out,
      lbinExists: fs.existsSync(lbinPath),
      lbinStat: fs.existsSync(lbinPath) ? fs.statSync(lbinPath).size : null,
      appOut: rApp.out,
    });
  }
  assert.strictEqual(rApp.exitCode, 0, 'app failed:\n' + rApp.out);
  assert.ok(rApp.out.includes('DINO_TOOLCHAIN_E2E_OK'), 'missing app marker: ' + rApp.out);
  console.log('B2U5_PTY_APP_EXEC_OK', { out: rApp.out.trim() });

  const rClangd = await runPty(ptyMod, '/bin/clangd', ['--compile-commands-dir=/workspace/build', '--check=/workspace/app/src/main.cpp'], ws);
  assert.strictEqual(rClangd.exitCode, 0, 'clangd failed:\n' + rClangd.out);
  console.log('B2U5_PTY_CLANGD_LSP_OK', { pid: rClangd.pid });

  const rPy = await runPty(ptyMod, '/bin/python3', ['-c', 'import dinoforge.loom as l; print("PY_LOOM_OK", l.__name__)'], ws);
  assert.strictEqual(rPy.exitCode, 0, 'python3 failed:\n' + rPy.out);
  console.log('B2U5_PTY_PYTHON_OK', { out: rPy.out.trim() });

  // 4. Verify watcher saw build artifact / workspace events & spdlog works
  await sub.unsubscribe();
  const logger = await spdlog.createAsyncRotatingLogger('b2u5', '/tmp/b2u5-ide.log', 65536, 1);
  logger.info('B2U5_IDE_TOOLCHAIN_VERIFIED');
  logger.flush();
  logger.drop();
  console.log('B2U5_IDE_PREFLIGHT_PASSED', { watchedEvents: events.length });
}

main().catch((err) => {
  console.error('B2U5_IDE_PREFLIGHT_FAILED', err);
  process.exit(1);
});
""".lstrip()

TEST_CMAKE = """\
cmake_minimum_required(VERSION 3.28)
project(dino_loom_app LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 23)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

include(DinoForgeLoom)

add_loom_shader(
  TARGET glass_shaders
  SOURCES shaders/glass.loom
  TARGET_ISAS gfx1151
)

add_executable(dino_loom_app src/main.cpp)
target_link_loom_shaders(dino_loom_app glass_shaders)
"""

TEST_SHADER = """\
module demo.glass;

@kernel(targets = ["gfx1151", "apple-m5-max-gpu"])
fn glass_blur(n: u32, alpha: f32, x: global *const f32, y: global *mut f32) {
    let tid = @loom.global_id_x();
    if tid < n {
        y[tid] = alpha * x[tid] + y[tid];
    }
}
"""

TEST_MAIN_CPP = """\
#include <cstdint>
#include <expected>
#include <format>
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

static std::expected<std::size_t, std::string> read_lbin_size(const char* path) {
    std::ifstream in(path, std::ios::binary | std::ios::ate);
    if (!in.is_open()) {
        return std::unexpected(std::format("failed to open shader {}", path));
    }
    auto sz = static_cast<std::size_t>(in.tellg());
    in.seekg(0);
    char magic[4]{};
    in.read(magic, 4);
    if (magic[0] != 'L' || magic[1] != 'O' || magic[2] != 'O' || magic[3] != 'M') {
        return std::unexpected(std::string("bad LOOM magic"));
    }
    return sz;
}

int main() {
    std::vector<int> values{10, 20, 30, 40};
    int thread_sum = 0;
    std::thread worker([&]() {
        for (int v : values) thread_sum += v;
    });
    worker.join();

    bool caught = false;
    try {
        throw std::runtime_error("unwind-ok");
    } catch (const std::runtime_error&) {
        caught = true;
    }

    auto lbin = read_lbin_size(DINOFORGE_LOOM_DIR_glass_shaders "/gfx1151/glass.lbin");
    if (!lbin) {
        std::cerr << "SHADER_ERR=" << lbin.error() << "\\n";
        return 2;
    }

    std::cout << std::format(
        "DINO_TOOLCHAIN_E2E_OK sum={} unwind={} lbin_bytes={}\\n",
        thread_sum, caught ? 1 : 0, *lbin);
    return (thread_sum == 100 && caught && *lbin >= 16) ? 0 : 1;
}
"""

SKIP_CMAKE_PLATFORMS = (
    "Windows", "Darwin", "AIX", "SunOS", "HP-UX", "OS2", "CYGWIN", "MSYS",
    "Android", "iOS", "tvOS", "watchOS", "visionOS", "FreeBSD", "NetBSD",
    "OpenBSD", "DragonFly", "BlueGene", "Catamount", "Cray", "Fuchsia",
    "Haiku", "Midipix", "SCO", "SINIX", "Tru64", "UnixWare", "Xenix", "eCos",
    "DOS", "Generic-ADSP", "QNX", "VxWorks", "ARTOS", "BeOS", "BSDOS", "Syllable",
    "ULTRIX", "MP-RAS", "RISCos", "OSF1", "SerenityOS", "wasi",
)

HOST_MARKERS = [
    ("token_gen", "[vscode-host] Generated 256-bit DF_SYS_GETRANDOM session token"),
    ("node_spawn", "[vscode-host] Spawned /bin/node workbench server"),
    ("http_auth", "[vscode-host] Loopback HTTP auth check: unauth=401 bad_tkn=403 exthost_ping=200"),
    ("libxul_load", "[vscode-host] Loaded /apps/firefox/libxul.so .text"),
    ("libxul_share", "[vscode-host] Dual-process libxul.so .text sharing verified"),
    ("window_handle", "Created WindowHandle"),
    ("upstream_wb", "[vscode-node] Served upstream microsoft/vscode workbench.html (200 OK)"),
    ("gecko_render", "[vscode-node] Gecko rendered workbench DOM + live Extension Host ping OK"),
    ("workbench_painted", "[vscode-node] E2E_WORKBENCH_PAINTED"),
]

IMMEDIATE_FATAL_MARKERS = (
    "[vscode-node] E2E_WORKBENCH_FAIL",
    "FIREFOX_E2E_FAIL",
    "[vscode-host] Authenticated Node/ExtHost preflight failed!",
    "[vscode-host] Dual-process libxul.so sharing verification failed!",
    "[vscode-upstream] exited code=",
    "spawn /services/sessiond failed",
    "[df] FAULT",
    "MOZ_CRASH",
    "KERNEL PANIC",
    "PANIC:",
)


def is_fatal_kernel_fault_line(ln_s: str, seen_kern_fault_pids: set[str]) -> bool:
    if "[HEAP-ANOMALY]" in ln_s or "[FRAME-ANOMALY]" in ln_s:
        return True
    if re.search(r"Extension Host Process exited with code:\s*(?!0\b)\d+", ln_s):
        return True
    if "[df-arch-ctx]" in ln_s:
        m_ctx = re.search(r"\bpid=(\d+)\b", ln_s)
        pid_ctx = m_ctx.group(1) if m_ctx else "?"
        if pid_ctx in seen_kern_fault_pids or " pc=0x0 " in ln_s or " x19=0x0 " in ln_s:
            return True
    if "[df-kern-fault]" not in ln_s:
        return False
    m_pid = re.search(r"\bpid=(\d+)\b", ln_s)
    m_va = re.search(r"\bva=0x([0-9a-fA-F]+)\b", ln_s)
    m_pc = re.search(r"\bpc=0x([0-9a-fA-F]+)\b", ln_s)
    pid_s = m_pid.group(1) if m_pid else "?"
    va_val = int(m_va.group(1), 16) if m_va else 0
    pc_val = int(m_pc.group(1), 16) if m_pc else 0
    clean_vma = bool(
        re.search(r"\bvma=(?:none|\[0x[0-9a-fA-F]+\.\.0x[0-9a-fA-F]+ fl=0x[0-9a-fA-F]+\])$", ln_s)
    )
    is_jit_wasm_trap = (
        clean_vma
        and 0x10000000 <= pc_val < 0x700000000000
        and not any(tok in ln_s for tok in (" va=0x0 ", " pc=0x0 ", " pg_zero=1 ", " pc_alloc=FREE!"))
        and (
            " insn=0xd4" in ln_s
            or (va_val >= 0x100000000 and (" vma=none" in ln_s or " fl=0x0]" in ln_s))
        )
    )
    if is_jit_wasm_trap:
        return False
    repeated_pid = pid_s in seen_kern_fault_pids
    seen_kern_fault_pids.add(pid_s)
    return repeated_pid or (not clean_vma) or any(
        tok in ln_s
        for tok in (
            " va=0x0 ",
            " pc=0x0 ",
            " vma=none",
            " ill=1 ",
            " pg_zero=1 ",
            " pc_alloc=FREE!",
        )
    )


class QmpClient:
    def __init__(self, sock_path: Path | None = None, timeout: float = 15.0, sock: socket.socket | None = None) -> None:
        if sock is not None:
            self.sock = sock
            self.sock.settimeout(timeout)
        else:
            assert sock_path is not None
            self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            self.sock.settimeout(timeout)
            deadline = time.monotonic() + timeout
            while True:
                try:
                    self.sock.connect(str(sock_path))
                    break
                except (FileNotFoundError, ConnectionRefusedError):
                    if time.monotonic() >= deadline:
                        raise
                    time.sleep(0.1)
        self.buf = b""
        _ = self._recv_json()
        self.command("qmp_capabilities")

    def _recv_json(self) -> dict:
        while b"\n" not in self.buf:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise EOFError("QMP socket closed")
            self.buf += chunk
        line, self.buf = self.buf.split(b"\n", 1)
        return json.loads(line.decode("utf-8"))

    def command(self, execute: str, arguments: dict | None = None) -> dict:
        msg: dict = {"execute": execute}
        if arguments is not None:
            msg["arguments"] = arguments
        self.sock.sendall((json.dumps(msg) + "\n").encode("utf-8"))
        while True:
            resp = self._recv_json()
            if "event" in resp:
                continue
            return resp

    def mouse_click_abs(self, x: int, y: int, width: int = 1280, height: int = 800) -> None:
        qx = max(0, min(32767, int(x * 32767 / max(1, width))))
        qy = max(0, min(32767, int(y * 32767 / max(1, height))))
        self.command(
            "input-send-event",
            {
                "events": [
                    {"type": "abs", "data": {"axis": "x", "value": qx}},
                    {"type": "abs", "data": {"axis": "y", "value": qy}},
                ]
            },
        )
        time.sleep(0.04)
        self.command(
            "input-send-event",
            {"events": [{"type": "btn", "data": {"down": True, "button": "left"}}]},
        )
        time.sleep(0.06)
        self.command(
            "input-send-event",
            {"events": [{"type": "btn", "data": {"down": False, "button": "left"}}]},
        )

    def send_key(self, qcode: str) -> None:
        self.command("send-key", {"keys": [{"type": "qcode", "data": qcode}]})

    def screendump(self, ppm_path: Path) -> None:
        resp = self.command("screendump", {"filename": str(ppm_path)})
        if "error" in resp:
            raise RuntimeError(f"QMP screendump error: {resp['error']}")

    def quit(self) -> None:
        try:
            self.command("quit")
        except Exception:
            pass
        try:
            self.sock.close()
        except Exception:
            pass


def count_workbench_colors(ppm_path: Path) -> int:
    data = ppm_path.read_bytes()
    if not data.startswith(b"P6"):
        return 0
    pos = 2

    def next_tok() -> bytes:
        nonlocal pos
        n = len(data)
        while pos < n and data[pos] in (9, 10, 13, 32):
            pos += 1
        start = pos
        while pos < n and data[pos] not in (9, 10, 13, 32):
            pos += 1
        return data[start:pos]

    w = int(next_tok())
    h = int(next_tok())
    _ = int(next_tok())
    pos += 1
    pixels = data[pos : pos + w * h * 3]
    if len(pixels) < w * h * 3:
        return 0

    seen_colors: set[tuple[int, int, int]] = set()
    for y in range(120, min(h - 120, 680), 8):
        row_off = y * w * 3
        for x in range(150, min(w - 150, 1130), 12):
            idx = row_off + x * 3
            rgb = (pixels[idx] >> 3, pixels[idx + 1] >> 3, pixels[idx + 2] >> 3)
            seen_colors.add(rgb)
    return len(seen_colors)


def ppm_to_png(ppm_path: Path, png_path: Path) -> tuple[int, int]:
    data = ppm_path.read_bytes()
    if not data.startswith(b"P6"):
        raise ValueError(f"Unsupported PPM format in {ppm_path}")
    pos = 2

    def next_token() -> bytes:
        nonlocal pos
        n = len(data)
        while pos < n:
            b = data[pos]
            if b in (9, 10, 13, 32):
                pos += 1
            elif b == 35:
                nl = data.find(b"\n", pos)
                pos = n if nl == -1 else nl + 1
            else:
                break
        start = pos
        while pos < n and data[pos] not in (9, 10, 13, 32, 35):
            pos += 1
        return data[start:pos]

    width = int(next_token())
    height = int(next_token())
    maxval = int(next_token())
    if maxval != 255:
        raise ValueError(f"Unsupported PPM maxval {maxval}")
    pos += 1
    pixels = data[pos : pos + width * height * 3]
    stride = width * 3
    raw = b"".join(b"\x00" + pixels[y * stride : (y + 1) * stride] for y in range(height))

    def chunk(tag: bytes, payload: bytes) -> bytes:
        return (
            struct.pack(">I", len(payload))
            + tag
            + payload
            + struct.pack(">I", zlib.crc32(tag + payload) & 0xFFFFFFFF)
        )

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    idat = zlib.compress(raw, level=6)
    png_bytes = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", idat) + chunk(b"IEND", b"")
    png_path.write_bytes(png_bytes)
    return width, height


def stage_overlay_tree(src: Path, dst: Path) -> None:
    if not src.exists():
        raise FileNotFoundError(f"Missing staged source directory: {src}")
    for root, dirs, files in os.walk(src):
        rel = Path(root).relative_to(src)
        target_dir = dst / rel
        target_dir.mkdir(parents=True, exist_ok=True)
        for d in dirs:
            (target_dir / d).mkdir(parents=True, exist_ok=True)
        for f in files:
            shutil.copy2(Path(root) / f, target_dir / f)


def count_inodes(root: Path) -> int:
    total = 1
    for _, dirs, files in os.walk(root):
        total += len(dirs) + len(files)
    return total


def stage_work_dir(repo: Path, args: argparse.Namespace) -> tuple[Path, list[str], Path, Path]:
    forge_dir = repo / "target" / "forge" / f"qemu-{args.arch}"
    if not (forge_dir / "esp").is_dir() or not (forge_dir / "rootfs").is_dir():
        raise RuntimeError(
            f"Missing {forge_dir}/{{esp,rootfs}}. Build first with: "
            f"cargo run -p xtask -- build --profile qemu-{args.arch}"
        )

    work_dir = repo / "target" / "b2u5-work" / f"qemu-{args.arch}"
    work_dir.mkdir(parents=True, exist_ok=True)

    esp_dst = work_dir / "esp"
    if esp_dst.exists():
        shutil.rmtree(esp_dst)
    shutil.copytree(forge_dir / "esp", esp_dst)

    rootfs_dst = work_dir / "rootfs"
    if rootfs_dst.exists():
        shutil.rmtree(rootfs_dst)
    shutil.copytree(forge_dir / "rootfs", rootfs_dst)

    for rel in (
        "bin", "lib", "lib/node_modules", "usr/lib/node_modules", "tmp",
        "tests", "apps/firefox", "apps/vscode", "etc/ssl/certs",
        "workspace/app/src", "workspace/app/shaders", "workspace/build",
    ):
        (rootfs_dst / rel).mkdir(parents=True, exist_ok=True)

    # 1. Stage Firefox + libxul.so + omni.ja + NSS/NSPR + TLS certs
    ff_out = repo / "ports" / "firefox" / "out" / args.arch
    stage_overlay_tree(ff_out / "apps" / "firefox", rootfs_dst / "apps" / "firefox")
    if (ff_out / "etc").is_dir():
        stage_overlay_tree(ff_out / "etc", rootfs_dst / "etc")
    if (ff_out / "lib").is_dir():
        for item in (ff_out / "lib").iterdir():
            if item.is_file():
                shutil.copy2(item, rootfs_dst / "lib" / item.name)
    ff_prefs = rootfs_dst / "apps" / "firefox" / "browser" / "defaults" / "preferences" / "zzz-dinoforge.js"
    if ff_prefs.is_file():
        with ff_prefs.open("a", encoding="utf-8") as fp:
            fp.write(
                '\npref("dinoforge.e2e.enabled", true);\n'
                'pref("browser.dom.window.dump.enabled", true);\n'
                'pref("devtools.console.stdout.content", true);\n'
                'pref("devtools.console.stdout.chrome", true);\n'
            )

    # 2. Stage sysroot (/sdk/sysroot/{include,lib}) + runtime DSOs in /lib
    sysroot_src = repo / "runtime" / "sdk" / "sysroot" / args.arch
    sysroot_dst = rootfs_dst / "sdk" / "sysroot"
    for sub in ("include", "lib"):
        dst_sub = sysroot_dst / sub
        if dst_sub.exists():
            shutil.rmtree(dst_sub)
        shutil.copytree(sysroot_src / sub, dst_sub)

    for libname in ("ld-dino.so", "libc.so", "libunwind.so.1", "libc++abi.so.1", "libc++.so.1", "libuv.so"):
        dst_p = rootfs_dst / "lib" / libname
        if libname == "libuv.so":
            node_libuv = repo / "ports" / "node" / "dist" / args.arch / "lib" / "libuv.so"
            if node_libuv.is_file():
                shutil.copy2(node_libuv, dst_p)
                os.chmod(dst_p, 0o755)
                continue
        if dst_p.is_file() and libname != "libc.so":
            continue
        src_p = sysroot_src / "lib" / libname
        if src_p.is_file():
            shutil.copy2(src_p, dst_p)
            os.chmod(dst_p, 0o755)

    # 3. Stage b2u.4 native toolchain (/bin/{clang,clang++,ld.lld,clangd,cmake,ninja}, clang/21/include, cmake-3.31)
    native_bins = repo / "runtime" / "sdk" / "native-bins" / args.arch
    for name in ("clang", "clang++", "ld.lld", "clangd", "cmake", "ninja"):
        src = native_bins / "bin" / name
        if not src.is_file():
            raise FileNotFoundError(f"Missing native binary: {src}")
        dst = rootfs_dst / "bin" / name
        shutil.copy2(src, dst)
        os.chmod(dst, 0o755)

    res_src = native_bins / "lib" / "clang" / "21" / "include"
    res_dst = rootfs_dst / "lib" / "clang" / "21" / "include"
    if res_src.is_dir():
        res_dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copytree(res_src, res_dst)

    cmake_share_src = native_bins / "share" / "cmake-3.31"
    cmake_share_dst = rootfs_dst / "share" / "cmake-3.31"
    cmake_share_dst.parent.mkdir(parents=True, exist_ok=True)
    for root_dir, dirs, files in os.walk(cmake_share_src):
        rel = Path(root_dir).relative_to(cmake_share_src)
        rel_str = str(rel)
        # Keep DinoForge, Unix/Compiler/CMake core modules; skip unrelated OS platforms to preserve DinoFS inodes
        if rel_str.startswith("Templates"):
            continue
        dst_dir = cmake_share_dst / rel
        dst_dir.mkdir(parents=True, exist_ok=True)
        for f in files:
            if rel_str.startswith("Modules/Platform") and f.startswith(SKIP_CMAKE_PLATFORMS):
                continue
            if rel_str == "Modules":
                if f.startswith("Find") and f not in ("FindThreads.cmake", "FindPkgConfig.cmake"):
                    continue
                if f.startswith((
                    "CMakeCSharp", "CMakeCUDA", "CMakeFortran", "CMakeHIP", "CMakeISPC",
                    "CMakeJava", "CMakeOBJC", "CMakeSwift", "CPack", "CTest",
                    "ExternalProject", "FetchContent", "GoogleTest", "UseJava", "UseSWIG",
                    "FortranCInterface", "DeployQt4", "BundleUtilities",
                )):
                    continue
            if rel_str.startswith("Modules/Compiler") and not f.endswith("-DetermineCompiler.cmake") and any(
                f.startswith(p) for p in ("MSVC", "Intel", "XL", "SunPro", "PGI", "NVHPC", "Watcom", "Borland", "Bruce", "Compaq", "Cray", "Embarcadero", "Fujitsu", "GHS", "HP", "IAR", "LCC", "Microchip", "NAG", "OrangeC", "PathScale", "QCC", "SDCC", "SCO", "Tasking", "TI", "TinyCC", "VisualAge", "zOS")
            ):
                continue
            shutil.copy2(Path(root_dir) / f, dst_dir / f)

    # 4. Stage python3 + dinoforge.loom
    py_out = repo / "ports" / "python" / "out" / args.arch
    if py_out.is_dir():
        stage_overlay_tree(py_out, rootfs_dst)

    # 5. Stage /bin/node
    node_bin = repo / "ports" / "node" / "dist" / args.arch / "bin" / "node"
    if not node_bin.is_file():
        raise FileNotFoundError(f"Missing Node binary: {node_bin}")
    shutil.copy2(node_bin, rootfs_dst / "bin" / "node")
    os.chmod(rootfs_dst / "bin" / "node", 0o755)

    # 6. Package /apps/vscode cleanly using package-vscode-app.sh + /bin symlinks/copies
    pkg_script = repo / "ports" / "vscode" / "scripts" / "package-vscode-app.sh"
    subprocess.run([str(pkg_script), args.arch, str(rootfs_dst / "apps" / "vscode")], cwd=repo, check=True)
    if args.phase in ("workbench", "all"):
        (rootfs_dst / "apps" / "vscode" / "server" / ".e2e").write_text("1\n", encoding="utf-8")

    vs_out = repo / "ports" / "vscode" / "out" / args.arch
    shutil.copy2(vs_out / "bin" / "dinoforge-vscode-host", rootfs_dst / "bin" / "dinoforge-vscode-host")
    os.chmod(rootfs_dst / "bin" / "dinoforge-vscode-host", 0o755)
    if (vs_out / "bin" / "rg").is_file():
        shutil.copy2(vs_out / "bin" / "rg", rootfs_dst / "bin" / "rg")
        os.chmod(rootfs_dst / "bin" / "rg", 0o755)
    stage_overlay_tree(vs_out / "lib" / "node_modules", rootfs_dst / "lib" / "node_modules")
    stage_overlay_tree(vs_out / "node_addons", rootfs_dst / "usr" / "lib" / "node_modules")

    # 7. Stage sample C++23 + .loom workspace & IDE preflight script
    (rootfs_dst / "workspace" / "app" / "CMakeLists.txt").write_text(TEST_CMAKE, encoding="utf-8")
    (rootfs_dst / "workspace" / "app" / "shaders" / "glass.loom").write_text(TEST_SHADER, encoding="utf-8")
    (rootfs_dst / "workspace" / "app" / "src" / "main.cpp").write_text(TEST_MAIN_CPP, encoding="utf-8")
    (rootfs_dst / "workspace" / "app" / ".vscode").mkdir(parents=True, exist_ok=True)
    (rootfs_dst / "workspace" / "app" / ".vscode" / "settings.json").write_text(
        '{\n  "dinoforge.autoBuildOnOpen": true\n}\n',
        encoding="utf-8",
    )
    (rootfs_dst / "tests" / "b2u5_ide_preflight.js").write_text(IDE_SCRIPT, encoding="utf-8")
    if args.phase == "server-smoke":
        (rootfs_dst / "tests" / "b2u5_server_smoke.js").write_text(
            r"""'use strict';
const { spawn } = require('node:child_process');
const http = require('node:http');
const tok = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const sock = '/tmp/smoke-wb.sock';
const ext = '/tmp/smoke-ext.sock';
const p = spawn('/bin/node', ['/apps/vscode/server/workbench_server.js'], {
  env: { ...process.env, DINOFORGE_VSCODE_TOKEN: tok, DINOFORGE_VSCODE_SOCK: sock, DINOFORGE_VSCODE_EXTHOST_SOCK: ext, DINOFORGE_VSCODE_PORT: '39299', DINOFORGE_VSCODE_WORKBENCH: '/apps/vscode/workbench', DINOFORGE_NODE_BIN: '/bin/node', DINOFORGE_VSCODE_WORKSPACE: '/workspace/app', PATH: '/bin:/apps/firefox:/apps' },
  stdio: ['ignore', 'inherit', 'inherit'],
});
function get(path, hdrs) {
  return new Promise((resolve, reject) => {
    const req = http.get({ socketPath: sock, path, headers: hdrs || {} }, (res) => {
      let bytes = 0;
      const chunks = [];
      res.on('data', (c) => { bytes += c.length; if (bytes < 65536) chunks.push(c); });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, bytes, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
  });
}
const net = require('node:net');
let probing = false;
const t = setInterval(async () => {
  if (probing) return;
  probing = true;
  const probe = net.connect(sock, async () => {
    probe.destroy();
    clearInterval(t);
    try {
      console.log('[smoke] Sending early GET /?tkn=...');
      const r1 = await get('/?tkn=' + tok);
      console.log('[smoke] R1', r1.status, r1.headers.location);
      const cookie = (r1.headers['set-cookie'] || []).map((c) => c.split(';')[0]).join('; ');
      const r2 = await get('/', { cookie });
      console.log('[smoke] R2', r2.status, 'bytes=' + r2.bytes);
      const mCss = /href="([^"]*workbench\.css)"/.exec(r2.body);
      const mJs = /src="([^"]*workbench\.js)"/.exec(r2.body);
      if (mCss) {
        const rc = await get(mCss[1], { cookie });
        console.log('[smoke] CSS', rc.status, 'bytes=' + rc.bytes);
      }
      if (mJs) {
        const rj = await get(mJs[1], { cookie });
        console.log('[smoke] WB_JS', rj.status, 'bytes=' + rj.bytes);
      }
      const { fork } = require('node:child_process');
      console.log('[smoke] Testing child_process.fork(bootstrap-fork.js) over VSCODE_EXTHOST_IPC_HOOK...');
      const ipcSock = '/tmp/smoke-exthost-ipc.sock';
      const ipcSrv = net.createServer();
      await new Promise((r) => ipcSrv.listen(ipcSock, r));
      const gotHookConn = await new Promise((resolve) => {
        const t0 = Date.now();
        let ok = false;
        const ch = fork('/apps/vscode/workbench/out/bootstrap-fork.js', ['--type=extensionHost', '--transformURIs', '--useHostProxy=false'], {
          env: {
            ...process.env,
            VSCODE_ESM_ENTRYPOINT: 'vs/workbench/api/node/extensionHostProcess',
            VSCODE_EXTHOST_IPC_HOOK: ipcSock,
            VSCODE_HANDLES_UNCAUGHT_ERRORS: 'true',
            VSCODE_NLS_CONFIG: JSON.stringify({ userLocale: 'en', osLocale: 'en', resolvedLanguage: 'en', defaultMessagesFile: '/apps/vscode/workbench/out/nls.messages.json', locale: 'en', availableLanguages: {} }),
            VSCODE_PARENT_PID: String(process.pid),
            DINOFORGE_OS: '1',
          },
          execArgv: process.execArgv.filter((a) => !/^--inspect/.test(a)),
          silent: true,
        });
        const timer = setTimeout(() => { console.log('[smoke] hook fork timeout 15s'); ch.kill(); ipcSrv.close(); resolve(ok); }, 15000);
        ipcSrv.on('connection', (sock) => {
          console.log('[smoke-eh-hook-conn]', Date.now() - t0);
          sock.on('data', (chunk) => {
            console.log('[smoke-eh-hook-data]', Date.now() - t0, 'len=' + chunk.length, chunk.slice(0, 24).toString('hex'));
            if (!ok) { ok = true; clearTimeout(timer); ch.kill(); sock.destroy(); ipcSrv.close(); resolve(true); }
          });
        });
        ch.stdout.on('data', (d) => console.log('[smoke-eh-out]', Date.now() - t0, d.toString().trim()));
        ch.stderr.on('data', (d) => console.log('[smoke-eh-err]', Date.now() - t0, d.toString().trim()));
        ch.on('message', (m) => console.log('[smoke-eh-msg]', Date.now() - t0, JSON.stringify(m)));
        ch.on('disconnect', () => console.log('[smoke-eh-disconnect]', Date.now() - t0));
        ch.on('error', (err) => console.log('[smoke-eh-error]', Date.now() - t0, err));
        ch.on('exit', (code, sig) => { console.log('[smoke-eh-exit]', Date.now() - t0, code, sig); clearTimeout(timer); ipcSrv.close(); resolve(ok); });
      });
      if (!gotHookConn) throw new Error('bootstrap-fork did not connect over VSCODE_EXTHOST_IPC_HOOK');

      console.log('[smoke] Testing real ExtensionHost WebSocket through workbench_server -> server-main -> _listenOnPipe...');
      const WebSocket = require('/apps/vscode/workbench/node_modules/ws');
      const commitMatch = /href="\/(oss-[^/]+)\/static\//.exec(r2.body);
      const ossPrefix = commitMatch ? commitMatch[1] : 'oss-dev';
      const reconToken = '11111111-2222-3333-4444-555555555555';
      const wsPath = `/${ossPrefix}?reconnectionToken=${reconToken}&reconnection=false&skipWebSocketFrames=false`;
      const gotExtHostWs = await new Promise((resolve) => {
        const t0 = Date.now();
        let done = false;
        const finish = (ok, why) => { if (!done) { done = true; console.log('[smoke-ws-done]', Date.now() - t0, ok, why); try { ws.close(); } catch {} resolve(ok); } };
        const timer = setTimeout(() => finish(false, 'ws_timeout_15s'), 15000);
        const pack = (type, payloadStr) => {
          const pl = Buffer.from(payloadStr, 'utf8');
          const hdr = Buffer.alloc(13);
          hdr[0] = type; hdr.writeUInt32BE(1, 1); hdr.writeUInt32BE(0, 5); hdr.writeUInt32BE(pl.length, 9);
          return Buffer.concat([hdr, pl]);
        };
        const ws = new WebSocket(`ws+unix://${sock}:${wsPath}`, {
          headers: { Cookie: cookie, Origin: 'http://127.0.0.1:39299' },
        });
        ws.on('open', () => {
          console.log('[smoke-ws] open', Date.now() - t0);
          ws.send(pack(2, JSON.stringify({ type: 'auth', auth: tok, data: '1234' })));
        });
        ws.on('message', (buf) => {
          const b = Buffer.from(buf);
          let off = 0;
          while (off + 13 <= b.length) {
            const ftype = b[off], flen = b.readUInt32BE(off + 9);
            const payload = b.slice(off + 13, off + 13 + flen).toString('utf8');
            console.log('[smoke-ws] msg', Date.now() - t0, 'total=' + b.length, 'type=' + ftype, 'len=' + flen, payload.slice(0, 120));
            if (ftype === 2 && payload.includes('"type":"sign"')) {
              const msg = JSON.parse(payload);
              ws.send(pack(2, JSON.stringify({ type: 'connectionType', signedData: msg.signedData, desiredConnectionType: 2, args: { language: 'en', env: {} } })));
            } else if (ftype === 1 || ftype === 0) {
              clearTimeout(timer);
              finish(true, 'got_exthost_frame_' + ftype);
              return;
            }
            off += 13 + flen;
          }
        });
        ws.on('error', (err) => { console.log('[smoke-ws] err', Date.now() - t0, err); clearTimeout(timer); finish(false, String(err)); });
        ws.on('close', (code, reason) => { console.log('[smoke-ws] close', Date.now() - t0, code, String(reason)); clearTimeout(timer); finish(false, 'close_' + code); });
      });
      if (!gotExtHostWs) throw new Error('ExtensionHost WebSocket did not receive frame from ExtensionHost process');
      console.log('[smoke] Testing child_process.fork(bootstrap-fork.js --type=ptyHost) + createProcess...');
      const encodeIpc = (header, body) => {
        const chunks = [];
        const vu = (n) => { const a = []; let v = n >>> 0; do { let b = v & 0x7f; v >>>= 7; if (v) b |= 0x80; a.push(b); } while (v); chunks.push(Buffer.from(a)); };
        const wr = (x) => {
          if (x === undefined) { chunks.push(Buffer.from([0])); }
          else if (typeof x === 'string') { const b = Buffer.from(x, 'utf8'); chunks.push(Buffer.from([1])); vu(b.length); chunks.push(b); }
          else if (Array.isArray(x)) { chunks.push(Buffer.from([4])); vu(x.length); for (const it of x) wr(it); }
          else if (typeof x === 'number' && (x | 0) === x) { chunks.push(Buffer.from([6])); vu(x); }
          else { const b = Buffer.from(JSON.stringify(x), 'utf8'); chunks.push(Buffer.from([5])); vu(b.length); chunks.push(b); }
        };
        wr(header); wr(body);
        return Buffer.concat(chunks).toString('base64');
      };
      const decodeIpc = (b64) => {
        const buf = Buffer.from(b64, 'base64');
        let off = 0;
        const rdu = () => { let v = 0, s = 0; while (off < buf.length) { const b = buf[off++]; v |= (b & 0x7f) << s; if (!(b & 0x80)) break; s += 7; } return v >>> 0; };
        const rd = () => {
          if (off >= buf.length) return undefined;
          const t = buf[off++];
          if (t === 0) return undefined;
          if (t === 1) { const n = rdu(); const v = buf.slice(off, off + n).toString('utf8'); off += n; return v; }
          if (t === 2 || t === 3) { const n = rdu(); const v = buf.slice(off, off + n); off += n; return v; }
          if (t === 4) { const n = rdu(); const a = []; for (let i = 0; i < n; i++) a.push(rd()); return a; }
          if (t === 5) { const n = rdu(); const v = JSON.parse(buf.slice(off, off + n).toString('utf8')); off += n; return v; }
          if (t === 6) return rdu();
          return undefined;
        };
        return [rd(), rd()];
      };
      const gotPtyHost = await new Promise((resolve) => {
        const t0 = Date.now();
        let ok = false;
        let sentCreate = false;
        const ch = fork('/apps/vscode/workbench/out/bootstrap-fork.js', ['--type=ptyHost', '--logsPath', '/tmp/smoke-logs'], {
          env: {
            HOME: '/tmp',
            SHELL: '/bin/node',
            VSCODE_CLI: '1',
            PATH: '/bin:/apps/firefox:/apps',
            VSCODE_ESM_ENTRYPOINT: 'vs/platform/terminal/node/ptyHostMain',
            VSCODE_PIPE_LOGGING: 'true',
            VSCODE_VERBOSE_LOGGING: 'true',
            VSCODE_HANDLES_UNCAUGHT_ERRORS: 'true',
            VSCODE_NLS_CONFIG: JSON.stringify({ userLocale: 'en', osLocale: 'en', resolvedLanguage: 'en', defaultMessagesFile: '/apps/vscode/workbench/out/nls.messages.json', locale: 'en', availableLanguages: {} }),
            VSCODE_PARENT_PID: String(process.pid),
            VSCODE_RECONNECT_GRACE_TIME: '10800000',
            VSCODE_RECONNECT_SHORT_GRACE_TIME: '300000',
            VSCODE_RECONNECT_SCROLLBACK: '100',
            DINOFORGE_OS: '1',
          },
          execArgv: process.execArgv.filter((a) => !/^--inspect/.test(a)),
          silent: true,
        });
        const timer = setTimeout(() => { console.log('[smoke-pty-timeout]', Date.now() - t0); ch.kill(); resolve(ok); }, 25000);
        ch.stdout.on('data', (d) => console.log('[smoke-pty-out]', Date.now() - t0, d.toString().trim()));
        ch.stderr.on('data', (d) => console.log('[smoke-pty-err]', Date.now() - t0, d.toString().trim()));
        ch.on('message', (m) => {
          if (m && typeof m === 'object' && m.type === '__$console') {
            console.log('[smoke-pty-console]', Date.now() - t0, m.severity, m.arguments);
            return;
          }
          if (typeof m !== 'string') return;
          const [hdr, body] = decodeIpc(m);
          console.log('[smoke-pty-ipc]', Date.now() - t0, JSON.stringify(hdr), String(JSON.stringify(body)).slice(0, 160));
          if (!sentCreate && Array.isArray(hdr) && hdr[0] === 200) {
            sentCreate = true;
            ch.send(encodeIpc([102, 1, 'ptyHost', 'onProcessData'], undefined));
            ch.send(encodeIpc([102, 2, 'ptyHost', 'onProcessExit'], undefined));
            ch.send(encodeIpc([100, 3, 'ptyHost', 'createProcess'], [
              { name: 'smoke-cmake', executable: '/bin/cmake', args: [
                '-DCMAKE_SYSTEM_NAME=DinoForge', '-G', 'Ninja', '-S', '/workspace/app', '-B', '/workspace/app/build',
                '-DCMAKE_EXPORT_COMPILE_COMMANDS=ON', '-DCMAKE_C_COMPILER=/bin/clang', '-DCMAKE_CXX_COMPILER=/bin/clang++',
                '-DCMAKE_C_COMPILER_TARGET=aarch64-unknown-dinoforge', '-DCMAKE_CXX_COMPILER_TARGET=aarch64-unknown-dinoforge',
                '-DCMAKE_SYSROOT=/sdk/sysroot', '-DCMAKE_CXX_STANDARD=23', '-DCMAKE_CXX_STANDARD_REQUIRED=ON'
              ], env: { DINOFORGE_OS: '1', TERM: 'xterm-256color', PATH: '/bin:/apps/firefox:/apps', DINOFORGE_SYSROOT: '/sdk/sysroot', CC: '/bin/clang', CXX: '/bin/clang++', CMAKE_GENERATOR: 'Ninja' } },
              '/workspace/app', 120, 32, '11',
              { DINOFORGE_OS: '1', TERM: 'xterm-256color', PATH: '/bin:/apps/firefox:/apps', DINOFORGE_SYSROOT: '/sdk/sysroot', CC: '/bin/clang', CXX: '/bin/clang++', CMAKE_GENERATOR: 'Ninja' },
              { DINOFORGE_OS: '1', TERM: 'xterm-256color', PATH: '/bin:/apps/firefox:/apps', DINOFORGE_SYSROOT: '/sdk/sysroot', CC: '/bin/clang', CXX: '/bin/clang++', CMAKE_GENERATOR: 'Ninja' },
              { shellIntegration: { enabled: false }, windowsEnableConpty: false }, false, 'ws1', 'app'
            ]));
          } else if (Array.isArray(hdr) && hdr[0] === 201 && hdr[1] === 3) {
            console.log('[smoke-pty-createProcess-reply]', Date.now() - t0, body);
            ch.send(encodeIpc([100, 4, 'ptyHost', 'start'], [body]));
          } else if (Array.isArray(hdr) && hdr[0] === 201 && hdr[1] === 4) {
            console.log('[smoke-pty-start-reply]', Date.now() - t0, body);
          } else if (Array.isArray(hdr) && hdr[0] === 204 && hdr[1] === 2) {
            console.log('[smoke-pty-process-exit]', Date.now() - t0, body);
            if (!body || body.event !== 0) {
              try { console.log('[smoke-cmake-log]', fs.readFileSync('/workspace/app/build/CMakeFiles/CMakeConfigureLog.yaml', 'utf8').slice(-2000)); } catch {}
              clearTimeout(timer); ch.kill(); resolve(false);
            } else {
              ok = true; clearTimeout(timer); ch.kill(); resolve(true);
            }
          }
        });
        ch.on('error', (err) => console.log('[smoke-pty-error]', Date.now() - t0, err));
        ch.on('exit', (code, sig) => { console.log('[smoke-pty-exit]', Date.now() - t0, code, sig); clearTimeout(timer); resolve(ok); });
      });
      console.log('[smoke] ptyHost result=' + gotPtyHost);
      if (!gotPtyHost) throw new Error('ptyHost createProcess+start failed');
      console.log('B2U5_SERVER_SMOKE_OK');
      p.kill('SIGKILL');
      process.exit(0);
    } catch (e) {
      console.error('B2U5_SERVER_SMOKE_FAIL', e);
      p.kill('SIGKILL');
      process.exit(1);
    }
  });
  probe.on('error', () => { probing = false; });
}, 100);
""",
            encoding="utf-8",
        )

    sdk_inc_dst = rootfs_dst / "sdk" / "include" / "dinoforge"
    sdk_inc_dst.mkdir(parents=True, exist_ok=True)
    abi_src = repo / "runtime" / "sdk" / "cpp" / "include" / "dinoforge" / "abi.h"
    if abi_src.is_file() and not (sdk_inc_dst / "abi.h").exists():
        shutil.copy2(abi_src, sdk_inc_dst / "abi.h")

    inodes = count_inodes(rootfs_dst)
    print(f"[b2u5:{args.arch}] Staged rootfs inode count: {inodes} / 4096", flush=True)
    if inodes >= 4096:
        raise RuntimeError(f"DinoFS inode count {inodes} >= 4096!")

    # 8. Build isolated DinoFS image + NVMe scratch disk
    disk_img = work_dir / "dinofs.img"
    xtask_bin = repo / "target" / "debug" / "xtask"
    mkfs_cmd = [str(xtask_bin)] if xtask_bin.is_file() else ["cargo", "run", "-p", "xtask", "--"]
    mkfs_cmd += ["mkfs", "--out", str(disk_img), "--disk-mb", str(args.disk_mb), "--rootfs", str(rootfs_dst)]
    subprocess.run(mkfs_cmd, cwd=repo, check=True)

    nvme_src = forge_dir / "nvme-disk.img"
    nvme_dst = work_dir / "nvme-disk.img"
    if not nvme_dst.exists():
        if nvme_src.is_file():
            shutil.copy2(nvme_src, nvme_dst)
        else:
            nvme_dst.write_bytes(b"DINOFORGE_NVME_2.0_OK" + b"\x00" * (2 * 1024 * 1024 - 19))

    qmp_sock = work_dir / "qmp.sock"
    if qmp_sock.exists():
        qmp_sock.unlink()

    qemu_bin = os.environ.get("QEMU_BIN", f"/opt/homebrew/bin/qemu-system-{args.arch}")
    if not os.path.exists(qemu_bin):
        qemu_bin = f"qemu-system-{args.arch}"

    use_tcg = args.tcg or os.environ.get("DINOFORGE_QEMU_TCG") == "1"

    if args.arch == "aarch64":
        bios = "/opt/homebrew/share/qemu/edk2-aarch64-code.fd"
        accel_args = (
            ["-accel", "tcg", "-cpu", "max"]
            if use_tcg
            else ["-accel", "hvf", "-cpu", "host"]
        )
        cmd = [
            qemu_bin,
            *accel_args,
            "-machine", "virt,gic-version=3,highmem=on",
            "-smp", str(args.smp),
            "-m", f"{args.ram}M",
            "-no-reboot",
            "-bios", bios,
            "-device", "virtio-keyboard-pci,disable-legacy=on,disable-modern=off",
            "-device", "virtio-tablet-pci,disable-legacy=on,disable-modern=off",
            "-vga", "none",
            "-device", "virtio-gpu-pci,disable-legacy=on,disable-modern=off",
            "-device", "virtio-scsi-pci,id=scsi0",
            "-drive", f"if=none,id=esp,format=raw,file=fat:rw:{esp_dst}",
            "-device", "scsi-hd,drive=esp,bus=scsi0.0",
            "-drive", f"if=none,id=blk0,driver=raw,snapshot=on,file.driver=file,file.filename={disk_img},file.locking=off",
            "-device", "virtio-blk-pci,drive=blk0,disable-legacy=on,disable-modern=off",
            "-drive", f"if=none,id=nvme0,driver=raw,snapshot=on,file.driver=file,file.filename={nvme_dst},file.locking=off",
            "-device", "nvme,drive=nvme0,serial=DINOFORGEARM1",
            "-netdev", "user,id=net0",
            "-device", "virtio-net-pci,netdev=net0,disable-legacy=on,disable-modern=off",
            "-display", "none",
            "-serial", "stdio",
        ]
    else:
        ovmf_code = "/opt/homebrew/share/qemu/edk2-x86_64-code.fd"
        ovmf_vars_src = forge_dir / "ovmf-vars.fd"
        if not ovmf_vars_src.is_file():
            ovmf_vars_src = Path("/opt/homebrew/share/qemu/edk2-i386-vars.fd")
        ovmf_vars = work_dir / "ovmf-vars.fd"
        shutil.copy2(ovmf_vars_src, ovmf_vars)
        cmd = [
            qemu_bin,
            "-machine", "q35",
            "-cpu", "max",
            "-smp", str(args.smp),
            "-m", f"{args.ram}M",
            "-no-reboot",
            "-drive", f"if=pflash,format=raw,readonly=on,file={ovmf_code}",
            "-drive", f"if=pflash,format=raw,file={ovmf_vars}",
            "-device", "virtio-keyboard-pci,disable-legacy=on,disable-modern=off",
            "-device", "virtio-tablet-pci,disable-legacy=on,disable-modern=off",
            "-vga", "none",
            "-device", "virtio-gpu-pci,disable-legacy=on,disable-modern=off",
            "-drive", f"format=raw,file=fat:rw:{esp_dst}",
            "-drive", f"if=none,id=blk0,driver=raw,snapshot=on,file.driver=file,file.filename={disk_img},file.locking=off",
            "-device", "virtio-blk-pci,drive=blk0,disable-legacy=on,disable-modern=off",
            "-drive", f"if=none,id=nvme0,driver=raw,snapshot=on,file.driver=file,file.filename={nvme_dst},file.locking=off",
            "-device", "nvme,drive=nvme0,serial=DINOFORGE001",
            "-netdev", "user,id=net0",
            "-device", "virtio-net-pci,netdev=net0,disable-legacy=on,disable-modern=off",
            "-display", "none",
            "-serial", "stdio",
        ]

    return work_dir, cmd, qmp_sock, (work_dir / "serial.log")


def run_once(repo: Path, args: argparse.Namespace) -> int:
    work_dir, launch_cmd, qmp_sock, serial_log = stage_work_dir(repo, args)
    ppm_path = work_dir / "vscode-real-e2e.ppm"
    png_path = work_dir / "vscode-real-e2e.png"
    if args.phase in ("workbench", "all"):
        for p in (ppm_path, png_path):
            if p.exists():
                p.unlink()

    qmp_host_sock, qmp_qemu_sock = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
    qmp_qemu_sock.set_inheritable(True)
    launch_cmd = launch_cmd + [
        "-chardev", f"socket,id=qmp0,fd={qmp_qemu_sock.fileno()}",
        "-mon", "chardev=qmp0,mode=control",
    ]

    master, slave = pty.openpty()
    proc = subprocess.Popen(
        launch_cmd,
        cwd=repo,
        stdin=slave,
        stdout=slave,
        stderr=subprocess.STDOUT,
        pass_fds=(qmp_qemu_sock.fileno(),),
        preexec_fn=os.setsid,
    )
    os.close(slave)
    qmp_qemu_sock.close()

    qmp: QmpClient | None = None
    qmp_last_err = ""
    buf = bytearray()
    buf_lock = threading.Lock()
    serial_wake = threading.Event()
    serial_eof = threading.Event()
    ran_preflight = False
    preflight_passed = False
    launched_sessiond = False
    pending_modal_clicks: dict[str, tuple[str, float]] = {}
    seen_markers: set[str] = set()
    captured_screenshot = False
    workbench_failed = False
    hvf_isv_hit = False
    stall_dumped = False
    seen_kern_fault_pids: set[str] = set()
    pending_fatal_reason: str | None = None
    pending_fatal_at = 0.0
    completed_lines: list[str] = []
    line_cursor = 0
    start = time.monotonic()
    last_serial_ts = start
    last_hb_ts = 0.0

    line_acc = ""

    def _drain_serial() -> None:
        nonlocal last_serial_ts, last_hb_ts, line_acc
        try:
            while True:
                try:
                    chunk = os.read(master, 8192)
                except OSError:
                    break
                if not chunk:
                    break
                with buf_lock:
                    buf.extend(chunk)
                    line_acc += chunk.decode("utf-8", errors="ignore")
                    while "\n" in line_acc:
                        ln, line_acc = line_acc.split("\n", 1)
                        ln_s = ln.strip()
                        if not ln_s:
                            continue
                        completed_lines.append(ln_s)
                        if "[vscode-wb-hb]" in ln_s or "[upstream-hb]" in ln_s or "_pipeSockets s2c" in ln_s:
                            last_hb_ts = time.monotonic()
                        else:
                            last_serial_ts = time.monotonic()
                sys.stdout.buffer.write(chunk)
                sys.stdout.buffer.flush()
                serial_wake.set()
        finally:
            serial_eof.set()
            serial_wake.set()

    serial_thread = threading.Thread(target=_drain_serial, daemon=True)
    serial_thread.start()

    try:
        processed_len = 0
        while time.monotonic() - start < float(args.timeout):
            if proc.poll() is not None and serial_eof.is_set():
                break
            wait_s = 0.25
            if pending_fatal_reason is not None:
                wait_s = max(0.01, (pending_fatal_at + 0.25) - time.monotonic())
            serial_wake.wait(wait_s)
            serial_wake.clear()
            with buf_lock:
                cur_len = len(buf)
                has_new = cur_len > processed_len
                if has_new:
                    processed_len = cur_len
                text = buf.decode("utf-8", errors="replace") if (has_new or args.phase in ("workbench", "all")) else ""
                new_lines = completed_lines[line_cursor:]
                line_cursor = len(completed_lines)
                cur_last_serial_ts = last_serial_ts
                cur_last_hb_ts = last_hb_ts
            for ln_s in new_lines:
                if any(mk in ln_s for mk in IMMEDIATE_FATAL_MARKERS):
                    pending_fatal_reason = ln_s
                    pending_fatal_at = time.monotonic() - 1.0
                    break
                if pending_fatal_reason is None and is_fatal_kernel_fault_line(ln_s, seen_kern_fault_pids):
                    pending_fatal_reason = ln_s
                    pending_fatal_at = time.monotonic()
            if pending_fatal_reason is not None and (time.monotonic() - pending_fatal_at) >= 0.25:
                print(f"\n[run-qemu-ide-e2e] FATAL FAIL-FAST: {pending_fatal_reason}", file=sys.stderr, flush=True)
                workbench_failed = True
                break
            if has_new:
                if "hv_vcpu_run" in text or "HV_ERROR" in text or ("isv" in text.lower() and "assertion failed" in text.lower()):
                    hvf_isv_hit = True
                if "B2U5_IDE_PREFLIGHT_FAILED" in text and text.rstrip().endswith("dinoforge>"):
                    break
                if "B2U5_IDE_PREFLIGHT_PASSED" in text:
                    preflight_passed = True
                    if args.phase == "preflight" and "dinoforge> " in text[text.rfind("B2U5_IDE_PREFLIGHT_PASSED"):]:
                        break
                if args.phase == "server-smoke":
                    if not ran_preflight and "managed_units=2" in text:
                        ran_preflight = True
                        os.write(master, b"\n/bin/node /tests/b2u5_server_smoke.js\n")
                    if "B2U5_SERVER_SMOKE_OK" in text and "dinoforge> " in text[text.rfind("B2U5_SERVER_SMOKE_OK"):]:
                        preflight_passed = True
                        break
                    if "B2U5_SERVER_SMOKE_FAIL" in text and "dinoforge> " in text[text.rfind("B2U5_SERVER_SMOKE_FAIL"):]:
                        break

                if args.phase in ("preflight", "all"):
                    if not ran_preflight and "managed_units=2" in text:
                        ran_preflight = True
                        os.write(master, b"\n/bin/node /tests/b2u5_ide_preflight.js\n")
                    if ran_preflight and not launched_sessiond and preflight_passed and args.phase == "all":
                        idx = text.rfind("B2U5_IDE_PREFLIGHT_PASSED")
                        if "dinoforge> " in text[idx:]:
                            launched_sessiond = True
                            os.write(master, b"/services/sessiond --daemon --skip-oobe --launch /apps/vscode/bin/dinoforge-vscode-host\n")
                else:
                    if not launched_sessiond and "managed_units=2" in text:
                        launched_sessiond = True
                        os.write(master, b"\n/services/sessiond --daemon --skip-oobe --launch /apps/vscode/bin/dinoforge-vscode-host\n")

                if qmp is None:
                    qr, _, _ = select.select([qmp_host_sock], [], [], 0)
                    if qr:
                        try:
                            qmp = QmpClient(timeout=30.0, sock=qmp_host_sock)
                        except Exception as exc:
                            if str(exc) != qmp_last_err:
                                qmp_last_err = str(exc)
                                print(f"\n[run-qemu-ide-e2e] QMP connect deferred: {exc}", flush=True)
                            qmp = None

                for key, marker in HOST_MARKERS:
                    if key not in seen_markers and marker in text:
                        seen_markers.add(key)

            if args.phase in ("workbench", "all"):
                if qmp is None:
                    qr, _, _ = select.select([qmp_host_sock], [], [], 0)
                    if qr:
                        try:
                            qmp = QmpClient(timeout=30.0, sock=qmp_host_sock)
                        except Exception as exc:
                            if str(exc) != qmp_last_err:
                                qmp_last_err = str(exc)
                                print(f"\n[run-qemu-ide-e2e] QMP connect deferred: {exc}", flush=True)
                            qmp = None

                text_now = text
                if qmp is not None:
                    now = time.monotonic()
                    queued_apps: dict[str, str] = {}
                    for qm in re.finditer(r"Consent PROMPT queued req_id=(\d+) app=(\S+)", text_now):
                        queued_apps[qm.group(1)] = qm.group(2)
                    for m in re.finditer(r"Showing Sandbox Consent Modal for req_id=(\d+)(?:\s+app=(\S+))?", text_now):
                        rid = m.group(1)
                        app_name = m.group(2) or queued_apps.get(rid, "")
                        if not app_name:
                            continue
                        if re.search(rf"(?:APPROVED|DENIED) consent prompt req_id={rid}\b", text_now):
                            pending_modal_clicks.pop(rid, None)
                            continue
                        last = pending_modal_clicks.get(rid)
                        if last is None:
                            pending_modal_clicks[rid] = (app_name, now - 2.15)
                        elif now - last[1] >= 2.5:
                            if app_name in ("sessiond", "firefox", "vscode-host", "vscode", "org.dinoforge.vscode"):
                                qmp.mouse_click_abs(748, 478)
                            else:
                                qmp.mouse_click_abs(532, 478)
                            pending_modal_clicks[rid] = (app_name, now)

                if any(
                    err_mk in text_now
                    for err_mk in (
                        "[vscode-node] E2E_WORKBENCH_FAIL",
                        "FIREFOX_E2E_FAIL",
                        "[vscode-host] Authenticated Node/ExtHost preflight failed!",
                        "[vscode-host] Dual-process libxul.so sharing verification failed!",
                        "[vscode-upstream] exited code=",
                    )
                ):
                    workbench_failed = True
                    break

                if (
                    not stall_dumped
                    and qmp is not None
                    and "[vscode-host] Starting dinoforge-vscode-host" in text_now
                    and not captured_screenshot
                ):
                    stall_thresh = 25.0 if "Served upstream microsoft/vscode workbench.html" not in text_now else (180.0 if cur_last_hb_ts > 0.0 else 35.0)
                    hb_stalled = (cur_last_hb_ts > 0.0) and ((time.monotonic() - cur_last_hb_ts) >= 35.0)
                    if (time.monotonic() - cur_last_serial_ts >= stall_thresh) or hb_stalled:
                        stall_dumped = True
                        why_stall = f"upstream_hb silent {time.monotonic() - cur_last_hb_ts:.1f}s" if hb_stalled else f"{stall_thresh:.0f}s silent after vscode-host start"
                        print(f"\n[run-qemu-ide-e2e] QMP STALL DIAGNOSTIC ({why_stall}):", flush=True)
                        try:
                            cpus_resp = qmp.command("human-monitor-command", {"command-line": "info cpus"})
                            print("=== info cpus ===\n" + str(cpus_resp.get("return", "")), flush=True)
                            regs_resp = qmp.command("human-monitor-command", {"command-line": "info registers -a"})
                            regs_txt = str(regs_resp.get("return", ""))
                            print("=== info registers -a ===\n" + regs_txt, flush=True)
                            k_addrs = sorted(set(re.findall(r"0?x?(ffff[0-9a-fA-F]{12})", regs_txt)))
                            kernel_elf = repo / "target" / "forge" / f"qemu-{args.arch}" / "esp" / "EFI" / "DINOFORGE" / "KERNEL.ELF"
                            addr2line = shutil.which("llvm-addr2line") or "/opt/homebrew/opt/llvm@21/bin/llvm-addr2line"
                            if k_addrs and kernel_elf.is_file() and os.path.isfile(addr2line):
                                sym = subprocess.run(
                                    [addr2line, "-f", "-i", "-e", str(kernel_elf), *[f"0x{a}" for a in k_addrs]],
                                    capture_output=True, text=True, check=False,
                                )
                                print("=== llvm-addr2line ===\n" + sym.stdout, flush=True)
                        except Exception as exc:
                            print(f"[run-qemu-ide-e2e] QMP stall diagnostic failed: {exc}", flush=True)
                        break

                if len(seen_markers) == len(HOST_MARKERS) and not pending_modal_clicks and qmp is not None:
                    qmp.screendump(ppm_path)
                    ncolors = count_workbench_colors(ppm_path)
                    w, h = ppm_to_png(ppm_path, png_path)
                    print(f"\n[run-qemu-ide-e2e] Event-driven capture {png_path} ({w}x{h}, interior_colors={ncolors})", flush=True)
                    captured_screenshot = True
                    break

        if not captured_screenshot and args.phase in ("workbench", "all") and qmp is not None:
            try:
                qmp.screendump(ppm_path)
                w, h = ppm_to_png(ppm_path, png_path)
                print(f"\n[run-qemu-ide-e2e] Diagnostic screendump saved to {png_path} ({w}x{h})", flush=True)
            except Exception as exc:
                print(f"\n[run-qemu-ide-e2e] Diagnostic screendump skipped: {exc}", flush=True)
        with buf_lock:
            serial_log.write_bytes(bytes(buf))
        if not workbench_failed and ((args.phase in ("preflight", "server-smoke") and preflight_passed) or captured_screenshot):
            print(f"[run-qemu-ide-e2e:{args.arch}] ALL_IDE_AND_WORKBENCH_OK", flush=True)
            return 0

        missing = [k for k, _ in HOST_MARKERS if k not in seen_markers]
        print(
            f"\n[run-qemu-ide-e2e:{args.arch}] FAILED phase={args.phase} ran_preflight={ran_preflight} preflight_passed={preflight_passed} launched_sessiond={launched_sessiond} missing={missing} hvf_isv_hit={hvf_isv_hit}",
            file=sys.stderr,
            flush=True,
        )
        return 2 if hvf_isv_hit else 1
    finally:
        if qmp is not None:
            qmp.quit()
        try:
            os.close(master)
        except OSError:
            pass
        if proc.poll() is None:
            try:
                os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
                proc.wait(timeout=5)
            except Exception:
                try:
                    os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
                    proc.wait(timeout=2)
                except Exception:
                    pass
        if qmp_sock.exists():
            try:
                qmp_sock.unlink()
            except OSError:
                pass


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--arch", choices=["aarch64", "x86_64"], default="aarch64")
    parser.add_argument("--phase", choices=["preflight", "server-smoke", "workbench", "all"], default="workbench")
    parser.add_argument("--ram", type=int, default=4096)
    parser.add_argument("--smp", type=int, default=4)
    parser.add_argument("--disk-mb", type=int, default=2048)
    parser.add_argument("--timeout", type=int, default=240)
    parser.add_argument("--tcg", action="store_true")
    parser.add_argument("--stage-only", action="store_true")
    args = parser.parse_args()

    repo = Path(__file__).resolve().parents[3]
    if args.stage_only:
        work_dir, _, _, _ = stage_work_dir(repo, args)
        print(f"[run-qemu-ide-e2e:{args.arch}] Staged work dir cleanly: {work_dir}", flush=True)
        return 0
    return run_once(repo, args)


if __name__ == "__main__":
    raise SystemExit(main())
