#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PORT_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${PORT_ROOT}/../.." && pwd)"

UPSTREAM_VSCODE="${DINOFORGE_UPSTREAM:-${HOME}/src}/vscode"
WORKTREE="${DINOFORGE_VSCODE_WORKTREE:-${REPO_ROOT}/target/vscode-worktree}"
OUT_WORKBENCH="${PORT_ROOT}/out-workbench"
EXT_DEV="${PORT_ROOT}/extensions/dinoforge-dev"

package_scm_extensions() {
    echo "==> Packaging compiled SCM extensions (git, git-base, github-authentication) -> ${OUT_WORKBENCH}/extensions"
    local ext_nm="${WORKTREE}/extensions/node_modules:${WORKTREE}/build/node_modules"
    for ext in git git-base github-authentication; do
        local src="${WORKTREE}/extensions/${ext}"
        local dst="${OUT_WORKBENCH}/extensions/${ext}"
        if [[ ! -d "${src}" ]]; then
            echo "WARN: ${src} missing; skipping ${ext}" >&2
            continue
        fi
        rm -rf "${dst}"
        mkdir -p "${dst}"
        if [[ -f "${src}/esbuild.mts" ]]; then
            (cd "${src}" && NODE_PATH="${ext_nm}" node --experimental-strip-types "${src}/esbuild.mts" --outputRoot "${dst}")
        fi
        if [[ -f "${src}/esbuild.browser.mts" ]]; then
            (cd "${src}" && NODE_PATH="${ext_nm}" node --experimental-strip-types "${src}/esbuild.browser.mts" --outputRoot "${dst}/dist")
        fi
        find "${dst}" -name '*.js.map' -delete
        for meta in package.json package.nls.json; do
            if [[ -f "${src}/${meta}" ]]; then
                cp "${src}/${meta}" "${dst}/${meta}"
            fi
        done
        for subdir in resources languages syntaxes images media; do
            if [[ -d "${src}/${subdir}" ]]; then
                cp -R "${src}/${subdir}" "${dst}/${subdir}"
            fi
        done
        node -e "
const fs = require('node:fs');
const p = process.argv[1];
const pkg = JSON.parse(fs.readFileSync(p, 'utf8'));
if (pkg.main === './out/main') pkg.main = './dist/main.js';
else if (typeof pkg.main === 'string' && pkg.main.startsWith('./out/')) pkg.main = pkg.main.replace(/^\.\/out\//, './dist/');
fs.writeFileSync(p, JSON.stringify(pkg, null, 2) + '\n');
" "${dst}/package.json"
    done
}

if [[ "${1:-}" == "--scm-extensions-only" ]]; then
    if [[ ! -d "${WORKTREE}/extensions/git" || ! -d "${OUT_WORKBENCH}/out" ]]; then
        echo "ERROR: Expected prepared ${WORKTREE} and ${OUT_WORKBENCH}/out for --scm-extensions-only" >&2
        exit 1
    fi
    package_scm_extensions
    echo "==> SCM extensions packaged!"
    exit 0
fi

if [[ ! -d "${UPSTREAM_VSCODE}/.git" ]]; then
    echo "ERROR: Upstream microsoft/vscode repo not found at ${UPSTREAM_VSCODE}" >&2
    exit 1
fi

find_pnpm_cmd() {
    if command -v pnpm >/dev/null 2>&1; then
        echo "pnpm"
        return 0
    fi
    local cached
    cached="$(find "${HOME}/.npm/_npx" -path '*pnpm*/bin/pnpm.mjs' 2>/dev/null | head -n 1 || true)"
    if [[ -n "${cached}" && -f "${cached}" ]]; then
        echo "node ${cached}"
        return 0
    fi
    echo "npx --yes pnpm@12.26.0"
}

find_tsc_cmd() {
    if command -v tsc >/dev/null 2>&1; then
        echo "tsc"
        return 0
    fi
    local cached
    cached="$(find "${HOME}/.npm/_npx" -path '*/typescript/bin/tsc' 2>/dev/null | sort | head -n 1 || true)"
    if [[ -n "${cached}" && -f "${cached}" ]]; then
        echo "node ${cached}"
        return 0
    fi
    echo "npx --yes typescript@5.7.3 tsc"
}

PNPM_CMD="$(find_pnpm_cmd)"
TSC_CMD="$(find_tsc_cmd)"

echo "==> Step 1: Compile dinoforge-dev extension (TypeScript -> JS)"
${TSC_CMD} -p "${EXT_DEV}/tsconfig.json"
node "${EXT_DEV}/tests/dinoforge_dev_tests.mjs"

echo "==> Step 2: Prepare isolated worktree at ${WORKTREE} (keeping ${UPSTREAM_VSCODE} clean)"
if [[ "${1:-}" == "--clean" || ! -d "${WORKTREE}/.git" ]]; then
    rm -rf "${WORKTREE}"
    mkdir -p "$(dirname "${WORKTREE}")"
    git clone --shared "${UPSTREAM_VSCODE}" "${WORKTREE}"
else
    git -C "${WORKTREE}" reset --hard HEAD >/dev/null
    git -C "${WORKTREE}" clean -fd -e node_modules -e build/node_modules -e remote/node_modules -e .build >/dev/null
fi

echo "==> Step 3: Validate & apply DinoForgeOS patches (0001..0004) + dinoforge-dev"
"${SCRIPT_DIR}/apply-to-vscode.sh" "${WORKTREE}"

echo "==> Step 4: Ensure pnpm workspace dependencies are installed (--ignore-scripts)"
if [[ ! -d "${WORKTREE}/build/node_modules/esbuild" ]]; then
    VSCODE_SKIP_NODE_VERSION_CHECK=1 ${PNPM_CMD} --dir "${WORKTREE}/build" install --frozen-lockfile --ignore-scripts
fi
if [[ ! -f "${WORKTREE}/remote/node_modules/.modules.yaml" ]]; then
    VSCODE_SKIP_NODE_VERSION_CHECK=1 ${PNPM_CMD} --dir "${WORKTREE}/remote" install --frozen-lockfile --ignore-scripts
fi
if [[ ! -d "${WORKTREE}/node_modules/@vscode/codicons" ]]; then
    VSCODE_SKIP_NODE_VERSION_CHECK=1 ${PNPM_CMD} --dir "${WORKTREE}" install --frozen-lockfile --ignore-scripts
fi

echo "==> Step 5: Stage built-in declarative language/theme extensions for server-web bundle"
CURATED_WEB_EXTS=(
    theme-defaults
    theme-seti
    cpp
    rust
    python
    json
    javascript
    typescript-basics
    markdown-basics
    shellscript
    ini
    yaml
    xml
    make
    log
    diff
)

rm -rf "${WORKTREE}/.build/extensions"
mkdir -p "${WORKTREE}/.build/extensions"
for ext in "${CURATED_WEB_EXTS[@]}"; do
    if [[ -d "${WORKTREE}/extensions/${ext}" ]]; then
        cp -R "${WORKTREE}/extensions/${ext}" "${WORKTREE}/.build/extensions/${ext}"
    fi
done

echo "==> Step 6: Build upstream microsoft/vscode server-web bundle (out-vscode-reh-web-min)"
(
    cd "${WORKTREE}"
    node --experimental-strip-types ./node_modules/gulp/bin/gulp.js copy-codicons compile-api-proposal-names
    node --experimental-strip-types -e "import('./build/lib/date.ts').then(m => m.writeISODate('out-build')())"
    node --experimental-strip-types --max-old-space-size=8192 build/next/index.ts bundle \
        --target server-web --minify --mangle-privates --nls --out out-vscode-reh-web-min
)

echo "==> Step 7: Package lean DinoForgeOS workbench into ${OUT_WORKBENCH}"
rm -rf "${OUT_WORKBENCH}"
mkdir -p "${OUT_WORKBENCH}/out" "${OUT_WORKBENCH}/extensions" "${OUT_WORKBENCH}/node_modules" "${OUT_WORKBENCH}/resources/server"

node --experimental-strip-types - "${WORKTREE}" "${OUT_WORKBENCH}" "${EXT_DEV}" "${CURATED_WEB_EXTS[@]}" <<'NODE'
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const [worktree, outWorkbench, extDev, ...curatedExts] = process.argv.slice(2);
const require = createRequire(import.meta.url);
const esbuild = require(path.join(worktree, 'build/node_modules/esbuild'));

const { getVersion } = await import(path.join(worktree, 'build/lib/getVersion.ts'));
const { computeNLSMetadataHash } = await import(path.join(worktree, 'build/lib/nlsMetadata.ts'));
const { readISODate } = await import(path.join(worktree, 'build/lib/date.ts'));
const { getProductionDependencies, getFlatProductionDependencies } = await import(path.join(worktree, 'build/lib/dependencies.ts'));

const outSrc = path.join(worktree, 'out-vscode-reh-web-min');
const outDst = path.join(outWorkbench, 'out');

function copyDirFiltered(src, dst, filterFn) {
    fs.mkdirSync(dst, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
        const s = path.join(src, entry.name);
        const d = path.join(dst, entry.name);
        if (!filterFn(s, entry)) continue;
        if (entry.isDirectory()) {
            copyDirFiltered(s, d, filterFn);
        } else if (entry.isFile()) {
            fs.copyFileSync(s, d);
        }
    }
}

// 1. Copy compiled/minified out-vscode-reh-web-min without .map files or non-DinoForge scripts/media
copyDirFiltered(outSrc, outDst, (fullPath, entry) => {
    if (entry.isDirectory()) {
        return !['psreadline', 'externalTerminal', 'chatPet', 'welcomeGettingStarted', 'chatBackground'].includes(entry.name);
    }
    if (fullPath.endsWith('.map')) return false;
    if (/\.(ps1|psm1|psd1|ps1xml|dll|scpt|mp3|gif)$/i.test(entry.name)) return false;
    if (fullPath.includes('/vs/sessions/contrib/')) return false;
    return true;
});

// 2. Copy resources/server static icons/manifest
for (const name of ['favicon.ico', 'manifest.json', 'code-192.png', 'code-512.png']) {
    const src = path.join(worktree, 'resources/server', name);
    if (fs.existsSync(src)) {
        fs.copyFileSync(src, path.join(outWorkbench, 'resources/server', name));
    }
}
if (fs.existsSync(path.join(worktree, 'LICENSE.txt'))) {
    fs.copyFileSync(path.join(worktree, 'LICENSE.txt'), path.join(outWorkbench, 'LICENSE.txt'));
}

// 3. Emit package.json and stamped product.json
const pkgJson = JSON.parse(fs.readFileSync(path.join(worktree, 'package.json'), 'utf8'));
const productJson = JSON.parse(fs.readFileSync(path.join(worktree, 'product.json'), 'utf8'));
const commit = getVersion(worktree);
const quality = productJson.quality;
const version = quality && quality !== 'stable' ? `${pkgJson.version}-${quality}` : pkgJson.version;

fs.writeFileSync(
    path.join(outWorkbench, 'package.json'),
    JSON.stringify({ name: productJson.nameShort, version, type: 'module', private: true }, null, 2) + '\n'
);

const stampedProduct = {
    ...productJson,
    commit,
    nlsMetadataHash: computeNLSMetadataHash(outSrc, commit),
    date: readISODate('out-vscode-reh-web-min'),
    version,
    serverDataFolderName: '.vscode-dinoforge',
};
fs.writeFileSync(path.join(outWorkbench, 'product.json'), JSON.stringify(stampedProduct, null, 2) + '\n');

// 4. Package dinoforge-dev + curated declarative extensions (low inode count)
const extDstDev = path.join(outWorkbench, 'extensions/dinoforge-dev');
fs.mkdirSync(path.join(extDstDev, 'out'), { recursive: true });
fs.mkdirSync(path.join(extDstDev, 'syntaxes'), { recursive: true });
fs.mkdirSync(path.join(extDstDev, 'schemas'), { recursive: true });
for (const rel of [
    'package.json',
    'language-configuration.json',
    'syntaxes/loom.tmLanguage.json',
    'out/extension.js',
    'out/toolchain.js',
    'out/dinopkg.js',
    'schemas/package.schema.json',
]) {
    fs.copyFileSync(path.join(extDev, rel), path.join(extDstDev, rel));
}

for (const ext of curatedExts) {
    const src = path.join(worktree, 'extensions', ext);
    if (!fs.existsSync(src)) continue;
    copyDirFiltered(src, path.join(outWorkbench, 'extensions', ext), (fullPath, entry) => {
        if (entry.isDirectory()) {
            return !['node_modules', 'test', 'tests', '.vscode'].includes(entry.name);
        }
        return !/\.(md|markdown|ts)$/i.test(entry.name);
    });
}

// 5. Package minimal pure-JS runtime node_modules (keeping DinoFS inode count low)
const neededTopLevel = new Set([
    'ws', 'yauzl', 'yazl', 'minimist', 'undici', 'cookie', 'detect-libc',
    'vscode-regexpp', '@vscode/fs-copyfile',
    'http-proxy-agent', 'https-proxy-agent', '@vscode/proxy-agent',
    '@vscode/deviceid', '@vscode/iconv-lite-umd',
    '@xterm/headless', '@xterm/addon-serialize', '@xterm/addon-unicode11',
    '@microsoft/1ds-core-js', '@microsoft/1ds-post-js',
    '@vscode/diff', '@vscode/tree-sitter-wasm', '@vscode/vscode-languagedetection',
    '@xterm/addon-clipboard', '@xterm/addon-image', '@xterm/addon-ligatures',
    '@xterm/addon-progress', '@xterm/addon-search', '@xterm/addon-webgl', '@xterm/xterm',
    'jschardet', 'katex', 'tas-client', 'vscode-oniguruma', 'vscode-textmate',
]);

// Multi-file pure-JS Node packages we collapse into single minified bundles to save inodes
const bundlePackages = new Set([
    'undici',
    '@microsoft/copilot-sdk',
    'ws',
    'yauzl',
    'yazl',
    'http-proxy-agent',
    'https-proxy-agent',
    '@vscode/proxy-agent',
    'minimist',
    'vscode-regexpp',
    'detect-libc',
    'cookie',
    '@vscode/deviceid',
    '@vscode/fs-copyfile',
    'lru-cache',
    'commander',
]);

const remoteDir = path.join(worktree, 'remote');
const allDeps = [
    ...getProductionDependencies(remoteDir),
    ...getFlatProductionDependencies(path.join(remoteDir, 'web')),
];

const findPkg = (name) => {
    const direct = path.join(remoteDir, 'node_modules', name);
    if (fs.existsSync(path.join(direct, 'package.json'))) return fs.realpathSync(direct);
    for (const d of allDeps) {
        const rel = path.relative(remoteDir, d.folder).replace(/^web\/node_modules\//, '');
        if (rel === 'node_modules/' + name || rel === name) return d.source;
    }
    return null;
};

const resolved = new Map();
const queue = [...neededTopLevel, '@microsoft/copilot-sdk'];
const browserBundleOnly = new Set(['@microsoft/1ds-core-js', '@microsoft/1ds-post-js', 'jschardet', 'tas-client']);
while (queue.length > 0) {
    const name = queue.shift();
    if (resolved.has(name)) continue;
    const src = findPkg(name);
    if (!src) continue;
    resolved.set(name, src);
    if (bundlePackages.has(name) || browserBundleOnly.has(name)) continue;
    const pkg = JSON.parse(fs.readFileSync(path.join(src, 'package.json'), 'utf8'));
    for (const dep of Object.keys(pkg.dependencies || {})) {
        if (dep === 'node-addon-api') continue;
        if (!resolved.has(dep)) queue.push(dep);
    }
    const nmParent = path.dirname(src);
    if (path.basename(nmParent) === 'node_modules') {
        for (const dep of Object.keys(pkg.dependencies || {})) {
            if (dep === 'node-addon-api') continue;
            const sib = path.join(nmParent, dep);
            if (!resolved.has(dep) && fs.existsSync(path.join(sib, 'package.json'))) {
                resolved.set(dep, fs.realpathSync(sib));
                const spkg = JSON.parse(fs.readFileSync(path.join(sib, 'package.json'), 'utf8'));
                if (!bundlePackages.has(dep) && !browserBundleOnly.has(dep)) {
                    for (const d2 of Object.keys(spkg.dependencies || {})) {
                        if (d2 !== 'node-addon-api') queue.push(d2);
                    }
                }
            }
        }
    }
}

const keepTreeSitterWasm = new Set([
    'tree-sitter.wasm',
    'tree-sitter-typescript.wasm',
    'tree-sitter-regex.wasm',
    'tree-sitter-ini.wasm',
    'tree-sitter-css.wasm',
    'tree-sitter-powershell.wasm',
    'tree-sitter-bash.wasm',
]);

for (const [pkgName, srcDir] of resolved.entries()) {
    const dstDir = path.join(outWorkbench, 'node_modules', pkgName);
    if (bundlePackages.has(pkgName)) {
        const pkg = JSON.parse(fs.readFileSync(path.join(srcDir, 'package.json'), 'utf8'));
        fs.mkdirSync(dstDir, { recursive: true });
        if (pkgName === '@microsoft/copilot-sdk') {
            const entry = path.join(srcDir, 'dist/index.js');
            await esbuild.build({
                entryPoints: [entry],
                bundle: true,
                platform: 'node',
                target: 'node22',
                format: 'esm',
                minify: true,
                banner: {
                    js: "import { createRequire as __dfCreateRequire } from 'node:module'; const require = __dfCreateRequire(import.meta.url);",
                },
                outfile: path.join(dstDir, 'index.js'),
                plugins: [{
                    name: 'stub-koffi',
                    setup(build) {
                        build.onResolve({ filter: /^koffi$/ }, () => ({ path: 'koffi', namespace: 'stub-koffi' }));
                        build.onLoad({ filter: /.*/, namespace: 'stub-koffi' }, () => ({
                            contents: 'export default { load() { throw new Error("koffi not supported on DinoForgeOS"); } };',
                            loader: 'js',
                        }));
                    },
                }],
            });
            fs.writeFileSync(
                path.join(dstDir, 'package.json'),
                JSON.stringify({ name: pkg.name, version: pkg.version, type: 'module', main: './index.js', exports: { '.': './index.js' } }) + '\n'
            );
        } else if (pkgName === '@vscode/fs-copyfile') {
            fs.writeFileSync(
                path.join(dstDir, 'index.cjs'),
                `'use strict';
const fs = require('node:fs');
function copyFile(src, dst, cb) {
  if (typeof cb === 'function') return fs.copyFile(src, dst, cb);
  return fs.promises.copyFile(src, dst);
}
function copyFileSync(src, dst) {
  return fs.copyFileSync(src, dst);
}
module.exports = { copyFile, copyFileSync };
`
            );
            fs.writeFileSync(
                path.join(dstDir, 'index.mjs'),
                `import { createRequire as __dfReq } from 'node:module';
const _mod = __dfReq(import.meta.url)('./index.cjs');
export default _mod;
export const copyFile = _mod.copyFile;
export const copyFileSync = _mod.copyFileSync;
`
            );
            fs.writeFileSync(
                path.join(dstDir, 'package.json'),
                JSON.stringify({
                    name: pkg.name,
                    version: pkg.version,
                    main: './index.cjs',
                    exports: { '.': { import: './index.mjs', require: './index.cjs', default: './index.cjs' } },
                }) + '\n'
            );
        } else {
            const mainRel = typeof pkg.main === 'string'
                ? pkg.main
                : (typeof pkg.exports?.['.'] === 'string' ? pkg.exports['.'] : (pkg.exports?.['.']?.default || 'index.js'));
            const entry = path.join(srcDir, mainRel);
            const isEsmPkg = pkg.type === 'module' || mainRel.endsWith('.mjs');
            const outJs = path.join(dstDir, isEsmPkg ? 'index.js' : 'index.cjs');
            await esbuild.build({
                entryPoints: [entry],
                bundle: true,
                platform: 'node',
                target: 'node22',
                format: isEsmPkg ? 'esm' : 'cjs',
                minify: true,
                ...(isEsmPkg ? {
                    banner: {
                        js: "import { createRequire as __dfCreateRequire } from 'node:module'; const require = __dfCreateRequire(import.meta.url);",
                    },
                } : {}),
                external: ['*.node', 'bufferutil', 'utf-8-validate', 'keytar', '@vscode/windows-ca-certs', 'electron'],
                outfile: outJs,
            });
            if (pkgName === '@vscode/deviceid' && fs.existsSync(outJs)) {
                let devJs = fs.readFileSync(outJs, 'utf8');
                devJs = devJs
                    .replace(/process\.platform==="freebsd"\)/g, 'process.platform==="freebsd"||process.platform==="dinoforge")')
                    .replace(/process\.platform!=="freebsd"\)/g, 'process.platform!=="freebsd"&&process.platform!=="dinoforge")');
                fs.writeFileSync(outJs, devJs, 'utf8');
            }
            if (isEsmPkg) {
                fs.writeFileSync(
                    path.join(dstDir, 'package.json'),
                    JSON.stringify({
                        name: pkg.name,
                        version: pkg.version,
                        type: 'module',
                        main: './index.js',
                        exports: { '.': './index.js' },
                    }) + '\n'
                );
            } else {
                let exportKeys = [];
                try {
                    const loaded = require(outJs);
                    if (loaded && (typeof loaded === 'object' || typeof loaded === 'function')) {
                        exportKeys = Object.keys(loaded).filter((k) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) && k !== 'default' && k !== '__esModule');
                    }
                } catch {}
                const reexports = exportKeys.map((k) => `export const ${k} = _mod.${k};`).join('\n');
                fs.writeFileSync(
                    path.join(dstDir, 'index.mjs'),
                    `import { createRequire as __dfReq } from 'node:module';\nconst _mod = __dfReq(import.meta.url)('./index.cjs');\nexport default _mod;\n${reexports}\n`
                );
                fs.writeFileSync(
                    path.join(dstDir, 'package.json'),
                    JSON.stringify({
                        name: pkg.name,
                        version: pkg.version,
                        main: './index.cjs',
                        exports: { '.': { import: './index.mjs', require: './index.cjs', default: './index.cjs' } },
                    }) + '\n'
                );
            }
        }
        continue;
    }

    copyDirFiltered(srcDir, dstDir, (fullPath, entry) => {
        if (entry.isDirectory()) {
            if (['node_modules', 'test', 'tests', 'docs', 'doc', 'example', 'examples', 'src', 'typings', 'dist-esm'].includes(entry.name)) {
                return false;
            }
            return true;
        }
        const name = entry.name;
        if (/\.(d\.ts|d\.mts|d\.cts|map|ts|mts|cts|md|markdown|gyp|c|cc|cpp|h|hpp|yml|yaml|txt)$/i.test(name)) {
            return false;
        }
        if (/^(license|licence|readme|changelog|authors|contributors|history)/i.test(name)) {
            return false;
        }
        if (pkgName === '@vscode/tree-sitter-wasm' && name.endsWith('.wasm') && !keepTreeSitterWasm.has(name)) {
            return false;
        }
        if (pkgName === 'katex') {
            const rel = path.relative(srcDir, fullPath);
            if (!['package.json', 'dist/katex.min.js', 'dist/katex.min.css'].includes(rel)) {
                return false;
            }
        }
        if (pkgName === 'jschardet') {
            const rel = path.relative(srcDir, fullPath);
            return rel === 'package.json' || rel === 'dist/jschardet.min.js';
        }
        if (pkgName === 'tas-client') {
            const rel = path.relative(srcDir, fullPath);
            return rel === 'package.json' || rel === 'dist/tas-client.min.js';
        }
        if (pkgName === '@microsoft/1ds-core-js' || pkgName === '@microsoft/1ds-post-js') {
            const rel = path.relative(srcDir, fullPath);
            return rel === 'package.json' || rel === 'bundle/ms.core.min.js' || rel === 'bundle/ms.post.min.js';
        }
        return true;
    });
}

