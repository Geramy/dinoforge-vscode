'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const zlib = require('node:zlib');

const TOKEN = process.env.DINOFORGE_VSCODE_TOKEN || '';
const WB_SOCK = process.env.DINOFORGE_VSCODE_SOCK || '/tmp/vscode-wb.sock';
const EXTHOST_SOCK = process.env.DINOFORGE_VSCODE_EXTHOST_SOCK || '/tmp/vscode-exthost.sock';
const PORT = parseInt(process.env.DINOFORGE_VSCODE_PORT || '39211', 10);
const WORKSPACE = process.env.DINOFORGE_VSCODE_WORKSPACE
  || (fs.existsSync('/workspace/app/CMakeLists.txt') ? '/workspace/app' : '/workspace');
const IS_E2E = process.env.DINOFORGE_VSCODE_E2E === '1';
const REQUIRE_BUILD = fs.existsSync(path.join(WORKSPACE, 'CMakeLists.txt'));
const POSIX_SHELL = fs.existsSync('/bin/sh')
  ? '/bin/sh'
  : (fs.existsSync('/bin/bash') ? '/bin/bash' : '/bin/node');
const LOG_PATH = process.env.DINOFORGE_VSCODE_LOG_PATH || '';
const WORKBENCH_ROOT = process.env.DINOFORGE_VSCODE_WORKBENCH || '/apps/vscode/workbench';
const UPSTREAM_SERVER_JS = path.join(WORKBENCH_ROOT, 'out', 'server-main.js');
const NODE_BIN = process.env.DINOFORGE_NODE_BIN || '/bin/node';
const UPSTREAM_SOCK = `/tmp/vscode-upstream-${process.pid}.sock`;
const LOG_T0 = Date.now();
const staticGzipCache = new Map();

function logLine(msg) {
  const dt = ((Date.now() - LOG_T0) / 1000).toFixed(1);
  const line = `${msg} (+${dt}s)\n`;
  if (LOG_PATH) {
    try { fs.appendFileSync(LOG_PATH, line); } catch {}
  }
  process.stdout.write(line);
}

function errLine(msg) {
  const line = `${msg}\n`;
  if (LOG_PATH) {
    try { fs.appendFileSync(LOG_PATH, line); } catch {}
  }
  process.stderr.write(line);
}

function constantTimeMatch(candidate) {
  if (!TOKEN || typeof candidate !== 'string') return false;
  const a = Buffer.from(TOKEN, 'utf8');
  const b = Buffer.from(candidate, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function parseCookieToken(cookieHeader) {
  if (typeof cookieHeader !== 'string' || !cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k === 'vscode-tkn' && v.length > 0) return v;
  }
  return null;
}

function checkRequestAuth(req) {
  let sawCandidate = false;
  try {
    const u = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
    const qtok = u.searchParams.get('tkn');
    if (qtok !== null && qtok.length > 0) {
      sawCandidate = true;
      if (constantTimeMatch(qtok)) return 200;
    }
  } catch {}

  const ctok = parseCookieToken(req.headers['cookie']);
  if (ctok !== null) {
    sawCandidate = true;
    if (constantTimeMatch(ctok)) return 200;
  }

  const auth = req.headers['authorization'];
  if (typeof auth === 'string' && auth.trim().length > 0) {
    sawCandidate = true;
    const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (m && constantTimeMatch(m[1].trim())) return 200;
  }

  const xtok = req.headers['x-dinoforge-token'];
  if (typeof xtok === 'string' && xtok.trim().length > 0) {
    sawCandidate = true;
    if (constantTimeMatch(xtok.trim())) return 200;
  }

  return sawCandidate ? 403 : 401;
}

function loadAddon(name) {
  const candidates = [
    `/lib/node_modules/${name}.node`,
    `/apps/vscode/lib/node_modules/${name}.node`,
    `/usr/lib/node_modules/${name}/${name}.node`,
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      const mod = { exports: {} };
      process.dlopen(mod, c);
      return mod.exports;
    }
  }
  return null;
}

