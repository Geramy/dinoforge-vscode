#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PORT_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${PORT_ROOT}/../.." && pwd)"

UPSTREAM_NODE="${DINOFORGE_UPSTREAM:-${HOME}/src}/node"
SYSROOT_BASE="${REPO_ROOT}/runtime/sdk/sysroot"
NODE_SCRIPTS="${REPO_ROOT}/ports/node/scripts"
ADDONS_SRC="${PORT_ROOT}/addons"
OUT_BASE="${PORT_ROOT}/out"

LLVM_BIN="${DINOFORGE_LLVM_BIN:-/opt/homebrew/opt/llvm@21/bin}"
if [[ ! -x "${LLVM_BIN}/clang++" ]]; then
    LLVM_BIN="/opt/homebrew/opt/llvm/bin"
fi
READELF_BIN="${LLVM_BIN}/llvm-readelf"
STRIP_BIN="${LLVM_BIN}/llvm-strip"

if [[ ! -f "${UPSTREAM_NODE}/src/node_api.h" ]]; then
    echo "ERROR: Upstream Node N-API headers not found at ${UPSTREAM_NODE}/src" >&2
    exit 1
fi

build_addon() {
    local arch="$1"
    local pkg_dir="$2"
    local mod_name="$3"
    local src_rel="$4"
    local needs_uv="$5"

    local sysroot="${SYSROOT_BASE}/${arch}"
    local out_arch="${OUT_BASE}/${arch}"
    local out_lib_nm="${out_arch}/lib/node_modules"
    local out_pkg="${out_arch}/node_addons/${pkg_dir}"
    local out_rel="${out_pkg}/build/Release"
    local node_file="${mod_name}.node"

    mkdir -p "${out_lib_nm}" "${out_rel}"

    local extra_libs=()
    if [[ "${needs_uv}" == "1" ]]; then
        extra_libs=("-L${sysroot}/lib" "-luv")
    fi

    echo "[addons:${arch}] Building ${node_file} (C++20, -Wall -Wextra -Werror)..."
    DINOFORGE_ARCH="${arch}" \
    DINOFORGE_SYSROOT="${sysroot}" \
    "${NODE_SCRIPTS}/df-cxx" \
        -std=c++20 -shared -Wall -Wextra -Werror \
        -DNAPI_VERSION=8 \
        -DNODE_GYP_MODULE_NAME="${mod_name//-/_}" \
        -I"${UPSTREAM_NODE}/src" \
        -I"${sysroot}/include" \
        -Wl,-soname,"${node_file}" \
        -Wl,--allow-shlib-undefined \
        "${ADDONS_SRC}/${pkg_dir}/${src_rel}" \
        "${extra_libs[@]}" \
        -o "${out_lib_nm}/${node_file}"

    if [[ -x "${STRIP_BIN}" ]]; then
        "${STRIP_BIN}" --strip-debug "${out_lib_nm}/${node_file}"
    fi

    cp "${out_lib_nm}/${node_file}" "${out_rel}/${node_file}"
    cp "${ADDONS_SRC}/${pkg_dir}/package.json" "${out_pkg}/package.json"
    cp "${ADDONS_SRC}/${pkg_dir}/index.js" "${out_pkg}/index.js"

    if [[ "${pkg_dir}" == "spdlog" ]]; then
        local scoped_pkg="${out_arch}/node_addons/@vscode/spdlog"
        mkdir -p "${scoped_pkg}/build/Release"
        cp "${out_lib_nm}/${node_file}" "${scoped_pkg}/build/Release/${node_file}"
        cp "${ADDONS_SRC}/${pkg_dir}/package.json" "${scoped_pkg}/package.json"
        cp "${ADDONS_SRC}/${pkg_dir}/index.js" "${scoped_pkg}/index.js"
    fi

    "${READELF_BIN}" -h -l -d "${out_lib_nm}/${node_file}" | grep -E "Machine:|SONAME|NEEDED|GNU_RELRO|GNU_HASH|RELR"
}

build_arch() {
    local arch="$1"
    build_addon "${arch}" "dinoforge-pty" "dinoforge-pty" "src/dinoforge_pty.cpp" "1"
    build_addon "${arch}" "dinoforge-fs-watcher" "dinoforge-fs-watcher" "src/dinoforge_fs_watcher.cpp" "1"
    build_addon "${arch}" "spdlog" "spdlog" "src/spdlog_addon.cpp" "0"
}

ARCH_ARG="${1:-all}"
case "${ARCH_ARG}" in
    aarch64|x86_64)
        build_arch "${ARCH_ARG}"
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

echo "[addons] Done!"
