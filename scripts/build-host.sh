#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VSCODE_PORT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${VSCODE_PORT_DIR}/../.." && pwd)"
HOST_DIR="${VSCODE_PORT_DIR}/host"
NATIVE_DIR="${HOST_DIR}/native"
RUST_PORT_DIR="${REPO_ROOT}/ports/rust-dinoforge"
BUILD_ROOT="${REPO_ROOT}/target/b2u3-build"

LLVM_BIN="${DINOFORGE_LLVM_BIN:-/opt/homebrew/opt/llvm@21/bin}"
if [[ ! -x "${LLVM_BIN}/clang++" ]]; then
    LLVM_BIN="/opt/homebrew/opt/llvm/bin"
fi
CLANG_BIN="${LLVM_BIN}/clang"
CLANGXX_BIN="${LLVM_BIN}/clang++"
READELF_BIN="${LLVM_BIN}/llvm-readelf"
STRIP_BIN="${LLVM_BIN}/llvm-strip"
LD_LLD_BIN="${DINOFORGE_LD_LLD:-/opt/homebrew/bin/ld.lld}"

"${RUST_PORT_DIR}/scripts/prepare-sysroot.sh"

DINO_SYSROOT="${DINOFORGE_RUST_SYSROOT:-${REPO_ROOT}/target/rust-dinoforge-sysroot}"
VENDOR_DIR="${DINO_SYSROOT}/lib/rustlib/src/rust/library/vendor"

rm -rf "${BUILD_ROOT}/gen"

build_arch() {
    local arch="$1"
    case "${arch}" in
        aarch64|x86_64) ;;
        *)
            echo "error: unsupported arch '${arch}' (expected aarch64 or x86_64)" >&2
            exit 1
            ;;
    esac

    local target="${arch}-unknown-dinoforge"
    local target_json="${RUST_PORT_DIR}/targets/${target}.json"
    local clang_target="${arch}-unknown-linux-musl"
    local c_sysroot="${REPO_ROOT}/runtime/sdk/sysroot/${arch}"
    local c_inc="${c_sysroot}/include"
    local c_lib="${c_sysroot}/lib"
    local sdk_cpp_inc="${REPO_ROOT}/runtime/sdk/cpp/include"
    local work_dir="${BUILD_ROOT}/${arch}"
    local rust_work="${work_dir}/rust_ffi"
    local obj_dir="${work_dir}/obj"
    local out_dir="${VSCODE_PORT_DIR}/out/${arch}/bin"
    local out_bin="${out_dir}/dinoforge-vscode-host"

    rm -rf "${work_dir}"
    mkdir -p "${rust_work}/src" "${rust_work}/.cargo" "${obj_dir}" "${out_dir}"

    # Stage Rust FFI crate inside target/b2u3-build so ports/vscode/host stays spotless
    cp "${NATIVE_DIR}/rust_ffi/src/lib.rs" "${rust_work}/src/lib.rs"
    cat > "${rust_work}/Cargo.toml" <<EOF
[package]
name = "dinoforge_vscode_host_ffi"
version = "0.1.0"
edition = "2021"

[lib]
name = "dinoforge_vscode_host_ffi"
crate-type = ["staticlib"]

[dependencies]
dinoforge-vscode-host = { path = "${HOST_DIR}" }

[workspace]
EOF
    cat > "${rust_work}/.cargo/config.toml" <<EOF
[source.crates-io]
replace-with = "vendored-sources"