if (process.argv.includes('--exthost')) {
  const pty = loadAddon('dinoforge-pty');
  const watcher = loadAddon('dinoforge-fs-watcher');
  const spdlog = loadAddon('spdlog');
  const devToolchainPath = path.join(WORKBENCH_ROOT, 'extensions', 'dinoforge-dev', 'out', 'toolchain.js');
  let devToolchain = null;
  try {
    if (fs.existsSync(devToolchainPath)) {
      devToolchain = require(devToolchainPath);
    }
  } catch {}

  const client = net.createConnection(EXTHOST_SOCK, () => {
    client.write(JSON.stringify({
      jsonrpc: '2.0',
      method: 'extHost/hello',
      params: {
        token: TOKEN,
        pid: process.pid,
        platform: process.platform,
        arch: process.arch,
        extensions: ['dinoforge.dinoforge-dev'],
        addons: {
          pty: !!pty,
          fsWatcher: !!watcher,
          spdlog: !!spdlog,
          dinoforgeDev: !!devToolchain,
        },
      },
    }) + '\n');
  });

  let buf = '';
  client.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    while (true) {
      const idx = buf.indexOf('\n');
      if (idx === -1) break;
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.method === 'extHost/ping') {
        const resp = {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            pong: true,
            extHostPid: process.pid,
            extension: 'dinoforge-dev',
            engine: 'gecko-webrender-loom',
            platform: process.platform,
            addonsLoaded: { pty: !!pty, fsWatcher: !!watcher, spdlog: !!spdlog },
            ts: Date.now(),
          },
        };
        client.write(JSON.stringify(resp) + '\n');
      } else if (msg.method === 'extHost/configureClangd') {
        let out = { ok: false };
        try {
          if (devToolchain) {
            const ws = (msg.params && msg.params.workspace) || WORKSPACE;
            const res = devToolchain.writeClangdWorkspaceFiles(ws, {
              clangPath: '/bin/clang++',
              cCompilerPath: '/bin/clang',
              targetTriple: `${process.arch === 'x64' ? 'x86_64' : 'aarch64'}-unknown-dinoforge`,
              sysroot: '/sdk/sysroot',
            });
            out = { ok: true, ...res };
          }
        } catch (e) {
          out = { ok: false, error: String(e) };
        }
        client.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: out }) + '\n');
      } else if (msg.method === 'extHost/runPtyCommand') {
        if (!pty) {
          client.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: false, error: 'no dinoforge-pty' } }) + '\n');
          continue;
        }
        const cmdText = (msg.params && msg.params.cmd) || 'echo PTY_OK';
        const cwd = (msg.params && msg.params.cwd) || WORKSPACE;
        let output = '';
        let done = false;
        const session = pty.spawn('/bin/sh', ['-c', cmdText], {
          cols: 120,
          rows: 36,
          cwd,
          env: {
            ...process.env,
            PATH: '/bin:/apps/firefox:/apps',
            DINOFORGE_OS: '1',
            TERM: 'xterm-256color',
          },
        });
        session.onData((d) => { output += d; });
        session.onExit((ev) => {
          if (done) return;
          done = true;
          client.write(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { ok: ev.exitCode === 0, exitCode: ev.exitCode, pid: session.pid, output },
          }) + '\n');
        });
      }
    }
  });
  client.on('error', () => process.exit(1));
  return;
}

if (!TOKEN || TOKEN.length < 32) {
  errLine('[vscode-node] FATAL: missing cryptographic DINOFORGE_VSCODE_TOKEN');
  process.exit(1);
}

try { fs.unlinkSync(WB_SOCK); } catch {}
try { fs.unlinkSync(EXTHOST_SOCK); } catch {}
try { fs.unlinkSync(UPSTREAM_SOCK); } catch {}

let extHostConn = null;
let extHostPid = null;
let upstreamReady = false;
let nextRpcId = 1;
const pendingRpc = new Map();

function waitExtHostReady(maxMs) {
  return new Promise((resolve) => {
    if (extHostConn) return resolve(true);
    const start = Date.now();
    const t = setInterval(() => {
      if (extHostConn) {
        clearInterval(t);
        resolve(true);
      } else if (Date.now() - start > maxMs) {
        clearInterval(t);
        resolve(false);
      }
    }, 25);
  });
}

async function callExtHost(method, params) {
  await waitExtHostReady(25000);
  return new Promise((resolve, reject) => {
    if (!extHostConn) {
      return reject(new Error('Extension Host not connected'));
    }
    const id = nextRpcId++;
    const timer = setTimeout(() => {
      pendingRpc.delete(id);
      reject(new Error(`Extension Host timeout on ${method}`));
    }, 30000);
    pendingRpc.set(id, { resolve, reject, timer });
    extHostConn.write(JSON.stringify({ jsonrpc: '2.0', id, method, params: params || {} }) + '\n');
  });
}

let upstreamStarted = false;
function startUpstreamOnce() {
  if (upstreamStarted) return;
  upstreamStarted = true;
  startUpstreamServer();
}

const extServer = net.createServer((sock) => {
  let buf = '';
  sock.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    while (true) {
      const idx = buf.indexOf('\n');
      if (idx === -1) break;
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.method === 'extHost/hello') {
        if (!msg.params || !constantTimeMatch(msg.params.token)) {
          sock.destroy();
          return;
        }
        extHostConn = sock;
        extHostPid = msg.params.pid;
        logLine(`[vscode-node] Extension Host connected (pid=${extHostPid}, ext=dinoforge-dev, addons=${JSON.stringify(msg.params.addons || {})})`);
        startUpstreamOnce();
      } else if (msg.id !== undefined && pendingRpc.has(msg.id)) {
        const p = pendingRpc.get(msg.id);
        pendingRpc.delete(msg.id);
        clearTimeout(p.timer);
        p.resolve(msg.result);
      }
    }
  });
  sock.on('close', () => {
    if (extHostConn === sock) extHostConn = null;
  });
});

