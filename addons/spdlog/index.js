'use strict';

const fs = require('node:fs');
const path = require('node:path');

function loadNative() {
  const candidates = [
    path.join(__dirname, 'build', 'Release', 'spdlog.node'),
    '/lib/node_modules/spdlog.node',
    '/usr/lib/node_modules/spdlog.node',
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      const mod = { exports: {} };
      process.dlopen(mod, candidate);
      return mod.exports;
    }
  }
  throw new Error('spdlog.node not found in ' + candidates.join(', '));
}

const native = loadNative();

module.exports = native;
