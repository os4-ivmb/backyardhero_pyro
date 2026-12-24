'use strict';

// electron-builder afterPack hook: runs on the packaged app, before signing
// and before the installer is built.
//   1. Runs the packaged Python the way the app will. A module missing from
//      the package fails the build here instead of on a user's machine. A
//      build for another CPU cannot run it, so that one only checks that the
//      modules are there.
//   2. On macOS, checks that all native code is for the target CPU.
//   3. Starts the packaged MCP helper and checks that it lists its tools.
//   4. Lists the packaged files for the installed app to check (bundlecheck.js),
//      then runs that check in the packaged Electron, as the app will. Plain
//      Node reads app.asar differently, so passing there proves nothing.
//   5. Sends a request to the paired agent helper in the packaged Electron.

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { backupDatabase } = require('../src/upgrade');
const { cleanPythonEnv } = require('../src/pyenv');
const { writeManifest } = require('../src/bundlecheck');
const { findWrongArch } = require('./macho.cjs');

// What the services import at startup.
const STDLIB = ['sqlite3', 'ssl', 'ctypes', 'asyncio'];
const PACKAGES = ['serial', 'websockets', 'psutil', 'watchfiles', 'esptool'];
const MODULES = [...STDLIB, ...PACKAGES].join(', ');

const ARCHS = { 1: 'x64', 3: 'arm64' }; // electron-builder's Arch enum

function checkPackagesExist(root) {
  const lib = path.join(root, 'python', 'lib');
  const version = fs.readdirSync(lib).find((d) => /^python3\.\d+$/.test(d));
  const site = path.join(lib, version, 'site-packages');
  const missing = PACKAGES.filter((m) => !fs.existsSync(path.join(site, m, '__init__.py')));
  if (missing.length) throw new Error(`Packaged Python is missing: ${missing.join(', ')}`);
}

/**
 * Answer one agent request through the packaged Electron. The app is not
 * running, so the reply is an error, but it proves stdin and stdout work.
 */
function checkAgentHelper(exe, root) {
  const out = execFileSync(exe, [path.join(root, 'mcp', 'byh-desktop.mjs'), 'none', os.tmpdir()], {
    input: '{"jsonrpc":"2.0","id":1,"method":"ping"}\n',
    encoding: 'utf8', timeout: 60000, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  if (!out.trim() || JSON.parse(out).id !== 1) throw new Error('Packaged agent helper does not answer requests');
  console.log('[after-pack] agent helper answers in Electron');
}

/** Run the app's own install check in the packaged Electron. */
function checkInElectron(context, root) {
  const name = context.packager.appInfo.productFilename;
  const exe = context.electronPlatformName === 'darwin'
    ? path.join(context.appOutDir, `${name}.app`, 'Contents', 'MacOS', name)
    : path.join(context.appOutDir, `${name}.exe`);
  checkAgentHelper(exe, root);
  const script = 'const { checkBundle } = require(process.argv[1]);'
    + 'checkBundle(process.argv[2]).then((r) => console.log(JSON.stringify(r)));';
  const out = execFileSync(exe, ['-e', script, path.join(__dirname, '..', 'src', 'bundlecheck.js'), root], {
    encoding: 'utf8', timeout: 120000, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  const r = JSON.parse(out);
  if (!r.ok) throw new Error(`The app would reject this package as incomplete: ${r.bad.slice(0, 20).join(', ')}`);
  console.log(`[after-pack] install check passes in Electron (${r.total} files)`);
}

exports.default = async (context) => {
  const root = context.packager.getResourcesDir(context.appOutDir);
  const py = context.electronPlatformName === 'win32'
    ? path.join(root, 'python', 'python.exe')
    : path.join(root, 'python', 'bin', 'python3');

  const arch = ARCHS[context.arch];
  if (context.electronPlatformName === 'darwin') {
    const { checked, wrong } = findWrongArch(context.appOutDir, arch);
    if (!checked || wrong.length) {
      throw new Error(`Native code not built for ${arch}: ${wrong.map((w) => `${w.file} (${w.archs})`).join(', ') || 'none found'}`);
    }
    console.log(`[after-pack] ${checked} native files are all ${arch}`);
  }

  if (context.electronPlatformName === process.platform && arch !== process.arch) {
    checkPackagesExist(root);
    console.log(`[after-pack] packaged Python has its modules (not run: ${arch} build on ${process.arch})`);
  } else if (context.electronPlatformName === process.platform) {
    execFileSync(py, ['-c', `import ${MODULES}`], { stdio: 'inherit', env: cleanPythonEnv() });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'byh-pack-'));
    try {
      const r = await backupDatabase(py, path.join(dir, 'a.db'), path.join(dir, 'b.db'));
      if (!r.ok) throw new Error(`Packaged Python cannot back up a database: ${r.error}`);
      if (process.platform === 'win32') {
        // Verify the packaged registration script and tomllib with no Codex install.
        const { registration, install } = require('../src/agentSetup');
        const setup = registration('codex', require('node:crypto').randomUUID(), {
          exe: path.join(context.appOutDir, context.packager.appInfo.productFilename + '.exe'),
          helper: path.join(root, 'mcp', 'byh-desktop.mjs'), base: dir,
        });
        const profile = path.join(dir, 'Codex profile');
        await install(setup, { app: { getPath: () => dir }, resources: { root, python: py } },
          { ...process.env, CODEX_HOME: profile });
        if (!fs.readFileSync(path.join(profile, 'config.toml'), 'utf8').includes(setup.codex.server)) {
          throw new Error('Packaged Codex setup did not register the helper');
        }
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    console.log('[after-pack] packaged Python OK');
  }
  const reply = execFileSync(process.execPath, ['--input-type=module', '-e',
    'import { handle } from "./byh-mcp.mjs"; console.log(JSON.stringify(await handle({id:1,method:"tools/list"})));'], {
    cwd: path.join(root, 'mcp'),
    encoding: 'utf8', timeout: 30000,
  });
  if (!JSON.parse(reply).result.tools.length) throw new Error('Packaged MCP helper lists no tools');
  console.log('[after-pack] packaged MCP helper OK');
  console.log(`[after-pack] listed ${writeManifest(root)} files`);
  if (['win32', 'darwin'].includes(process.platform)
      && context.electronPlatformName === process.platform && arch === process.arch) {
    checkInElectron(context, root);
  }
};