// Provide @vscode/ripgrep-universal wrapper pointing to DinoForgeOS /bin/rg (or host PATH rg fallback).
const rgDst = path.join(outWorkbench, 'node_modules/@vscode/ripgrep-universal');
fs.mkdirSync(rgDst, { recursive: true });
fs.writeFileSync(
    path.join(rgDst, 'package.json'),
    JSON.stringify({
        name: '@vscode/ripgrep-universal',
        version: '1.18.0',
        main: './index.cjs',
        exports: { '.': { import: './index.mjs', require: './index.cjs', default: './index.cjs' } },
    }) + '\n'
);
fs.writeFileSync(
    path.join(rgDst, 'index.cjs'),
    `'use strict';
const fs = require('node:fs');
const rgPath = fs.existsSync('/bin/rg') ? '/bin/rg' : 'rg';
function binPathFor() { return rgPath; }
module.exports = { rgPath, binPathFor };
`
);
fs.writeFileSync(
    path.join(rgDst, 'index.mjs'),
    `import { createRequire as __dfReq } from 'node:module';
const _mod = __dfReq(import.meta.url)('./index.cjs');
export default _mod;
export const rgPath = _mod.rgPath;
export const binPathFor = _mod.binPathFor;
`
);

// Provide @vscode/spdlog wrapper in out-workbench (uses b2u.2 spdlog.node on DinoForgeOS,
// with a clean fs-backed fallback when running host smoke tests on macOS/Linux).
const spdlogDst = path.join(outWorkbench, 'node_modules/@vscode/spdlog');
fs.mkdirSync(spdlogDst, { recursive: true });
fs.writeFileSync(
    path.join(spdlogDst, 'package.json'),
    JSON.stringify({
        name: '@vscode/spdlog',
        version: '0.15.8',
        main: './index.cjs',
        exports: { '.': { import: './index.mjs', require: './index.cjs', default: './index.cjs' } },
    }) + '\n'
);
fs.writeFileSync(
    path.join(spdlogDst, 'index.cjs'),
    `'use strict';
const fs = require('node:fs');
const path = require('node:path');
let native = null;
for (const c of [
  path.join(__dirname, 'build', 'Release', 'spdlog.node'),
  '/lib/node_modules/spdlog.node',
  '/usr/lib/node_modules/spdlog.node',
]) {
  if (fs.existsSync(c)) {
    const mod = { exports: {} };
    process.dlopen(mod, c);
    native = mod.exports;
    break;
  }
}
exports.version = native ? native.version : 11300;
exports.setFlushOn = function setFlushOn(lvl) {
  if (native && typeof native.setFlushOn === 'function') {
    return native.setFlushOn(lvl);
  }
};
exports.createAsyncRotatingLogger = async function createAsyncRotatingLogger(name, filename, maxFileSize, maxFiles) {
  if (native && typeof native.createAsyncRotatingLogger === 'function') {
    return native.createAsyncRotatingLogger(name, filename, maxFileSize, maxFiles);
  }
  let level = 2;
  const write = (lvl, msg) => {
    if (lvl < level) return;
    try { fs.appendFileSync(filename, msg + '\\n'); } catch {}
  };
  return {
    setLevel(l) { level = l; },
    getLevel() { return level; },
    setPattern() {},
    clearFormatters() {},
    trace(m) { write(0, m); },
    debug(m) { write(1, m); },
    info(m) { write(2, m); },
    warn(m) { write(3, m); },
    error(m) { write(4, m); },
    critical(m) { write(5, m); },
    flush() {},
    drop() {},
  };
};
`
);
fs.writeFileSync(
    path.join(spdlogDst, 'index.mjs'),
    `import { createRequire as __dfReq } from 'node:module';
const _mod = __dfReq(import.meta.url)('./index.cjs');
export default _mod;
export const version = _mod.version;
export const setFlushOn = _mod.setFlushOn;
export const createAsyncRotatingLogger = _mod.createAsyncRotatingLogger;
`
);

