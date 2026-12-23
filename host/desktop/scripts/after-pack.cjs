'use strict';

// electron-builder afterPack hook: runs on the packaged app, before signing
// and before the installer is built.
//   1. Runs the packaged Python the way the app will. A module missing from
//      the package fails the build here instead of on a user's machine.
//   2. Lists the packaged files for the installed app to check (bundlecheck.js).

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { backupDatabase } = require('../src/upgrade');
const { cleanPythonEnv } = require('../src/pyenv');
const { writeManifest } = require('../src/bundlecheck');

// What the services import at startup.
const MODULES = 'sqlite3, ssl, ctypes, asyncio, serial, websockets, psutil, watchfiles, esptool';

exports.default = async (context) => {
  const root = context.packager.getResourcesDir(context.appOutDir);
  const py = context.electronPlatformName === 'win32'
    ? path.join(root, 'python', 'python.exe')
    : path.join(root, 'python', 'bin', 'python3');

  if (context.electronPlatformName === process.platform) {
    execFileSync(py, ['-c', `import ${MODULES}`], { stdio: 'inherit', env: cleanPythonEnv() });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'byh-pack-'));
    try {
      const r = await backupDatabase(py, path.join(dir, 'a.db'), path.join(dir, 'b.db'));
      if (!r.ok) throw new Error(`Packaged Python cannot back up a database: ${r.error}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    console.log('[after-pack] packaged Python OK');
  }
  console.log(`[after-pack] listed ${writeManifest(root)} files`);
};
