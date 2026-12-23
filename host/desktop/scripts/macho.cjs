'use strict';

// Finds native Mac code built for the wrong CPU. A cross-build cannot start the
// packaged programs, and one leftover host binary would only fail on a user's Mac.

const fs = require('node:fs');
const path = require('node:path');

const CPU = { 0x01000007: 'x64', 0x0100000c: 'arm64' };

/** CPU types a file holds native code for; empty when it is not Mach-O. */
function machoArchs(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(4096);
    const len = fs.readSync(fd, buf, 0, buf.length, 0);
    if (len < 8) return [];
    const name = (cpu) => CPU[cpu] || `cpu-0x${cpu.toString(16)}`;
    if (buf.readUInt32LE(0) === 0xfeedfacf) return [name(buf.readUInt32LE(4))];
    // Universal file. Java classes share this magic number, but have a version
    // number of 45 or more where the count is.
    const count = buf.readUInt32BE(4);
    if (buf.readUInt32BE(0) !== 0xcafebabe || count > 20 || len < 8 + count * 20) return [];
    return Array.from({ length: count }, (_, i) => name(buf.readUInt32BE(8 + i * 20)));
  } finally {
    fs.closeSync(fd);
  }
}

/** Checks every file under root. Returns { checked, wrong: [{ file, archs }] }. */
function findWrongArch(root, arch) {
  const wrong = [];
  let checked = 0;
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, e.name);
      if (e.isDirectory()) walk(file);
      else if (e.isFile()) {
        const archs = machoArchs(file);
        if (!archs.length) continue;
        checked += 1;
        if (!archs.includes(arch)) wrong.push({ file: path.relative(root, file), archs });
      }
    }
  };
  walk(root);
  return { checked, wrong };
}

module.exports = { machoArchs, findWrongArch };