[source.vendored-sources]
directory = "${VENDOR_DIR}"
EOF

    echo "[vscode-host:${arch}] Building Rust FFI staticlib (-Z build-std=std,panic_abort)..."
    (
        cd "${rust_work}"
        RUSTC="${RUST_PORT_DIR}/bin/dinoforge-rustc" \
        RUSTFLAGS="-D warnings -Cpanic=abort" \
        CARGO_TARGET_AARCH64_UNKNOWN_DINOFORGE_LINKER="${RUST_PORT_DIR}/bin/dinoforge-lld-aarch64" \
        CARGO_TARGET_X86_64_UNKNOWN_DINOFORGE_LINKER="${RUST_PORT_DIR}/bin/dinoforge-lld-x86_64" \
            cargo build \
            --offline \
            --target "${target_json}" \
            -Z json-target-spec \
            -Z build-std=std,panic_abort \
            --release
    )

    local rust_staticlib="${rust_work}/target/${target}/release/libdinoforge_vscode_host_ffi.a"
    if [[ ! -f "${rust_staticlib}" ]]; then
        echo "error: missing expected staticlib ${rust_staticlib}" >&2
        exit 1
    fi

    echo "[vscode-host:${arch}] Compiling C metadata & C++20 Gecko/Loom host modules..."
    "${CLANG_BIN}" \
        "--target=${clang_target}" \
        -O2 -fPIC -Wall -Wextra -Werror \
        -nostdinc \
        -isystem "${c_inc}" \
        -c "${NATIVE_DIR}/dinoforge_app_meta.c" \
        -o "${obj_dir}/dinoforge_app_meta.o"

    local cxx_flags=(
        "--target=${clang_target}"
        -std=c++20 -O2 -fPIC -ftls-model=initial-exec
        -Wall -Wextra -Werror
        -D__dinoforge__ -D__DINOFORGE_OS__ -D_LIBCPP_HAS_MUSL_LIBC
        -nostdinc++ -nostdinc
        -isystem "${c_inc}/c++/v1"
        -isystem "${c_inc}"
        -I"${sdk_cpp_inc}"
        -I"${NATIVE_DIR}"
    )

    for src in loopback_bridge.cpp gecko_embed.cpp node_launcher.cpp main.cpp; do
        "${CLANGXX_BIN}" "${cxx_flags[@]}" \
            -c "${NATIVE_DIR}/${src}" \
            -o "${obj_dir}/${src%.cpp}.o"
    done

    echo "[vscode-host:${arch}] Collecting Gecko mozglue/mfbt/memory runtime objects..."
    local ff_obj_dir="${REPO_ROOT}/target/firefox-obj-${arch}"
    local ff_list="${ff_obj_dir}/browser/app/firefox.list"
    if [[ ! -f "${ff_list}" ]]; then
        echo "error: missing Firefox object list ${ff_list}" >&2
        exit 1
    fi
    local mozglue_objs=()
    while IFS= read -r obj_path; do
        [[ -n "${obj_path}" ]] && mozglue_objs+=("${obj_path}")
    done < <(python3 - "${ff_obj_dir}" "${ff_list}" <<'PY'
import pathlib, sys
ff_obj = pathlib.Path(sys.argv[1])
ff_list = pathlib.Path(sys.argv[2])
app_dir = ff_list.parent
skip = ("dinoforge_app_meta.o", "nsBrowserApp.o", "xpcom/glue/standalone/")
for raw in ff_list.read_text(encoding="utf-8").splitlines():
    item = raw.strip()
    if not item or any(s in item for s in skip):
        continue
    resolved = (app_dir / item).resolve()
    if not resolved.is_file():
        raise SystemExit(f"missing mozglue obj: {resolved}")
    print(resolved)
PY
)
    local pure_virt_a="${ff_obj_dir}/build/pure_virtual/libpure_virtual.a"
    if [[ ! -f "${pure_virt_a}" ]]; then
        echo "error: missing ${pure_virt_a}" >&2
        exit 1
    fi

    echo "[vscode-host:${arch}] Linking PIE dynamic binary -> ${out_bin}"
    local unstripped="${work_dir}/dinoforge-vscode-host.unstripped"
    "${CLANGXX_BIN}" \
        "--target=${clang_target}" \
        "--ld-path=${LD_LLD_BIN}" \
        -nostdlib -pie \
        -Wl,--dynamic-linker=/lib/ld-dino.so \
        -Wl,--export-dynamic \
        -Wl,--hash-style=gnu \
        -Wl,--pack-dyn-relocs=relr \
        -Wl,--eh-frame-hdr \
        -Wl,-z,relro -Wl,-z,now -Wl,-z,noexecstack -Wl,-z,max-page-size=4096 \
        -Wl,-rpath,/apps/firefox:/lib \
        "${c_lib}/crti.o" "${c_lib}/Scrt1.o" "${c_lib}/crtbeginS.o" \
        "${obj_dir}/dinoforge_app_meta.o" \
        "${obj_dir}/loopback_bridge.o" \
        "${obj_dir}/gecko_embed.o" \
        "${obj_dir}/node_launcher.o" \
        "${obj_dir}/main.o" \
        "${mozglue_objs[@]}" \
        "${pure_virt_a}" \
        "${rust_staticlib}" \
        "${c_lib}/libc++.so.1" "${c_lib}/libc++abi.so.1" "${c_lib}/libunwind.so.1" \
        "${c_lib}/libc.so" "${c_lib}/ld-dino.so" "${c_lib}/libclang_rt.builtins.a" \
        "${c_lib}/crtendS.o" "${c_lib}/crtn.o" \
        -o "${unstripped}"

    "${STRIP_BIN}" --strip-debug -o "${out_bin}" "${unstripped}"
    chmod 755 "${out_bin}"

    echo "[vscode-host:${arch}] Verifying ELF headers & sections..."
    "${READELF_BIN}" -l -d -S "${out_bin}" | grep -E "INTERP|Requesting|NEEDED|RUNPATH|RELR|GNU_HASH|RELRO|\.dinoforge\.app"
    ls -lh "${out_bin}"
}

TARGET_ARG="${1:-all}"
case "${TARGET_ARG}" in
    aarch64)
        build_arch aarch64
        ;;
    x86_64)
        build_arch x86_64
        ;;
    all)
        build_arch aarch64
        build_arch x86_64
        ;;
    *)
        echo "Usage: $0 [aarch64|x86_64|all]" >&2
        exit 1
        ;;
esac
