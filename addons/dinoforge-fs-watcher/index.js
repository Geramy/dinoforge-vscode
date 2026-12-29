'use strict';

const fs = require('node:fs');
const path = require('node:path');

function loadNative() {
  const candidates = [
    path.join(__dirname, 'build', 'Release', 'dinoforge-fs-watcher.node'),
    '/lib/node_modules/dinoforge-fs-watcher.node',
    '/usr/lib/node_modules/dinoforge-fs-watcher.node',
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      const mod = { exports: {} };
      process.dlopen(mod, candidate);
      return mod.exports;
    }
  }
  throw new Error('dinoforge-fs-watcher.node not found in ' + candidates.join(', '));
}

const native = loadNative();

module.exports = {
  subscribe: native.subscribe,
  writeSnapshot: native.writeSnapshot,
  getEventsSince: native.getEventsSince,
  native,
};
