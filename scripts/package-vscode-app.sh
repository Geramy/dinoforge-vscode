#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PORT_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

ARCH="${1:-aarch64}"
case "${ARCH}" in
    aarch64|x86_64) ;;
    *)
        echo "Usage: $(basename "$0") [aarch64|x86_64] [dest-app-dir]" >&2
        exit 1
        ;;
esac

ARCH_OUT="${PORT_ROOT}/out/${ARCH}"
REPO_ROOT="$(cd "${PORT_ROOT}/../.." && pwd)"
WORKBENCH_SRC="${PORT_ROOT}/out-workbench"
MANIFEST_SRC="${PORT_ROOT}/app/manifest.toml"
DEST_APP="${2:-${REPO_ROOT}/target/vscode-app/${ARCH}/apps/vscode}"

if [[ ! -d "${WORKBENCH_SRC}/out" || ! -f "${WORKBENCH_SRC}/out/server-main.js" ]]; then
    echo "ERROR: Built VS Code workbench not found in ${WORKBENCH_SRC}. Run build-vscode-workbench.sh first." >&2
    exit 1
fi
if [[ ! -f "${MANIFEST_SRC}" ]]; then
    echo "ERROR: Missing app manifest at ${MANIFEST_SRC}" >&2
    exit 1
fi

echo "==> Packaging /apps/vscode (${ARCH}) -> ${DEST_APP}"
rm -rf "${DEST_APP}"
mkdir -p "${DEST_APP}/bin" "${DEST_APP}/lib/node_modules" "${DEST_APP}/server" "${DEST_APP}/workbench"

cp "${MANIFEST_SRC}" "${DEST_APP}/manifest.toml"
if [[ -f "${PORT_ROOT}/app/workbench_server.js" ]]; then
    cp "${PORT_ROOT}/app/workbench_server.js" "${DEST_APP}/server/workbench_server.js"
fi

if [[ -f "${ARCH_OUT}/bin/dinoforge-vscode-host" ]]; then
    cp "${ARCH_OUT}/bin/dinoforge-vscode-host" "${DEST_APP}/bin/dinoforge-vscode-host"
    chmod 755 "${DEST_APP}/bin/dinoforge-vscode-host"
else
    echo "WARN: ${ARCH_OUT}/bin/dinoforge-vscode-host not present yet (skipping host binary copy)"
fi

if [[ -f "${ARCH_OUT}/bin/rg" ]]; then
    cp "${ARCH_OUT}/bin/rg" "${DEST_APP}/bin/rg"
    chmod 755 "${DEST_APP}/bin/rg"
fi

cp -R "${WORKBENCH_SRC}/." "${DEST_APP}/workbench/"

if [[ -d "${ARCH_OUT}/lib/node_modules" ]]; then
    cp -R "${ARCH_OUT}/lib/node_modules/." "${DEST_APP}/lib/node_modules/"
fi

if [[ -d "${ARCH_OUT}/node_addons" ]]; then
    mkdir -p "${DEST_APP}/workbench/node_modules"
    for addon in dinoforge-pty dinoforge-fs-watcher spdlog @vscode; do
        if [[ -d "${ARCH_OUT}/node_addons/${addon}" ]]; then
            cp -R "${ARCH_OUT}/node_addons/${addon}" "${DEST_APP}/workbench/node_modules/"
        fi
    done
    # Ensure ESM + CJS compatibility for @vscode/spdlog, node-pty -> dinoforge-pty, and @parcel/watcher -> dinoforge-fs-watcher
    if [[ -f "${DEST_APP}/workbench/node_modules/@vscode/spdlog/index.js" ]]; then
        cat > "${DEST_APP}/workbench/node_modules/@vscode/spdlog/index.mjs" <<'EOF'
import { createRequire as __dfReq } from 'node:module';
const _mod = __dfReq(import.meta.url)('./index.js');
export default _mod;
export const version = _mod.version;
export const setFlushOn = _mod.setFlushOn;
export const createAsyncRotatingLogger = _mod.createAsyncRotatingLogger;
export const createRotatingLogger = _mod.createRotatingLogger;
EOF
        cat > "${DEST_APP}/workbench/node_modules/@vscode/spdlog/package.json" <<'EOF'
{"name":"@vscode/spdlog","version":"0.15.8","main":"./index.js","exports":{".":{"import":"./index.mjs","require":"./index.js","default":"./index.js"}}}
EOF
    fi
    if [[ -d "${DEST_APP}/workbench/node_modules/dinoforge-pty" ]]; then
        mkdir -p "${DEST_APP}/workbench/node_modules/node-pty"
        cat > "${DEST_APP}/workbench/node_modules/node-pty/index.js" <<'EOF'
'use strict';
module.exports = require('../dinoforge-pty');
EOF
        cat > "${DEST_APP}/workbench/node_modules/node-pty/index.mjs" <<'EOF'
import { createRequire as __dfReq } from 'node:module';
const _mod = __dfReq(import.meta.url)('./index.js');
export default _mod;
export const spawn = _mod.spawn;
EOF
        cat > "${DEST_APP}/workbench/node_modules/node-pty/package.json" <<'EOF'
{"name":"node-pty","version":"1.0.0","main":"./index.js","exports":{".":{"import":"./index.mjs","require":"./index.js","default":"./index.js"}}}
EOF
    fi
    if [[ -d "${DEST_APP}/workbench/node_modules/dinoforge-fs-watcher" ]]; then
        mkdir -p "${DEST_APP}/workbench/node_modules/@parcel/watcher"
        cat > "${DEST_APP}/workbench/node_modules/@parcel/watcher/index.js" <<'EOF'
'use strict';
module.exports = require('../../dinoforge-fs-watcher');
EOF
        cat > "${DEST_APP}/workbench/node_modules/@parcel/watcher/index.mjs" <<'EOF'
import { createRequire as __dfReq } from 'node:module';
const _mod = __dfReq(import.meta.url)('./index.js');
export default _mod;
export const subscribe = _mod.subscribe;
export const writeSnapshot = _mod.writeSnapshot;
export const getEventsSince = _mod.getEventsSince;
EOF
        cat > "${DEST_APP}/workbench/node_modules/@parcel/watcher/package.json" <<'EOF'
{"name":"@parcel/watcher","version":"2.5.0","main":"./index.js","exports":{".":{"import":"./index.mjs","require":"./index.js","default":"./index.js"}}}
EOF
    fi
fi

echo "==> Packaged /apps/vscode (${ARCH})"
echo "    Size: $(du -sh "${DEST_APP}" | awk '{print $1}')"
echo "    Files: $(find "${DEST_APP}" -type f | wc -l | tr -d ' ')"
echo "    Inodes: $(find "${DEST_APP}" | wc -l | tr -d ' ')"