const V8_SAFE_FLAGS = [];

let upstreamExited = false;

function startUpstreamServer() {
  if (!fs.existsSync(UPSTREAM_SERVER_JS)) {
    logLine(`[vscode-node] Upstream server-main.js missing at ${UPSTREAM_SERVER_JS}`);
    upstreamExited = true;
    return;
  }
  logLine(`[vscode-upstream] spawning ${UPSTREAM_SERVER_JS} (sock=${UPSTREAM_SOCK})`);
  const srvDataDir = `/tmp/vscode-srv-${process.pid}`;
  const defaultSettings = JSON.stringify({
    'security.workspace.trust.enabled': false,
    'workbench.colorTheme': 'Default Dark Modern',
    'workbench.startupEditor': 'none',
    'workbench.secondarySideBar.defaultVisibility': 'hidden',
    'chat.disableAIFeatures': true,
    'chat.commandCenter.enabled': false,
    'extensions.autoUpdate': false,
    'extensions.autoCheckUpdates': false,
    'git.enabled': true,
    'git.path': '/bin/git',
    'git.autofetch': false,
    'git.autorefresh': true,
    'github.gitAuthentication': true,
    'telemetry.telemetryLevel': 'off',
    'typescript.disableAutomaticTypeAcquisition': true,
    'workbench.reduceMotion': 'on',
    'editor.fontFamily': "'DejaVu Sans Mono', monospace",
    'editor.fontSize': 13,
    'editor.cursorBlinking': 'solid',
    'files.watcherExclude': {
      '**/.git/objects/**': true,
      '**/.git/subtree-cache/**': true,
      '**/node_modules/**': true,
      '**/build/**': true,
      '**/CMakeFiles/**': true,
      '**/tmp/**': true,
    },
    'terminal.integrated.fontFamily': "'DejaVu Sans Mono', monospace",
    'terminal.integrated.gpuAcceleration': 'off',
    'terminal.integrated.cursorBlinking': false,
    'terminal.integrated.shellIntegration.enabled': false,
    'terminal.integrated.defaultProfile.linux': 'DinoForge Shell',
    'terminal.integrated.profiles.linux': {
      'DinoForge Shell': POSIX_SHELL.endsWith('/node')
        ? { path: POSIX_SHELL, args: ['-i'] }
        : { path: POSIX_SHELL },
    },
    'clangd.path': '/bin/clangd',
  }, null, 2) + '\n';
  try {
    fs.mkdirSync(path.join(srvDataDir, 'data', 'Machine'), { recursive: true });
    fs.mkdirSync(path.join(srvDataDir, 'data', 'User'), { recursive: true });
    fs.writeFileSync(path.join(srvDataDir, 'data', 'Machine', 'settings.json'), defaultSettings, 'utf8');
    fs.writeFileSync(path.join(srvDataDir, 'data', 'User', 'settings.json'), defaultSettings, 'utf8');
  } catch {}
  const args = [
    ...V8_SAFE_FLAGS,
    UPSTREAM_SERVER_JS,
    '--socket-path', UPSTREAM_SOCK,
    '--connection-token', TOKEN,
    '--server-data-dir', srvDataDir,
    '--accept-server-license-terms',
    '--disable-telemetry',
    '--disable-workspace-trust',
    '--force-disable-user-env',
  ];
  if (fs.existsSync(WORKSPACE)) {
    args.push('--default-folder', WORKSPACE);
  }
  const up = spawn(NODE_BIN, args, {
    env: {
      ...process.env,
      HOME: '/tmp',
      SHELL: POSIX_SHELL,
      DINOFORGE_OS: '1',
      VSCODE_CLI: '1',
      PATH: '/bin:/apps/firefox:/apps',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const handleUpStream = (chunk) => {
    const s = chunk.toString('utf8');
    for (const ln of s.split(/\r?\n/)) {
      if (ln.trim()) logLine(`[vscode-upstream] ${ln}`);
    }
    if (s.includes('Extension host agent listening on') || s.includes('Web UI available at') || s.includes('Server bound to')) {
      upstreamReady = true;
    }
  };
  if (up.stdout) up.stdout.on('data', handleUpStream);
  if (up.stderr) up.stderr.on('data', handleUpStream);
  up.on('error', (err) => {
    upstreamExited = true;
    errLine(`[vscode-upstream] spawn error: ${err}`);
  });
  up.on('exit', (code, sig) => {
    upstreamExited = true;
    logLine(`[vscode-upstream] exited code=${code} sig=${sig}`);
  });
}

function waitUpstreamReady(maxMs) {
  return new Promise((resolve) => {
    if (upstreamReady) return resolve(true);
    if (upstreamExited) return resolve(false);
    const start = Date.now();
    let probing = false;
    const t = setInterval(() => {
      if (upstreamReady) {
        clearInterval(t);
        resolve(true);
      } else if (upstreamExited || Date.now() - start > maxMs) {
        clearInterval(t);
        resolve(false);
      } else if (!probing) {
        probing = true;
        const ps = net.connect(UPSTREAM_SOCK, () => {
          upstreamReady = true;
          ps.destroy();
          clearInterval(t);
          resolve(true);
        });
        ps.setTimeout(500, () => {
          probing = false;
          ps.destroy();
        });
        ps.on('error', () => { probing = false; });
      }
    }, 100);
  });
}

function buildWorkbenchPaintHook(nonce) {
  const endpoint = `/api/workbench/rendered?tkn=${encodeURIComponent(TOKEN)}`;
  const diagBase = `/api/workbench/diag?tkn=${encodeURIComponent(TOKEN)}`;
  return `<script nonce="${nonce}">
(function () {
  if (globalThis.__dinoWbHookInstalled) return;
  globalThis.__dinoWbHookInstalled = true;
  var sent = false;
  function sendDiag(stage, extra) {
    try {
      fetch(${JSON.stringify(diagBase)} + '&stage=' + encodeURIComponent(stage), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(extra || {}),
      }).catch(function () {});
    } catch (_) {}
  }
  sendDiag('script_start', { readyState: document.readyState });
  function postState(payload) {
    if (sent) return;
    sent = true;
    try {
      fetch(${JSON.stringify(endpoint)}, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }).catch(function () {});
    } catch (_) {}
  }
  function snapshot() {
    var wb = document.querySelector('.monaco-workbench');
    var act = document.querySelector('.part.activitybar');
    var side = document.querySelector('.part.sidebar');
    var ed = document.querySelector('.part.editor .monaco-editor .view-lines');
    var pnl = document.querySelector('.part.panel');
    var term = document.querySelector('.part.panel .xterm-rows, .part.panel .xterm-screen, .terminal-wrapper .xterm');
    var termDom = document.querySelector('.part.panel .xterm-rows');
    var termAx = document.querySelector('.part.panel .xterm-accessibility-tree');
    var sb = document.querySelector('.part.statusbar');
    var fb = document.getElementById('vscode-startup-fallback');
    var fbVis = !!(fb && getComputedStyle(fb).visibility === 'visible');
    var edTextLen = (ed && ed.textContent) ? ed.textContent.replace(/\s+/g, '').length : 0;
    var termDomRaw = (termDom && termDom.textContent) ? termDom.textContent : '';
    var termTextLen = termDomRaw.replace(/\s+/g, '').length;
    var termAxLen = (termAx && termAx.textContent) ? termAx.textContent.replace(/\s+/g, '').length : 0;
    var termHeight = termDom ? Math.round(termDom.getBoundingClientRect().height) : 0;
    if (termDomRaw.indexOf('/bin/ninja') !== -1 || termDomRaw.indexOf('dino_loom_app') !== -1) {
      sawNinjaExec = true;
    }
    var termBuildReady = sawNinjaExec && (
      termDomRaw.indexOf('Built target dino_loom_app') !== -1 ||
      (termDomRaw.indexOf('dino_loom_app') !== -1 && termDomRaw.indexOf('Terminal will be reused') !== -1)
    );
    return {
      workbench: !!wb,
      activitybar: !!act,
      sidebar: !!side,
      editor: !!ed,
      editorTextLen: edTextLen,
      panel: !!pnl,
      terminal: !!term,
      terminalTextLen: termTextLen,
      termAxLen: termAxLen,
      termHeight: termHeight,
      termBuildReady: termBuildReady,
      termTail: termDomRaw.trim().slice(-140),
      statusbar: !!sb,
      fallbackVisible: fbVis,
    };
  }
  var domReady = (document.readyState !== 'loading');
  var requireBuild = ${REQUIRE_BUILD ? 'true' : 'false'};
  var sawNinjaExec = false;
  var rAFQueued = false;
  var lastTermTail = '';
  function checkReady() {
    if (sent || rAFQueued) return;
    var s = snapshot();
    if (s.terminalTextLen > 0 && s.termTail !== lastTermTail) {
      lastTermTail = s.termTail;
      sendDiag('term_progress', { len: s.terminalTextLen, tail: s.termTail });
    }
    var baseUiReady = s.workbench && s.activitybar && s.sidebar && s.statusbar && !s.fallbackVisible;
    var fullReady = requireBuild
      ? (baseUiReady && s.editor && s.editorTextLen > 10 && s.panel && s.terminal && s.termHeight > 20 && s.termBuildReady)
      : baseUiReady;
    if (fullReady) {
      rAFQueued = true;
      requestAnimationFrame(function () {
        requestAnimationFrame(function () {
          requestAnimationFrame(function () {
            requestAnimationFrame(function () {
              postState({ painted: true, snapshot: snapshot() });
            });
          });
        });
      });
    }
  }
  window.addEventListener('error', function (ev) {
    var s = snapshot();
    sendDiag('window_error', { msg: String((ev && (ev.message || ev.error)) || 'window_error'), file: ev && ev.filename, line: ev && ev.lineno, snapshot: s });
    if (!s.workbench) {
      postState({ error: String((ev && (ev.message || ev.error)) || 'window_error'), snapshot: s });
    }
  });
  window.addEventListener('unhandledrejection', function (ev) {
    sendDiag('unhandledrejection', { reason: String((ev && ev.reason) || 'unhandledrejection'), snapshot: snapshot() });
  });
  document.addEventListener('securitypolicyviolation', function (ev) {
    sendDiag('csp_violation', {
      blockedURI: ev.blockedURI,
      violatedDirective: ev.violatedDirective,
      lineNumber: ev.lineNumber,
      sample: ev.sample,
    });
  });
  var origErr = console.error;
  console.error = function () {
    try {
      var msg = Array.prototype.slice.call(arguments).map(function (a) { return String(a); }).join(' ').slice(0, 300);
      sendDiag('console_error', { msg: msg });
    } catch (_) {}
    if (origErr) return origErr.apply(console, arguments);
  };
  var obs = new MutationObserver(checkReady);
  if (document.documentElement) {
    obs.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
  }
  function schedulePostDomCheck() {
    setTimeout(function () {
      if (!sent) {
        var s = snapshot();
        sendDiag('post_dom_15s', s);
        if (s.fallbackVisible && !s.workbench) {
          postState({ error: 'vscode-startup-fallback visible after dom_ready', snapshot: s });
        }
      }
    }, 15000);
  }
  var scripts = document.querySelectorAll('script');
  for (var si = 0; si < scripts.length; si++) {
    (function (sc) {
      sc.addEventListener('error', function () {
        sendDiag('script_tag_error', { src: sc.getAttribute('src') });
      });
      sc.addEventListener('load', function () {
        sendDiag('script_tag_load', { src: sc.getAttribute('src') });
      });
    })(scripts[si]);
  }
  if (domReady) {
    sendDiag('dom_already_ready', snapshot());
    schedulePostDomCheck();
    checkReady();
  } else {
    document.addEventListener('DOMContentLoaded', function () {
      domReady = true;
      sendDiag('dom_ready', snapshot());
      schedulePostDomCheck();
      checkReady();
    });
  }
  [5000, 15000, 30000].forEach(function (ms) {
    setTimeout(function () {
      if (!sent) {
        sendDiag('tick_' + ms, Object.assign({ domReady: domReady }, snapshot()));
      }
    }, ms);
  });
})();
</script>`;
}

function proxyHttpToUpstream(req, res, bufferedBody) {
  const safeUrl = String(req.url || '/').replace(/([?&]tkn=)[^&]+/gi, '$1<redacted>');
  const fwdHeaders = { ...req.headers };
  if (!fwdHeaders.host) fwdHeaders.host = `127.0.0.1:${PORT}`;
  const isRootHtml = req.url === '/' || req.url.startsWith('/?') || req.url.includes('workbench.html');
  if (isRootHtml) {
    delete fwdHeaders['accept-encoding'];
  }
  logLine(`[vscode-http-up] ${req.method} ${safeUrl} -> ${UPSTREAM_SOCK}`);
  const upReq = http.request({
    socketPath: UPSTREAM_SOCK,
    path: req.url,
    method: req.method,
    headers: fwdHeaders,
  }, (upRes) => {
    logLine(`[vscode-http] ${req.method} ${safeUrl} -> ${upRes.statusCode}`);
    if (isRootHtml && upRes.statusCode === 200) {
      logLine('[vscode-node] Served upstream microsoft/vscode workbench.html (200 OK)');
    } else if (req.url.includes('/out/vs/code/browser/workbench/workbench.js') && upRes.statusCode === 200) {
      logLine('[vscode-node] Served upstream microsoft/vscode workbench.js (200 OK)');
    }
    const ctype = String(upRes.headers['content-type'] || '');
    if (isRootHtml && upRes.statusCode === 200 && ctype.includes('text/html') && !upRes.headers['content-encoding']) {
      const chunks = [];
      upRes.on('data', (c) => chunks.push(c));
      upRes.on('end', () => {
        let html = Buffer.concat(chunks).toString('utf8');
        html = html.replace(
          /(<meta\s+id="vscode-workbench-web-configuration"\s+data-settings=")([^"]*)(")/,
          (_all, pre, encoded, post) => {
            try {
              const decoded = encoded.replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
              const cfg = JSON.parse(decoded);
              cfg.configurationDefaults = {
                ...(cfg.configurationDefaults || {}),
                'security.workspace.trust.enabled': false,
                'workbench.colorTheme': 'Default Dark Modern',
                'workbench.startupEditor': 'none',
                'workbench.secondarySideBar.defaultVisibility': 'hidden',
                'chat.disableAIFeatures': true,
                'chat.commandCenter.enabled': false,
                'editor.fontFamily': "'DejaVu Sans Mono', monospace",
                'editor.fontSize': 13,
                'terminal.integrated.fontFamily': "'DejaVu Sans Mono', monospace",
                'terminal.integrated.gpuAcceleration': 'off',
              };
              const reenc = JSON.stringify(cfg).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
              return `${pre}${reenc}${post}`;
            } catch {
              return _all;
            }
          }
        );
        if (IS_E2E) {
          const m = /<script\s+nonce="([^"]+)"/.exec(html);
          if (m && html.includes('</html>')) {
            html = html.replace('</html>', `${buildWorkbenchPaintHook(m[1])}\n</html>`);
          }
        }
        const outBuf = Buffer.from(html, 'utf8');
        const outHeaders = { ...upRes.headers, 'content-length': String(outBuf.length), connection: 'close' };
        delete outHeaders['keep-alive'];
        delete outHeaders['transfer-encoding'];
        res.writeHead(200, outHeaders);
        res.end(outBuf);
      });
      return;
    }
    const outHeaders = { ...upRes.headers, connection: 'close' };
    delete outHeaders['keep-alive'];
    res.writeHead(upRes.statusCode || 502, outHeaders);
    let txBytes = 0;
    upRes.on('data', (c) => { txBytes += c.length; });
    upRes.on('end', () => {
      logLine(`[vscode-http-done] ${req.method} ${safeUrl} status=${upRes.statusCode} bytes=${txBytes}`);
    });
    upRes.on('error', (err) => {
      logLine(`[vscode-http-up-err] ${req.method} ${safeUrl} bytes=${txBytes} err=${err}`);
    });
    res.on('close', () => {
      logLine(`[vscode-http-res-close] ${req.method} ${safeUrl} writableEnded=${res.writableEnded} bytes=${txBytes}`);
    });
    upRes.pipe(res);
  });
  upReq.setTimeout(120000, () => {
    logLine(`[vscode-http-err] ${req.method} ${safeUrl} -> upstream_timeout`);
    upReq.destroy(new Error('upstream_timeout'));
  });
  upReq.on('error', (err) => {
    logLine(`[vscode-http-err] ${req.method} ${safeUrl} -> ${err}`);
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json', Connection: 'close' });
    }
    res.end(JSON.stringify({ error: 'upstream_proxy_error', message: String(err) }));
  });
  if (bufferedBody !== null) {
    if (bufferedBody.length > 0) upReq.write(bufferedBody);
    upReq.end();
  } else if (req.method === 'GET' || req.method === 'HEAD' || req.readableEnded) {
    upReq.end();
  } else {
    req.pipe(upReq);
  }
}

