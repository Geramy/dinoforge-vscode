#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PORT_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
PATCH_DIR="${PORT_ROOT}/patches"
EXT_SRC="${PORT_ROOT}/extensions/dinoforge-dev"

usage() {
    cat <<EOF
Usage: $(basename "$0") <path-to-microsoft-vscode-checkout> [--dry-run]

Applies DinoForgeOS OS-boundary patches to an upstream microsoft/vscode checkout
and installs the built-in dinoforge-dev extension (Loom syntax + clangd + svctl).
EOF
}

if [[ $# -lt 1 ]]; then
    usage
    exit 1
fi

VSCODE_DIR="$1"
DRY_RUN=0
if [[ "${2:-}" == "--dry-run" ]]; then
    DRY_RUN=1
fi

if [[ ! -d "${VSCODE_DIR}" ]]; then
    echo "error: VS Code checkout directory not found: ${VSCODE_DIR}" >&2
    exit 1
fi

if [[ ! -f "${VSCODE_DIR}/package.json" || ! -d "${VSCODE_DIR}/src/vs" ]]; then
    echo "error: ${VSCODE_DIR} does not look like an upstream microsoft/vscode checkout" >&2
    exit 1
fi

echo "==> Validating DinoForgeOS patches against ${VSCODE_DIR}"
for patch in "${PATCH_DIR}"/*.patch; do
    echo "  [check] $(basename "${patch}")"
    git -C "${VSCODE_DIR}" apply --check "${patch}"
done

if [[ "${DRY_RUN}" -eq 1 ]]; then
    echo "==> Dry-run succeeded: all patches apply cleanly."
    exit 0
fi

echo "==> Applying DinoForgeOS OS-boundary patches"
for patch in "${PATCH_DIR}"/*.patch; do
    echo "  [apply] $(basename "${patch}")"
    git -C "${VSCODE_DIR}" apply "${patch}"
done

echo "==> Installing built-in extensions/dinoforge-dev/"
EXT_DST="${VSCODE_DIR}/extensions/dinoforge-dev"
rm -rf "${EXT_DST}"
mkdir -p "${EXT_DST}"
cp -R "${EXT_SRC}/." "${EXT_DST}/"

echo ""
echo "DinoForgeOS adaptation complete!"
echo ""
echo "Next steps:"
echo "  1. Build the native DinoForgeOS host crate:"
echo "     RUSTFLAGS=\"-D warnings\" cargo build --release --manifest-path \"${PORT_ROOT}/host/Cargo.toml\""
echo "  2. Compile the adapted VS Code workbench & built-in extensions:"
echo "     cd \"${VSCODE_DIR}\" && yarn && yarn compile"
echo "  3. Package /apps/vscode with manifest:"
echo "     cp \"${PORT_ROOT}/app/manifest.toml\" /apps/vscode/manifest.toml"
