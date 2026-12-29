#!/usr/bin/env python3
"""
End-to-end QEMU verification harness for dinoforge-vscode-host (Milestone dinoforgeos-b2u.3).
Stages isolated target/b2u3-work/qemu-{aarch64,x86_64} rootfs with:
  - /apps/firefox/{firefox,libxul.so,omni.ja,browser/omni.ja,libnspr4.so,libnss3.so,...}
  - /bin/node + /lib/libuv.so + /bin/rg + VS Code N-API addons
  - /bin/dinoforge-vscode-host (real Gecko + WebRender-on-Loom host)
Boots DinoForgeOS (1280x800 VirtIO-GPU, QMP socket, --ram 3072 --disk-mb 2048 --timeout 240),
launches `/services/sessiond --daemon --skip-oobe --launch /bin/dinoforge-vscode-host`,
verifies all serial markers + dual-process libxul.so .text sharing + authenticated Node/ExtHost IPC
+ Gecko DOM render, and captures `vscode-host-e2e.png` via QMP screendump.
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
import time
import zlib
from pathlib import Path


REQUIRED_MARKERS = [
    ("token_gen", "[vscode-host] Generated 256-bit DF_SYS_GETRANDOM session token"),
    ("node_spawn", "[vscode-host] Spawned /bin/node workbench server"),
    ("http_auth", "[vscode-host] Loopback HTTP auth check: unauth=401 bad_tkn=403 exthost_ping=200"),
    ("libxul_load", "[vscode-host] Loaded /apps/firefox/libxul.so .text"),
    ("libxul_share", "[vscode-host] Dual-process libxul.so .text sharing verified"),
    ("window_handle", "Created WindowHandle"),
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
            if sock_path is None:
                raise ValueError("Either sock_path or sock is required")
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
        _ = self._recv_json()  # QMP greeting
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
    """Counts distinct quantized RGB colors inside the DfWindowHandle interior."""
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
            elif b == 35:  # '#'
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
    pos += 1  # single whitespace byte before pixel stream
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
            s_file = Path(root) / f
            d_file = target_dir / f
            shutil.copy2(s_file, d_file)


def stage_work_dir(repo: Path, args: argparse.Namespace) -> tuple[Path, list[str], Path, Path]:
    forge_dir = repo / "target" / "forge" / f"qemu-{args.arch}"
    if not (forge_dir / "esp").is_dir() or not (forge_dir / "rootfs").is_dir():
        raise RuntimeError(
            f"Missing {forge_dir}/{{esp,rootfs}}. Build first with: "
            f"cargo run -p xtask -- build --profile qemu-{args.arch}"
        )

    work_dir = repo / "target" / "b2u3-work" / f"qemu-{args.arch}"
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
        "bin",
        "lib",
        "lib/node_modules",
        "usr/lib/node_modules",
        "tmp",
        "tests",
        "apps/firefox",
        "apps/vscode-host",
        "etc/ssl/certs",
    ):
        (rootfs_dst / rel).mkdir(parents=True, exist_ok=True)

    # 1. Stage Firefox + libxul.so + omni.ja + NSS/NSPR + TLS certs from ports/firefox/out/<arch>
    ff_out = repo / "ports" / "firefox" / "out" / args.arch
    stage_overlay_tree(ff_out / "apps" / "firefox", rootfs_dst / "apps" / "firefox")
    if (ff_out / "etc").is_dir():
        stage_overlay_tree(ff_out / "etc", rootfs_dst / "etc")
    if (ff_out / "lib").is_dir():
        for item in (ff_out / "lib").iterdir():
            if item.is_file():
                shutil.copy2(item, rootfs_dst / "lib" / item.name)

    # 2. Ensure sysroot runtime libraries (including libuv.so for /bin/node)
    sysroot_lib = repo / "runtime" / "sdk" / "sysroot" / args.arch / "lib"
    for libname in ("ld-dino.so", "libc.so", "libunwind.so.1", "libc++abi.so.1", "libc++.so.1", "libuv.so"):
        src_p = sysroot_lib / libname
        if src_p.is_file():
            shutil.copy2(src_p, rootfs_dst / "lib" / libname)

    # 3. Stage /bin/node
    node_bin = repo / "ports" / "node" / "dist" / args.arch / "bin" / "node"
    if not node_bin.is_file():
        raise FileNotFoundError(f"Missing Node binary: {node_bin}")
    shutil.copy2(node_bin, rootfs_dst / "bin" / "node")
    os.chmod(rootfs_dst / "bin" / "node", 0o755)

    # 4. Stage genuine /apps/vscode bundle (workbench_server.js + upstream out-workbench + dinoforge-vscode-host + rg + addons)
    pkg_script = repo / "ports" / "vscode" / "scripts" / "package-vscode-app.sh"
    subprocess.run([str(pkg_script), args.arch, str(rootfs_dst / "apps" / "vscode")], cwd=repo, check=True)
    (rootfs_dst / "apps" / "vscode" / "server" / ".e2e").write_text("1\n", encoding="utf-8")

    vs_out = repo / "ports" / "vscode" / "out" / args.arch
    host_bin = vs_out / "bin" / "dinoforge-vscode-host"
    if not host_bin.is_file():
        raise FileNotFoundError(f"Missing host binary: {host_bin} (run ports/vscode/scripts/build-host.sh)")
    shutil.copy2(host_bin, rootfs_dst / "bin" / "dinoforge-vscode-host")
    os.chmod(rootfs_dst / "bin" / "dinoforge-vscode-host", 0o755)
    shutil.copy2(host_bin, rootfs_dst / "apps" / "vscode-host" / "dinoforge-vscode-host")
    os.chmod(rootfs_dst / "apps" / "vscode-host" / "dinoforge-vscode-host", 0o755)
    (rootfs_dst / "apps" / "vscode-host" / "manifest.toml").write_text(
        'id = "org.dinoforge.vscode.host"\n'
        'name = "VS Code Host"\n'
        'exec = "/apps/vscode-host/dinoforge-vscode-host"\n'
        'category = "development"\n'
        'services = ["fs", "ipc", "window", "proc", "gpu"]\n'
        'allow_paths = ["apps/", "bin/", "lib/", "usr/", "etc/", "home/", "tmp/", "run/", "sdk/", "workspace/"]\n'
        'allow_net = false\n'
        'allow_devices = ["gpu"]\n'
        'max_vmo_mib = 1024\n',
        encoding="utf-8",
    )

    rg_bin = vs_out / "bin" / "rg"
    if rg_bin.is_file():
        shutil.copy2(rg_bin, rootfs_dst / "bin" / "rg")
        os.chmod(rootfs_dst / "bin" / "rg", 0o755)

    nm_src = vs_out / "lib" / "node_modules"
    if nm_src.is_dir():
        stage_overlay_tree(nm_src, rootfs_dst / "lib" / "node_modules")
    addons_src = vs_out / "node_addons"
    if addons_src.is_dir():
        stage_overlay_tree(addons_src, rootfs_dst / "usr" / "lib" / "node_modules")

    # 5. Ensure /sdk/include/dinoforge/abi.h exists as sample workspace content
    sdk_inc_dst = rootfs_dst / "sdk" / "include" / "dinoforge"
    sdk_inc_dst.mkdir(parents=True, exist_ok=True)
    abi_src = repo / "runtime" / "sdk" / "cpp" / "include" / "dinoforge" / "abi.h"
    if abi_src.is_file() and not (sdk_inc_dst / "abi.h").exists():
        shutil.copy2(abi_src, sdk_inc_dst / "abi.h")

    # 6. Build isolated DinoFS image + NVMe scratch disk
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
            "-smp", "4",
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
            "-smp", "4",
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
    ppm_path = work_dir / "vscode-host-e2e.ppm"
    png_path = work_dir / "vscode-host-e2e.png"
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
    buf = bytearray()
    launched_sessiond = False
    pending_modal_clicks: dict[str, tuple[str, float]] = {}
    seen_markers: set[str] = set()
    captured_screenshot = False
    hvf_isv_hit = False
    fatal_failed = False
    seen_kern_fault_pids: set[str] = set()
    pending_fatal_reason: str | None = None
    pending_fatal_at = 0.0
    line_acc = ""
    start = time.monotonic()

    try:
        while time.monotonic() - start < float(args.timeout):
            if proc.poll() is not None:
                break
            wait_s = 0.25
            if pending_fatal_reason is not None:
                wait_s = max(0.01, (pending_fatal_at + 0.25) - time.monotonic())
            r, _, _ = select.select([master], [], [], wait_s)
            if r:
                try:
                    chunk = os.read(master, 8192)
                except OSError:
                    break
                if not chunk:
                    break
                buf.extend(chunk)
                sys.stdout.buffer.write(chunk)
                sys.stdout.buffer.flush()

                line_acc += chunk.decode("utf-8", errors="ignore")
                while "\n" in line_acc:
                    ln, line_acc = line_acc.split("\n", 1)
                    ln_s = ln.strip()
                    if not ln_s:
                        continue
                    if any(mk in ln_s for mk in IMMEDIATE_FATAL_MARKERS):
                        pending_fatal_reason = ln_s
                        pending_fatal_at = time.monotonic() - 1.0
                        break
                    if pending_fatal_reason is None and is_fatal_kernel_fault_line(ln_s, seen_kern_fault_pids):
                        pending_fatal_reason = ln_s
                        pending_fatal_at = time.monotonic()

                text = buf.decode("utf-8", errors="replace")
                if "hv_vcpu_run" in text or "HV_ERROR" in text or "hvf_handle_exception" in text or "(!s1ptw)" in text:
                    hvf_isv_hit = True

                if not launched_sessiond and "loom-rt: isa=" in text and text.endswith("dinoforge> "):
                    launched_sessiond = True
                    cmd_str = "/services/sessiond --daemon --skip-oobe --launch /apps/vscode/bin/dinoforge-vscode-host\n"
                    os.write(master, cmd_str.encode("utf-8"))

                if qmp is None:
                    qr, _, _ = select.select([qmp_host_sock], [], [], 0)
                    if qr:
                        try:
                            qmp = QmpClient(timeout=30.0, sock=qmp_host_sock)
                        except Exception:
                            qmp = None

                for key, marker in REQUIRED_MARKERS:
                    if key not in seen_markers and marker in text:
                        seen_markers.add(key)

            if pending_fatal_reason is not None and (time.monotonic() - pending_fatal_at) >= 0.25:
                print(f"\n[run-qemu-host-test] FATAL FAIL-FAST: {pending_fatal_reason}", file=sys.stderr, flush=True)
                fatal_failed = True
                break

            # Handle PendingConsentQueue modals via real QMP mouse clicks (runs every tick, even if serial is quiet):
            # Deny stale boot-smoke modals (app=auto / app=demo), Allow Gecko net consent (app=firefox / app=vscode-host).
                if qmp is None:
                    qr, _, _ = select.select([qmp_host_sock], [], [], 0)
                    if qr:
                        try:
                            qmp = QmpClient(timeout=30.0, sock=qmp_host_sock)
                        except Exception:
                            qmp = None
            if qmp is not None:
                text_now = buf.decode("utf-8", errors="replace")
                now = time.monotonic()
                queued_apps: dict[str, str] = {}
                for qm in re.finditer(r"Consent PROMPT queued req_id=(\d+) app=(\S+)", text_now):
                    queued_apps[qm.group(1)] = qm.group(2)
                for m in re.finditer(r"Showing Sandbox Consent Modal for req_id=(\d+)(?:\s+app=(\S+))?", text_now):
                    rid = m.group(1)
                    app_name = m.group(2) or queued_apps.get(rid, "")
                    resolved = bool(
                        re.search(rf"(?:APPROVED|DENIED) consent prompt req_id={rid}\b", text_now)
                    )
                    if resolved:
                        pending_modal_clicks.pop(rid, None)
                        continue
                    last = pending_modal_clicks.get(rid)
                    if last is None:
                        # Give sessiond 0.35s to paint the modal and arm hit-testing before first click
                        pending_modal_clicks[rid] = (app_name, now - 2.15)
                    elif now - last[1] >= 2.5:
                        if app_name in ("sessiond", "firefox", "vscode-host", "vscode", "org.dinoforge.vscode"):
                            qmp.mouse_click_abs(748, 478)
                        else:
                            qmp.mouse_click_abs(532, 478)
                        pending_modal_clicks[rid] = (app_name, now)

            if (
                len(seen_markers) == len(REQUIRED_MARKERS)
                and not pending_modal_clicks
                and not captured_screenshot
                and qmp is not None
            ):
                qmp.screendump(ppm_path)
                ncolors = count_workbench_colors(ppm_path)
                w, h = ppm_to_png(ppm_path, png_path)
                print(
                    f"\n[run-qemu-host-test] Event-driven capture {png_path} ({w}x{h}, interior_colors={ncolors})",
                    flush=True,
                )
                captured_screenshot = True
                break

        serial_log.write_bytes(bytes(buf))
        if captured_screenshot and not fatal_failed:
            print(f"[run-qemu-host-test:{args.arch}] ALL_MARKERS_AND_SCREENSHOT_OK", flush=True)
            return 0

        missing = [k for k, _ in REQUIRED_MARKERS if k not in seen_markers]
        print(
            f"\n[run-qemu-host-test:{args.arch}] FAILED missing={missing} hvf_isv_hit={hvf_isv_hit}",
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
    parser.add_argument("--ram", type=int, default=3072)
    parser.add_argument("--disk-mb", type=int, default=2048)
    parser.add_argument("--timeout", type=int, default=240)
    parser.add_argument("--tcg", action="store_true")
    args = parser.parse_args()

    repo = Path(__file__).resolve().parents[3]
    rc = run_once(repo, args)
    if rc == 2 and args.arch == "aarch64" and not args.tcg:
        print("[run-qemu-host-test] HVF hit Darwin isv assert; retrying cleanly with --tcg", flush=True)
        args.tcg = True
        rc = run_once(repo, args)
    return rc


if __name__ == "__main__":
    raise SystemExit(main())
