'use strict';

const fs = require('node:fs');
const path = require('node:path');

function loadNative() {
  const candidates = [
    path.join(__dirname, 'build', 'Release', 'dinoforge-pty.node'),
    '/lib/node_modules/dinoforge-pty.node',
    '/usr/lib/node_modules/dinoforge-pty.node',
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      const mod = { exports: {} };
      process.dlopen(mod, candidate);
      return mod.exports;
    }
  }
  throw new Error('dinoforge-pty.node not found in ' + candidates.join(', '));
}

const native = loadNative();

function spawn(file, args, options) {
  return native.spawn(file, args || [], options || {});
}

module.exports = {
  spawn,
  native,
};
