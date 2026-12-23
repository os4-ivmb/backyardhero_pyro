'use strict';

/**
 * Detects an incomplete install.
 *
 * The Windows installer removes the old version and then copies thousands of
 * files. If the computer is shut down meanwhile, or files are locked or
 * quarantined, the app can still open with part of its payload missing, and
 * the first thing to need a missing file fails with an unrelated error.
 *
 * scripts/after-pack.cjs records every packaged file in bundle-files.json;
 * main.js checks that list on the first start of each version.
 */

const path = require('path');
// Electron's own fs shows app.asar as an empty folder, so its size never
// matches the one recorded by the build, which runs in plain Node.
const fs = process.versions.electron ? require('original-fs') : require('fs');

const MANIFEST = 'bundle-files.json';
const STAT_BATCH = 64;
// Code signing rewrites these after the list is made, so only their presence
// is checked.
const SIGNED = /\.(exe|dll|pyd|node|so|dylib)$/i;

/** Every file below root as { 'python/Lib/os.py': size }; size null = presence only. */
function listFiles(root) {
  const files = {};
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(p);
      else if (p !== MANIFEST) {
        const sized = e.isFile() && process.platform === 'win32' && !SIGNED.test(p);
        files[p] = sized ? fs.statSync(path.join(root, p)).size : null;
      }
    }
  };
  walk('');
  return files;
}

function writeManifest(root) {
  const files = listFiles(root);
  fs.writeFileSync(path.join(root, MANIFEST), JSON.stringify(files));
  return Object.keys(files).length;
}

/** Compare the installed files with the list. Returns { ok, total, bad }. Never throws. */
async function checkBundle(root) {
  let files;
  try {
    files = JSON.parse(await fs.promises.readFile(path.join(root, MANIFEST), 'utf8'));
  } catch {
    return { ok: false, total: 0, bad: [MANIFEST] };
  }
  const entries = Object.entries(files);
  const bad = [];
  for (let i = 0; i < entries.length; i += STAT_BATCH) {
    await Promise.all(entries.slice(i, i + STAT_BATCH).map(async ([p, size]) => {
      try {
        const st = await fs.promises.stat(path.join(root, p));
        if (size !== null && st.size !== size) bad.push(p);
      } catch (err) {
        // Only a file that is really gone; one that is briefly locked is not.
        if (err.code === 'ENOENT' || err.code === 'ENOTDIR') bad.push(p);
      }
    }));
  }
  return { ok: bad.length === 0, total: entries.length, bad: bad.sort() };
}

module.exports = { MANIFEST, writeManifest, checkBundle };