// Use AF_UNIX pipe transport (_listenOnPipe) instead of SCM_RIGHTS socket passing on DinoForgeOS.
const serverMainPath = path.join(outWorkbench, 'out/server-main.js');
if (fs.existsSync(serverMainPath)) {
    let srvJs = fs.readFileSync(serverMainPath, 'utf8');
    const canSendPat = /this\._canSendSocket=!([A-Za-z0-9_$]+)\|\|!this\._environmentService\.args\["socket-path"\]/g;
    if (canSendPat.test(srvJs)) {
        srvJs = srvJs.replace(
            canSendPat,
            'this._canSendSocket=!(process.platform==="dinoforge"||process.env.DINOFORGE_OS==="1")&&(!$1||!this._environmentService.args["socket-path"])'
        );
    }
    const pipePat = /async _pipeSockets\(e,n\)\{o\.add\(n\.socket\),o\.add\(n\.socket\.onData\(i=>e\.write\(i\.buffer\)\)\),o\.add\(G\.fromNodeEventEmitter\(e,"data"\)\(i=>n\.socket\.write\(U\.wrap\(i\)\)\)\),n\.initialDataChunk\.byteLength>0&&e\.write\(n\.initialDataChunk\.buffer\)\}/;
    if (pipePat.test(srvJs)) {
        srvJs = srvJs.replace(
            pipePat,
            'async _pipeSockets(e,n){this._pipeDisp?.dispose();let o=new pe;this._pipeDisp=o;this._pipeClient=e;o.add(n.socket);let i=()=>{if(this._pipeDisp===o){this._log("_pipeSockets closed");try{!e.destroyed&&!e.writableEnded&&e.end()}catch{}o.dispose()}};o.add(n.socket.onEnd(i)),o.add(n.socket.onClose(i)),o.add(G.fromNodeEventEmitter(e,"end")(i)),o.add(G.fromNodeEventEmitter(e,"close")(i)),o.add(G.fromNodeEventEmitter(e,"error")(i)),o.add(n.socket.onData(s=>e.write(s.buffer))),o.add(G.fromNodeEventEmitter(e,"data")(s=>n.socket.write(U.wrap(s)))),n.initialDataChunk.byteLength>0&&e.write(n.initialDataChunk.buffer)}'
        );
    }
    const reconnPat = /acceptReconnection\(e,n,o\)\{this\._remoteAddress=e,this\._log\("The client has reconnected\."\);let i=new FS\(n,o\);if\(!this\._extensionHostProcess\)\{this\._connectionData=i;return\}this\._sendSocketToExtensionHost\(this\._extensionHostProcess,i\)\}/;
    if (reconnPat.test(srvJs)) {
        srvJs = srvJs.replace(
            reconnPat,
            'acceptReconnection(e,n,o){this._remoteAddress=e,this._log("The client has reconnected."),!this._canSendSocket&&n instanceof Oa&&n.setRecordInflateBytes(!1);let i=new FS(n,o);if(!this._extensionHostProcess){this._connectionData=i;return}if(!this._canSendSocket){this._log("acceptReconnection: pipe mode swapping socket (pipeConnected="+Boolean(this._pipeClient)+")");if(this._pipeClient&&!this._pipeClient.destroyed){this._pipeDisp?.dispose();this._pipeDisp=null;try{this._connectionData?.socket?.end()}catch{}this._connectionData=i;this._pipeSockets(this._pipeClient,i)}else{try{this._connectionData?.socket?.end()}catch{}this._connectionData=i}return}this._sendSocketToExtensionHost(this._extensionHostProcess,i)}'
        );
    }
    const cleanPat = /_cleanResources\(\)\{this\._disposed\|\|\(this\._disposed=!0,this\._connectionData&&\(this\._connectionData\.socket\.end\(\),this\._connectionData=null\),this\._extensionHostProcess&&\(this\._extensionHostProcess\.kill\(\),this\._extensionHostProcess=null\),this\._onClose\.fire\(void 0\)\)\}/;
    if (cleanPat.test(srvJs)) {
        srvJs = srvJs.replace(
            cleanPat,
            '_cleanResources(){if(this._prePipeKa){clearInterval(this._prePipeKa);this._prePipeKa=null}this._disposed||(this._disposed=!0,this._connectionData&&(this._connectionData.socket.end(),this._connectionData=null),this._extensionHostProcess&&(this._extensionHostProcess.kill(),this._extensionHostProcess=null),this._onClose.fire(void 0))}'
        );
    }
    const pipeWaitPat = /this\._cleanResources\(\)\}\),i\)i\.on\("connection",m=>\{this\._log\("Pipe client connected from ExtensionHost"\);i\.close\(\),this\._pipeSockets\(m,this\._connectionData\)\}\);else\{/;
    if (pipeWaitPat.test(srvJs)) {
        srvJs = srvJs.replace(
            pipeWaitPat,
            'this._cleanResources()}),i){this._prePipeKa=setInterval(()=>{if(!this._disposed&&!this._pipeClient&&this._connectionData?.socket){const k=U.alloc(13);k.buffer.fill(0);k.writeUInt8(9,0);try{this._connectionData.socket.write(k)}catch{}}},5e3);i.on("connection",m=>{if(this._prePipeKa){clearInterval(this._prePipeKa);this._prePipeKa=null}this._log("Pipe client connected from ExtensionHost");i.close(),this._pipeSockets(m,this._connectionData)})}else{'
        );
    }
    fs.writeFileSync(serverMainPath, srvJs, 'utf8');
}
const wbJsPath = path.join(outWorkbench, 'out/vs/code/browser/workbench/workbench.js');
if (fs.existsSync(wbJsPath)) {
    let wbJs = fs.readFileSync(wbJsPath, 'utf8');
    const oldWbTo = 'let f=setTimeout(()=>{m("The remote extension host took longer than 60s to send its ready message.")},6e4)';
    if (wbJs.includes(oldWbTo)) {
        wbJs = wbJs.replace(
            oldWbTo,
            'let f=setTimeout(()=>{m("The remote extension host took longer than 180s to send its ready message.")},18e4)'
        );
        fs.writeFileSync(wbJsPath, wbJs, 'utf8');
    }
}
NODE

package_scm_extensions

echo "==> Workbench build complete!"
echo "    Path: ${OUT_WORKBENCH}"
echo "    Size: $(du -sh "${OUT_WORKBENCH}" | awk '{print $1}')"
echo "    Inodes (files+dirs): $(find "${OUT_WORKBENCH}" | wc -l | tr -d ' ')"
echo "    Files only: $(find "${OUT_WORKBENCH}" -type f | wc -l | tr -d ' ')"
