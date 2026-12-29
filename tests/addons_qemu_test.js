'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');

function dlopenAddon(name) {
  const fullPath = `/lib/node_modules/${name}.node`;
  assert.ok(fs.existsSync(fullPath), `Missing addon binary: ${fullPath}`);
  const mod = { exports: {} };
  process.dlopen(mod, fullPath);
  return mod.exports;
}

function waitFor(pred, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const timer = setInterval(() => {
      if (pred()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - start > timeoutMs) {
        clearInterval(timer);
        reject(new Error(`Timeout waiting for ${label}`));
      }
    }, 20);
  });
}

async function testPty(pty) {
  const childScript = [
    "process.stdin.setEncoding('utf8');",
    "process.stdout.write('PTY_READY:' + process.env.COLUMNS + 'x' + process.env.LINES + '\\n');",
    "let buf = '';",
    "process.stdin.on('data', (chunk) => {",
    "  buf += chunk;",
    "  while (true) {",
    "    const idx = buf.indexOf('\\n');",
    "    if (idx === -1) break;",
    "    const line = buf.slice(0, idx).trim();",
    "    buf = buf.slice(idx + 1);",
    "    if (line.startsWith('exit ')) {",
    "      const code = parseInt(line.slice(5), 10) || 0;",
    "      process.stdout.write('BYE:' + code + '\\n');",
    "      process.exit(code);",
    "    } else if (line.length > 0) {",
    "      process.stdout.write('CMD:' + line + '\\n');",
    "    }",
    "  }",
    "});",
  ].join(' ');

  let output = '';
  let exitEvent = null;

  const session = pty.spawn('/bin/node', ['-e', childScript], {
    cols: 80,
    rows: 24,
    cwd: '/tmp',
  });
  assert.ok(session.pid > 0, `Expected positive child pid, got ${session.pid}`);
  assert.strictEqual(session.cols, 80);
  assert.strictEqual(session.rows, 24);

  const dData = session.onData((chunk) => {
    output += chunk;
  });
  const dExit = session.onExit((ev) => {
    exitEvent = ev;
  });

  await waitFor(() => output.includes('PTY_READY:80x24'), 15000, 'PTY_READY');

  session.resize(120, 40);
  assert.strictEqual(session.cols, 120);
  assert.strictEqual(session.rows, 40);

  session.write('echo PTY_DINO_OK\n');
  await waitFor(() => output.includes('CMD:echo PTY_DINO_OK'), 10000, 'CMD echo');

  session.write('exit 7\n');
  await waitFor(() => exitEvent !== null && output.includes('BYE:7'), 10000, 'PTY onExit');

  assert.strictEqual(exitEvent.exitCode, 7);
  dData.dispose();
  dExit.dispose();
  console.log('DINOFORGE_PTY_OK', { pid: session.pid, cols: session.cols, rows: session.rows, exitCode: exitEvent.exitCode });
}

async function testFsWatcher(watcher) {
  const watchDir = '/tmp/b2u2_watch_dir';
  const targetFile = `${watchDir}/hello.txt`;
  try { fs.rmSync(watchDir, { recursive: true, force: true }); } catch {}
  fs.mkdirSync(watchDir, { recursive: true });

  const seen = [];
  const sub = await watcher.subscribe(watchDir, (err, events) => {
    assert.ifError(err);
    for (const ev of events) {
      seen.push(ev);
    }
  }, { debounceMs: 25 });

  // 1. Create
  fs.writeFileSync(targetFile, 'alpha-1', 'utf8');
  await waitFor(() => seen.some((e) => e.path === targetFile && e.type === 'create'), 5000, 'fs create');

  // 2. Same-size overwrite (tests DinoFS crc32c -> st_ino change detection)
  fs.writeFileSync(targetFile, 'bravo-2', 'utf8');
  await waitFor(() => seen.some((e) => e.path === targetFile && e.type === 'update'), 5000, 'fs update');

  // 3. Delete
  fs.unlinkSync(targetFile);
  await waitFor(() => seen.some((e) => e.path === targetFile && e.type === 'delete'), 5000, 'fs delete');

  await sub.unsubscribe();
  try { fs.rmSync(watchDir, { recursive: true, force: true }); } catch {}
  console.log('DINOFORGE_FS_WATCHER_OK', seen.map((e) => `${e.type}:${e.path}`));
}

async function testSpdlog(spdlog) {
  const logPath = '/tmp/b2u2_spdlog.log';
  try { fs.unlinkSync(logPath); } catch {}

  assert.strictEqual(typeof spdlog.version, 'number');
  spdlog.setFlushOn(0);
  const logger = await spdlog.createAsyncRotatingLogger('vscode-test', logPath, 1024 * 1024, 2);
  logger.setLevel(0);
  logger.trace('trace-entry');
  logger.debug('debug-entry');
  logger.info('info-entry');
  logger.warn('warn-entry');
  logger.error('error-entry');
  logger.flush();
  logger.drop();

  const content = fs.readFileSync(logPath, 'utf8');
  for (const needle of ['trace-entry', 'debug-entry', 'info-entry', 'warn-entry', 'error-entry']) {
    assert.ok(content.includes(needle), `Missing ${needle} in spdlog output`);
  }
  try { fs.unlinkSync(logPath); } catch {}
  console.log('DINOFORGE_SPDLOG_OK', { version: spdlog.version, bytes: content.length });
}

async function main() {
  const pty = dlopenAddon('dinoforge-pty');
  const watcher = dlopenAddon('dinoforge-fs-watcher');
  const spdlog = dlopenAddon('spdlog');
  console.log('ADDONS_DLOPEN_OK');

  // Verify JS wrapper packages load cleanly too
  const ptyPkg = require('/usr/lib/node_modules/dinoforge-pty');
  const watcherPkg = require('/usr/lib/node_modules/dinoforge-fs-watcher');
  const spdlogPkg = require('/usr/lib/node_modules/@vscode/spdlog');
  assert.strictEqual(typeof ptyPkg.spawn, 'function');
  assert.strictEqual(typeof watcherPkg.subscribe, 'function');
  assert.strictEqual(typeof spdlogPkg.createAsyncRotatingLogger, 'function');

  await testPty(pty);
  await testFsWatcher(watcher);
  await testSpdlog(spdlog);

  // Verify real upstream ripgrep (/bin/rg) via TaskSpawnEx / posix_spawn
  const rgRes = spawnSync('/bin/rg', ['--json', 'DF_SYS_TASK_SPAWN_EX', '/sdk'], {
    encoding: 'utf8',
  });
  assert.strictEqual(rgRes.status, 0, `rg exited with ${rgRes.status}: ${rgRes.stderr}`);
  const lines = rgRes.stdout.trim().split('\n').map((l) => JSON.parse(l));
  const matchEvt = lines.find((e) => e.type === 'match');
  assert.ok(matchEvt, `Expected JSON match event from /bin/rg, got: ${rgRes.stdout}`);
  assert.ok(
    matchEvt.data.path.text.includes('abi.h'),
    `Expected match in abi.h, got ${matchEvt.data.path.text}`
  );
  console.log('RIPGREP_JSON_OK', {
    file: matchEvt.data.path.text,
    line: matchEvt.data.line_number,
    text: matchEvt.data.lines.text.trim(),
  });

  console.log('ADDONS_QEMU_TEST_PASSED');
}

main().catch((err) => {
  console.error('ADDONS_QEMU_TEST_FAILED:', err);
  process.exit(1);
});