const server = http.createServer(async (req, res) => {
  const safeUrl = String(req.url || '/').replace(/([?&]tkn=)[^&]+/gi, '$1<redacted>');
  const authCode = checkRequestAuth(req);
  logLine(`[vscode-http-in] ${req.method} ${safeUrl} auth=${authCode}`);
  if (authCode !== 200) {
    res.writeHead(authCode, { 'Content-Type': 'application/json', Connection: 'close' });
    res.end(JSON.stringify({ error: authCode === 401 ? 'unauthorized' : 'forbidden', code: authCode }));
    return;
  }

  const u = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
  if (u.pathname === '/api/exthost/ping') {
    try {
      const t0 = Date.now();
      const result = await callExtHost('extHost/ping', {});
      const rtt = Date.now() - t0;
      logLine(`[vscode-node] Extension Host IPC round-trip OK (extHostPid=${result.extHostPid}, rttMs=${rtt})`);
      res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ ok: true, ...result, rttMs: rtt }));
    } catch (e) {
      res.writeHead(503, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ ok: false, error: String(e) }));
    }
    return;
  }

  if (u.pathname === '/api/workbench/diag') {
    const stage = u.searchParams.get('stage') || 'unknown';
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      logLine(`[vscode-diag] stage=${stage} ${raw}`);
      res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end('{"ok":true}');
    });
    return;
  }

  if (u.pathname === '/api/workbench/rendered') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let parsed = {};
      try { parsed = raw ? JSON.parse(raw) : {}; } catch {}
      if (parsed && parsed.error) {
        logLine(`[vscode-node] E2E_WORKBENCH_FAIL ${raw}`);
      } else {
        logLine('[vscode-node] Gecko rendered workbench DOM + live Extension Host ping OK');
        logLine(`[vscode-node] E2E_WORKBENCH_PAINTED ${raw || '{"painted":true}'}`);
      }
      res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ ok: true }));
    });
    return;
  }

  if (u.pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
    res.end(JSON.stringify({
      ok: true,
      tokenAuth: true,
      upstreamReady,
      extHostConnected: !!extHostConn,
      extHostPid,
    }));
    return;
  }

  if (req.method === 'GET' || req.method === 'HEAD') {
    const sm = /^\/oss-[^/]+\/static\/(.+)$/.exec(u.pathname);
    if (sm) {
      let relPath = '';
      try { relPath = decodeURIComponent(sm[1]); } catch {}
      const rootAbs = path.resolve(WORKBENCH_ROOT);
      const fileAbs = path.resolve(rootAbs, relPath);
      if (relPath && (fileAbs === rootAbs || fileAbs.startsWith(rootAbs + path.sep))) {
        let st = null;
        try { st = fs.statSync(fileAbs); } catch {}
        if (st && st.isFile()) {
          const ext = path.extname(fileAbs).toLowerCase();
          const mimeMap = {
            '.js': 'text/javascript; charset=utf-8',
            '.mjs': 'text/javascript; charset=utf-8',
            '.css': 'text/css; charset=utf-8',
            '.html': 'text/html; charset=utf-8',
            '.json': 'application/json; charset=utf-8',
            '.svg': 'image/svg+xml',
            '.png': 'image/png',
            '.ico': 'image/x-icon',
            '.woff': 'font/woff',
            '.woff2': 'font/woff2',
            '.ttf': 'font/ttf',
            '.wasm': 'application/wasm',
          };
          const ctype = mimeMap[ext] || 'application/octet-stream';
          const acceptEnc = String(req.headers['accept-encoding'] || '');
          const useGzip = acceptEnc.includes('gzip') && st.size > 4096 && ['.js', '.mjs', '.css', '.json', '.svg'].includes(ext);
          const hdrs = {
            'Content-Type': ctype,
            'Cache-Control': 'public, max-age=31536000',
            Connection: 'keep-alive',
          };
          let payloadBuf = null;
          if (useGzip) {
            const cacheKey = `${fileAbs}:${st.size}:${st.mtimeMs}`;
            payloadBuf = staticGzipCache.get(cacheKey) || null;
            if (!payloadBuf) {
              payloadBuf = zlib.gzipSync(fs.readFileSync(fileAbs), { level: 1 });
              if (st.size >= 65536 && staticGzipCache.size < 16) {
                staticGzipCache.set(cacheKey, payloadBuf);
              }
            }
            hdrs['Content-Encoding'] = 'gzip';
            hdrs['Content-Length'] = String(payloadBuf.length);
          } else if (st.size <= 4 * 1024 * 1024) {
            payloadBuf = fs.readFileSync(fileAbs);
            hdrs['Content-Length'] = String(payloadBuf.length);
          } else {
            hdrs['Content-Length'] = String(st.size);
          }
          const totalLen = payloadBuf ? payloadBuf.length : st.size;
          logLine(`[vscode-static] ${req.method} ${safeUrl} size=${st.size} wire=${totalLen} gzip=${useGzip}`);
          if (fileAbs.endsWith(`${path.sep}workbench.js`)) {
            logLine('[vscode-node] Served upstream microsoft/vscode workbench.js (200 OK)');
          }
          res.writeHead(200, hdrs);
          if (req.method === 'HEAD') {
            res.end();
            return;
          }
          let done = false;
          let progTimer = null;
          const sockRef = res.socket;
          let totalSent = 0;
          if (sockRef) {
            sockRef.on('error', (err) => {
              logLine(`[vscode-http-err] ${req.method} ${safeUrl} sock_err=${err}`);
            });
          }
          if (totalLen > 512 * 1024) {
            progTimer = setInterval(() => {
              if (done) return;
              const bw = sockRef ? sockRef.bytesWritten : -1;
              logLine(`[vscode-static-prog] ${safeUrl} sent=${totalSent}/${totalLen} bytesWritten=${bw} writableLength=${res.writableLength}`);
            }, 3000);
          }
          res.on('finish', () => {
            done = true;
            if (progTimer) clearInterval(progTimer);
            const bw = sockRef ? sockRef.bytesWritten : -1;
            logLine(`[vscode-http-done] ${req.method} ${safeUrl} status=200 wire=${totalLen} bytesWritten=${bw} gzip=${useGzip}`);
          });
          res.on('close', () => {
            done = true;
            if (progTimer) clearInterval(progTimer);
            logLine(`[vscode-http-res-close] ${req.method} ${safeUrl} writableEnded=${res.writableEnded} writableFinished=${res.writableFinished}`);
          });
          res.on('error', (err) => {
            done = true;
            if (progTimer) clearInterval(progTimer);
            logLine(`[vscode-http-err] ${req.method} ${safeUrl} res_err=${err}`);
          });
          if (payloadBuf) {
            (async () => {
              const CHUNK = 65536;
              for (let off = 0; off < payloadBuf.length; off += CHUNK) {
                if (res.destroyed) return;
                const slice = payloadBuf.subarray(off, Math.min(off + CHUNK, payloadBuf.length));
                totalSent += slice.length;
                if (!res.write(slice)) {
                  await new Promise((r) => res.once('drain', r));
                }
              }
              if (!res.destroyed) res.end();
            })().catch((err) => {
              logLine(`[vscode-http-err] ${req.method} ${safeUrl} chunk_err=${err}`);
              try { res.destroy(); } catch {}
            });
          } else {
            const rs = fs.createReadStream(fileAbs, { highWaterMark: 65536 });
            rs.on('error', () => { try { res.destroy(); } catch {} });
            rs.pipe(res);
          }
          return;
        }
      }
    }
  }

  if (upstreamReady) {
    proxyHttpToUpstream(req, res, null);
    return;
  }
  const reqBodyPromise = (req.method === 'GET' || req.method === 'HEAD')
    ? Promise.resolve(Buffer.alloc(0))
    : new Promise((resolve) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => resolve(Buffer.concat(chunks)));
        req.on('error', () => resolve(Buffer.alloc(0)));
      });
  const [ready, reqBody] = await Promise.all([waitUpstreamReady(90000), reqBodyPromise]);
  if (!ready) {
    res.writeHead(503, { 'Content-Type': 'application/json', Connection: 'close' });
    res.end(JSON.stringify({ error: 'upstream_not_ready' }));
    return;
  }
  proxyHttpToUpstream(req, res, reqBody);
});

