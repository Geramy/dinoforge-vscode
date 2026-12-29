#!/usr/bin/env python3
"""
Boots DinoForgeOS in isolated target/b2u2-work/qemu-{aarch64,x86_64} with --ram 2048 --timeout 120,
stages /bin/node, /lib/libuv.so, dinoforge-pty.node, dinoforge-fs-watcher.node, spdlog.node,
/bin/rg, and /sdk/include samples, and verifies:
  1. /bin/node /tests/addons_qemu_test.js
  2. /bin/rg --json "DF_SYS_TASK_SPAWN_EX" /sdk
Guarantees zero stray qemu-system-* processes on exit.
"""

import argparse
import os
import pty
import select
import shutil
import signal
import subprocess
import sys
import time


def stage_and_build_qemu_cmd(repo: str, args: argparse.Namespace) -> list[str]:
    forge_dir = os.path.join(repo, "target", "forge", f"qemu-{args.arch}")
    work_dir = os.path.join(repo, "target", "b2u2-work", f"qemu-{args.arch}")
    os.makedirs(work_dir, exist_ok=True)

    esp_src = os.path.join(forge_dir, "esp")
    esp_dst = os.path.join(work_dir, "esp")
    if os.path.exists(esp_dst):
        shutil.rmtree(esp_dst)
    shutil.copytree(esp_src, esp_dst)

    rootfs_src = os.path.join(forge_dir, "rootfs")
    rootfs_dst = os.path.join(work_dir, "rootfs")
    if os.path.exists(rootfs_dst):
        shutil.rmtree(rootfs_dst)
    shutil.copytree(rootfs_src, rootfs_dst)

    # Stage runtime libraries from sysroot
    sysroot_lib = os.path.join(repo, "runtime", "sdk", "sysroot", args.arch, "lib")
    dst_bin = os.path.join(rootfs_dst, "bin")
    dst_lib = os.path.join(rootfs_dst, "lib")
    dst_lib_nm = os.path.join(dst_lib, "node_modules")
    dst_usr_nm = os.path.join(rootfs_dst, "usr", "lib", "node_modules")
    dst_tests = os.path.join(rootfs_dst, "tests")
    dst_tmp = os.path.join(rootfs_dst, "tmp")
    for d in (dst_bin, dst_lib, dst_lib_nm, dst_usr_nm, dst_tests, dst_tmp):
        os.makedirs(d, exist_ok=True)

    for libname in ("ld-dino.so", "libc.so", "libunwind.so.1", "libc++abi.so.1", "libc++.so.1", "libuv.so"):
        src_p = os.path.join(sysroot_lib, libname)
        if os.path.exists(src_p):
            shutil.copy2(src_p, os.path.join(dst_lib, libname))

    # Stage /bin/node
    node_bin = os.path.join(repo, "ports", "node", "dist", args.arch, "bin", "node")
    shutil.copy2(node_bin, os.path.join(dst_bin, "node"))
    os.chmod(os.path.join(dst_bin, "node"), 0o755)

    # Stage /bin/rg and N-API addons from ports/vscode/out/<arch>/
    vs_out = os.path.join(repo, "ports", "vscode", "out", args.arch)
    rg_bin = os.path.join(vs_out, "bin", "rg")
    shutil.copy2(rg_bin, os.path.join(dst_bin, "rg"))
    os.chmod(os.path.join(dst_bin, "rg"), 0o755)

    for addon in ("dinoforge-pty.node", "dinoforge-fs-watcher.node", "spdlog.node"):
        shutil.copy2(os.path.join(vs_out, "lib", "node_modules", addon), os.path.join(dst_lib_nm, addon))

    addons_src = os.path.join(vs_out, "node_addons")
    for entry in os.listdir(addons_src):
        src_entry = os.path.join(addons_src, entry)
        dst_entry = os.path.join(dst_usr_nm, entry)
        if os.path.exists(dst_entry):
            shutil.rmtree(dst_entry)
        shutil.copytree(src_entry, dst_entry)

    # Stage /tests/addons_qemu_test.js
    test_js = os.path.join(repo, "ports", "vscode", "tests", "addons_qemu_test.js")
    shutil.copy2(test_js, os.path.join(dst_tests, "addons_qemu_test.js"))

    # Ensure /sdk/include/dinoforge/abi.h is staged
    sdk_inc_dst = os.path.join(rootfs_dst, "sdk", "include", "dinoforge")
    os.makedirs(sdk_inc_dst, exist_ok=True)
    abi_src = os.path.join(repo, "runtime", "sdk", "cpp", "include", "dinoforge", "abi.h")
    if os.path.exists(abi_src) and not os.path.exists(os.path.join(sdk_inc_dst, "abi.h")):
        shutil.copy2(abi_src, os.path.join(sdk_inc_dst, "abi.h"))

    # Build isolated DinoFS image
    disk_img = os.path.join(work_dir, "v1-disk.img")
    xtask_bin = os.path.join(repo, "target", "debug", "xtask")
    mkfs_cmd = [xtask_bin] if os.path.exists(xtask_bin) else ["cargo", "run", "-p", "xtask", "--"]
    mkfs_cmd += ["mkfs", "--out", disk_img, "--disk-mb", str(args.disk_mb), "--rootfs", rootfs_dst]
    subprocess.run(mkfs_cmd, cwd=repo, check=True)

    nvme_src = os.path.join(forge_dir, "nvme-disk.img")
    nvme_dst = os.path.join(work_dir, "nvme-disk.img")
    if not os.path.exists(nvme_dst):
        if os.path.exists(nvme_src):
            shutil.copy2(nvme_src, nvme_dst)
        else:
            with open(nvme_dst, "wb") as f:
                f.write(b"DINOFORGE_NVME_2.0_OK" + b"\x00" * (2 * 1024 * 1024 - 19))

    qemu_bin = os.environ.get("QEMU_BIN", f"/opt/homebrew/bin/qemu-system-{args.arch}")
    if not os.path.exists(qemu_bin):
        qemu_bin = f"qemu-system-{args.arch}"

    if args.arch == "aarch64":
        bios = "/opt/homebrew/share/qemu/edk2-aarch64-code.fd"
        return [
            qemu_bin,
            "-accel", "hvf",
            "-machine", "virt,gic-version=3,highmem=on",
            "-cpu", "host",
            "-smp", "4",
            "-m", f"{args.ram}M",
            "-no-reboot",
            "-bios", bios,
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

    ovmf_code = "/opt/homebrew/share/qemu/edk2-x86_64-code.fd"
    ovmf_vars_src = os.path.join(forge_dir, "ovmf-vars.fd")
    if not os.path.exists(ovmf_vars_src):
        ovmf_vars_src = "/opt/homebrew/share/qemu/edk2-i386-vars.fd"
    ovmf_vars = os.path.join(work_dir, "ovmf-vars.fd")
    shutil.copy2(ovmf_vars_src, ovmf_vars)
    return [
        qemu_bin,
        "-machine", "q35",
        "-cpu", "max",
        "-smp", "4",
        "-m", f"{args.ram}M",
        "-no-reboot",
        "-drive", f"if=pflash,format=raw,readonly=on,file={ovmf_code}",
        "-drive", f"if=pflash,format=raw,file={ovmf_vars}",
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


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--arch", choices=["aarch64", "x86_64"], default="aarch64")
    parser.add_argument("--timeout", type=int, default=120)
    parser.add_argument("--ram", type=int, default=2048)
    parser.add_argument("--disk-mb", type=int, default=512)
    args = parser.parse_args()

    repo = os.path.abspath(os.path.join(os.path.dirname(__file__), "../../.."))
    launch_cmd = stage_and_build_qemu_cmd(repo, args)

    commands = [
        ("node /tests/addons_qemu_test.js", "ADDONS_QEMU_TEST_PASSED"),
        ("rg /bin/rg --json DF_SYS_TASK_SPAWN_EX /sdk", "\"type\":\"match\""),
    ]

    master, slave = pty.openpty()
    proc = subprocess.Popen(
        launch_cmd,
        cwd=repo,
        stdin=slave,
        stdout=slave,
        stderr=subprocess.STDOUT,
        preexec_fn=os.setsid,
    )
    os.close(slave)

    buf = bytearray()
    step = -1
    step_start_idx = 0
    all_passed = False
    start = time.monotonic()

    try:
        while time.monotonic() - start < float(args.timeout):
            r, _, _ = select.select([master], [], [], 0.2)
            if r:
                try:
                    chunk = os.read(master, 4096)
                except OSError:
                    break
                if not chunk:
                    break
                sys.stdout.buffer.write(chunk)
                sys.stdout.buffer.flush()
                buf.extend(chunk)
                text = buf.decode("utf-8", errors="replace")

                if step == -1:
                    idx = text.find("dinoforge> accel")
                    if idx != -1 and "dinoforge> " in text[idx + 16:]:
                        step = 0
                        step_start_idx = len(text)
                        time.sleep(0.2)
                        os.write(master, (commands[0][0] + "\n").encode("utf-8"))
                else:
                    sub = text[step_start_idx:]
                    expected = commands[step][1]
                    if expected in sub and "dinoforge> " in sub[sub.find(expected):]:
                        step += 1
                        if step >= len(commands):
                            all_passed = True
                            time.sleep(0.2)
                            os.write(master, b"exit\n")
                            time.sleep(0.4)
                            break
                        step_start_idx = len(text)
                        time.sleep(0.1)
                        os.write(master, (commands[step][0] + "\n").encode("utf-8"))
                    elif "[FAULT]" in sub or "PANIC" in sub or "ADDONS_QEMU_TEST_FAILED" in sub:
                        time.sleep(0.5)
                        break
            if proc.poll() is not None:
                break
    finally:
        try:
            os.close(master)
        except OSError:
            pass
        try:
            os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
        except ProcessLookupError:
            pass
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
            except ProcessLookupError:
                pass
            proc.wait()

    return 0 if all_passed else 1


if __name__ == "__main__":
    sys.exit(main())
