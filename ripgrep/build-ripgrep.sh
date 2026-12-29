#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PORT_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${PORT_ROOT}/../.." && pwd)"

UPSTREAM_RG="${DINOFORGE_UPSTREAM:-${HOME}/src}/ripgrep"
PATCH_FILE="${SCRIPT_DIR}/patches/0001-dinoforge-ripgrep.patch"
RUST_PORT="${REPO_ROOT}/ports/rust-dinoforge"
CARGO_DINO="${RUST_PORT}/scripts/cargo-dinoforge.sh"
OUT_BASE="${PORT_ROOT}/out"

LLVM_BIN="${DINOFORGE_LLVM_BIN:-/opt/homebrew/opt/llvm@21/bin}"
if [[ ! -x "${LLVM_BIN}/clang" ]]; then
    LLVM_BIN="/opt/homebrew/opt/llvm/bin"
fi
READELF_BIN="${LLVM_BIN}/llvm-readelf"
STRIP_BIN="${LLVM_BIN}/llvm-strip"

if [[ ! -f "${UPSTREAM_RG}/Cargo.toml" ]]; then
    echo "ERROR: Upstream ripgrep not found at ${UPSTREAM_RG}" >&2
    exit 1
fi

if [[ ! -d "${REPO_ROOT}/target/rust-dinoforge-libc" ]]; then
    "${RUST_PORT}/scripts/prepare-sysroot.sh"
fi

build_arch() {
    local arch="$1"
    local target="${arch}-unknown-dinoforge"
    local target_json="${RUST_PORT}/targets/${target}.json"
    local work_dir="${REPO_ROOT}/target/rg-work-${arch}"
    local out_bin_dir="${OUT_BASE}/${arch}/bin"
    local out_rg="${out_bin_dir}/rg"

    echo "[ripgrep:${arch}] Staging isolated out-of-tree workspace at ${work_dir}..."
    rm -rf "${work_dir}"
    mkdir -p "${work_dir}" "${out_bin_dir}"
    rsync -a --exclude='.git' --exclude='target' "${UPSTREAM_RG}/" "${work_dir}/"

    patch -d "${work_dir}" -p1 < "${PATCH_FILE}"

    # Patch libc in Cargo.toml cleanly so Cargo resolves DinoForgeOS libc overlay
    local walkdir_patch_dir="${REPO_ROOT}/target/rg-walkdir"
    # Prepare unified vendor directory (Rust std vendor + ripgrep crates + patched DinoForge libc)
    local vendor_dir="${REPO_ROOT}/target/rg-vendor"
    if [[ ! -d "${vendor_dir}/.ready" ]]; then
        echo "[ripgrep] Materializing unified vendor directory at ${vendor_dir}..."
        rm -rf "${vendor_dir}"
        mkdir -p "${vendor_dir}"
        (
            cd "${work_dir}"
            rm -f .cargo/config.toml
            cat >> Cargo.toml <<EOF

[patch.crates-io]
libc = { path = "${REPO_ROOT}/target/rust-dinoforge-libc" }
EOF
            cargo update -p libc --precise 0.2.191 || true
            cargo vendor "${vendor_dir}" >/dev/null
        )
        # Merge rust-std library/vendor crates (overwriting libc with DinoForgeOS patched libc)
        local std_vendor="${REPO_ROOT}/target/rust-dinoforge-sysroot/lib/rustlib/src/rust/library/vendor"
        for d in "${std_vendor}"/*; do
            local base
            base="$(basename "$d")"
            if [[ ! -d "${vendor_dir}/${base}" && "${base}" != libc* ]]; then
                cp -R "$d" "${vendor_dir}/${base}"
            fi
        done
        rm -rf "${vendor_dir}/libc" "${vendor_dir}"/libc-*
        cp -R "${REPO_ROOT}/target/rust-dinoforge-libc" "${vendor_dir}/libc-0.2.191"
        touch "${vendor_dir}/.ready"
    fi

    # Prepare patched walkdir copy for DinoFS directory detection
    if [[ ! -d "${walkdir_patch_dir}/.ready" ]]; then
        rm -rf "${walkdir_patch_dir}"
        cp -R "${vendor_dir}/walkdir" "${walkdir_patch_dir}"
        patch -d "${walkdir_patch_dir}" -p1 < "${SCRIPT_DIR}/patches/0002-walkdir-dinoforge-dtype.patch"
        touch "${walkdir_patch_dir}/.ready"
    fi

    if ! grep -q '^\[patch\.crates-io\]' "${work_dir}/Cargo.toml"; then
        cat >> "${work_dir}/Cargo.toml" <<EOF

[patch.crates-io]
libc = { path = "${REPO_ROOT}/target/rust-dinoforge-libc" }
walkdir = { path = "${walkdir_patch_dir}" }
EOF
    else
        cat >> "${work_dir}/Cargo.toml" <<EOF
walkdir = { path = "${walkdir_patch_dir}" }
EOF
    fi

    mkdir -p "${work_dir}/.cargo"
    cat > "${work_dir}/.cargo/config.toml" <<EOF
[source.crates-io]
replace-with = "vendored-sources"

[source.vendored-sources]
directory = "${vendor_dir}"
EOF

    echo "[ripgrep:${arch}] Building rg via cargo-dinoforge.sh (-Z build-std=std,panic_abort)..."
    (
        cd "${work_dir}"
        "${CARGO_DINO}" update -p walkdir --offline >/dev/null 2>&1 || true
        RUSTFLAGS="-Cpanic=abort" \
            "${CARGO_DINO}" build \
            --offline \
            --target "${target_json}" \
            -Z json-target-spec \
            -Z build-std=std,panic_abort \
            --bin rg \
            --release
    )

    local built_rg="${work_dir}/target/${target}/release/rg"
    if [[ ! -f "${built_rg}" ]]; then
        echo "ERROR: ${built_rg} was not produced!" >&2
        exit 1
    fi

    cp "${built_rg}" "${out_rg}"
    chmod 0755 "${out_rg}"
    if [[ -x "${STRIP_BIN}" ]]; then
        "${STRIP_BIN}" --strip-debug "${out_rg}"
    fi

    echo "[ripgrep:${arch}] ELF & dynamic linker audit:"
    "${READELF_BIN}" -h -l -d "${out_rg}" | grep -E "Machine:|INTERP|Requesting|NEEDED|GNU_RELRO|GNU_HASH|RELR"
    echo "[ripgrep:${arch}] Built ${out_rg} ($(ls -lh "${out_rg}" | awk '{print $5}'))"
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