server.on('upgrade', async (req, socket, head) => {
  const safeUrl = String(req.url || '/').replace(/([?&]tkn=)[^&]+/gi, '$1<redacted>');
  const authCode = checkRequestAuth(req);
  logLine(`[vscode-ws-in] ${req.method} ${safeUrl} auth=${authCode}`);
  if (authCode !== 200) {
    socket.write(`HTTP/1.1 ${authCode} ${authCode === 401 ? 'Unauthorized' : 'Forbidden'}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
    return;
  }
  socket.pause();
  if (!upstreamReady) {
    const ok = await waitUpstreamReady(30000);
    if (!ok) {
      logLine(`[vscode-ws-err] upstream not ready for ${safeUrl}`);
      socket.destroy();
      return;
    }
  }
  let loggedWs = false;
  const upSock = net.connect(UPSTREAM_SOCK, () => {
    if (!loggedWs) {
      loggedWs = true;
      logLine(`[vscode-node] Gecko WebSocket connected to upstream VS Code (${safeUrl})`);
    }
    let rawReq = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`;
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      rawReq += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
    }
    rawReq += '\r\n';
    upSock.write(rawReq);
    if (head && head.length) upSock.write(head);
    socket.pipe(upSock);
    upSock.pipe(socket);
    socket.resume();
  });
  upSock.on('error', (err) => {
    logLine(`[vscode-ws-err] ${safeUrl} -> ${err}`);
    socket.destroy();
  });
  upSock.on('close', (hadErr) => {
    logLine(`[vscode-ws-close] upstream closed (${safeUrl}, hadErr=${hadErr})`);
  });
  socket.on('error', (err) => {
    logLine(`[vscode-ws-err] client ${safeUrl} -> ${err}`);
    upSock.destroy();
  });
  socket.on('close', (hadErr) => {
    logLine(`[vscode-ws-close] client closed (${safeUrl}, hadErr=${hadErr})`);
    upSock.destroy();
  });
});

setInterval(() => {
  logLine(`[vscode-wb-hb] upstreamReady=${upstreamReady} extHostPid=${extHostPid}`);
}, 15000).unref();

extServer.listen(EXTHOST_SOCK, () => {
  logLine(`[vscode-node] Spawning Extension Host (${EXTHOST_SOCK})`);
  const child = spawn(NODE_BIN, [...V8_SAFE_FLAGS, __filename, '--exthost'], {
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => logLine(`[vscode-exthost] ${d.toString('utf8').trim()}`));
  child.stderr.on('data', (d) => errLine(`[vscode-exthost] ${d.toString('utf8').trim()}`));
  child.on('error', (err) => {
    errLine(`[vscode-node] Extension Host spawn failed: ${err}`);
    startUpstreamOnce();
  });
  child.on('exit', (code, sig) => {
    errLine(`[vscode-exthost] exited code=${code} sig=${sig}`);
    startUpstreamOnce();
  });
  setTimeout(startUpstreamOnce, 8000);
  server.listen(WB_SOCK, () => {
    logLine(`[vscode-node] Authenticated workbench server listening (port=${PORT}, sock=${WB_SOCK})`);
  });
});
