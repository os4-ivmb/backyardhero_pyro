#!/usr/bin/env node
/**
 * Assembles everything the Electron app ships in `resources/`:
 *
 *   resources/app/      Next.js standalone server (server.js + .next + public
 *                       + minimal node_modules, with better-sqlite3 rebuilt
 *                       for Electron's ABI)
 *   resources/python/   embedded CPython (python-build-standalone) with all
 *                       Python requirements pip-installed into it
 *   resources/pythings/ Python service sources (ws_server, pc_daemon, fp_gen,
 *                       inv_crawl)
 *   resources/bridge/   tcp_serial_bridge + flash_server
 *   resources/devices/utils/  shared esptool helpers (dongle_flasher.py) the
 *                       flash_server imports for UI-driven dongle flashing
 *   resources/mcp/      MCP helper that a local agent starts (byh-mcp.mjs)
 *   resources/config/   default systemcfg.json seed
 *   resources/launcher/ desktop-only launchers that stop each service when the
 *                       Electron main process goes away (byh_launch.py,
 *                       next_launch.js)
 *
 * Runs on macOS, Windows, and Linux. Designed to be the single command a CI
 * job (or a developer) invokes before electron-builder. The platform is always
 * the host's. So is the arch, except that a Mac can build for the other Mac
 * arch with BYH_TARGET_ARCH: CI builds the arm64 app on Intel runners, see
 * .github/workflows/build-desktop.yml.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, cp, access, readFile, writeFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { findTimestampBytecode, prunePython } from './slim-python.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_DIR = path.resolve(__dirname, '..');
const HOST_DIR = path.resolve(DESKTOP_DIR, '..');
const REPO_ROOT = path.resolve(HOST_DIR, '..');
const APP_SRC = path.join(HOST_DIR, 'byh_app', 'backyardhero');
const RES = path.join(DESKTOP_DIR, 'resources');

const isWin = process.platform === 'win32';
const INCLUDE_AUDIO = process.env.BYH_INCLUDE_AUDIO !== '0';
const TARGET_ARCH = process.env.BYH_TARGET_ARCH || process.arch;
const isCross = TARGET_ARCH !== process.arch;
if (isCross && process.platform !== 'darwin') {
  throw new Error(`BYH_TARGET_ARCH=${TARGET_ARCH} on ${process.platform}/${process.arch}: only macOS can cross-build`);
}
// Newest macOS whose wheels a cross-build accepts (pip also takes older ones).
const CROSS_MACOS = '15_0';

// python-build-standalone release coordinates. Override via env if a newer
// build is needed; the URL can be fully overridden with BYH_PYTHON_URL.
const PY_TAG = process.env.BYH_PYTHON_BUILD_TAG || '20241016';
const PY_VER = process.env.BYH_PYTHON_VERSION || '3.12.7';

const PY_TRIPLES = {
  'darwin-arm64': 'aarch64-apple-darwin',
  'darwin-x64': 'x86_64-apple-darwin',
  'win32-x64': 'x86_64-pc-windows-msvc',
  'linux-x64': 'x86_64-unknown-linux-gnu',
  'linux-arm64': 'aarch64-unknown-linux-gnu',
};

function log(...a) {
  console.log('[build-resources]', ...a);
}

function run(cmd, args, opts = {}) {
  log('$', cmd, args.join(' '));
  // Node (>=18.20 / >=20.12, CVE-2024-27980) refuses to spawn .cmd/.bat
  // shims without shell:true, failing with status=null / EINVAL. On Windows
  // npm.cmd / npx.cmd therefore need a shell; native exes (python.exe, tar)
  // do not. CI paths have no spaces, so the lack of arg-quoting under
  // shell:true is fine here.
  const needsShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd);
  const r = spawnSync(cmd, args, { stdio: 'inherit', ...opts, shell: opts.shell ?? needsShell });
  if (r.error) {
    throw new Error(`Failed to spawn ${cmd}: ${r.error.message}`);
  }
  if (r.status !== 0) {
    throw new Error(`Command failed (${r.status}): ${cmd} ${args.join(' ')}`);
  }
}

async function exists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function getElectronVersion() {
  const pkg = JSON.parse(
    await readFile(path.join(DESKTOP_DIR, 'node_modules', 'electron', 'package.json'), 'utf8')
  );
  return pkg.version;
}

async function download(url, dest) {
  log('download', url);
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`Download failed ${res.status}: ${url}`);
  await pipeline(Readable.fromWeb(res.body), createWriteStream(dest));
}

// --- 1. Next.js standalone -------------------------------------------------
async function buildNext() {
  log('Building Next.js standalone app…');
  const npm = isWin ? 'npm.cmd' : 'npm';
  const npx = isWin ? 'npx.cmd' : 'npx';

  if (!(await exists(path.join(APP_SRC, 'node_modules')))) {
    run(npm, ['ci'], { cwd: APP_SRC });
  }

  // Rebuild the native better-sqlite3 addon for Electron's ABI *before*
  // `next build`, so the standalone output traces in the Electron-compatible
  // binary. Without this the app crashes opening the DB under
  // ELECTRON_RUN_AS_NODE (Node-ABI vs Electron-ABI mismatch).
  const electronVersion = await getElectronVersion();
  log('Rebuilding better-sqlite3 for Electron', electronVersion);
  run(npx, [
    '--yes',
    '@electron/rebuild',
    '--version', electronVersion,
    '--module-dir', APP_SRC,
    '--arch', TARGET_ARCH,
    '--only', 'better-sqlite3',
    '--force',
  ], { cwd: APP_SRC });

  // Force the webpack builder for the standalone output. Next 16 defaults
  // `next build` to Turbopack, whose standalone packaging (16.1+) omits
  // externalized node_modules (e.g. axios) or emits hashed external refs
  // that resolve via a separate .next/node_modules which never ends up in
  // the bundle -- the packaged server then crashes at startup with
  // "Failed to load external module axios-<hash>" (vercel/next.js#88844,
  // #91654, #90567). Webpack standalone tracing copies them correctly.
  // `-- --webpack` forwards the flag through the `build` npm script.
  run(npm, ['run', 'build', '--', '--webpack'], {
    cwd: APP_SRC,
    env: { ...process.env, BYH_BUILD_STANDALONE: '1', NODE_ENV: 'production' },
  });

  const standalone = path.join(APP_SRC, '.next', 'standalone');
  if (!(await exists(path.join(standalone, 'server.js')))) {
    throw new Error('Next standalone build did not produce server.js');
  }

  const appOut = path.join(RES, 'app');
  await rm(appOut, { recursive: true, force: true });
  await cp(standalone, appOut, { recursive: true });
  // Next standalone does NOT copy static assets or public/ -- do it manually.
  await cp(path.join(APP_SRC, '.next', 'static'), path.join(appOut, '.next', 'static'), {
    recursive: true,
  });
  if (await exists(path.join(APP_SRC, 'public'))) {
    await cp(path.join(APP_SRC, 'public'), path.join(appOut, 'public'), { recursive: true });
  }
  if (isCross) await swapSharp(appOut);
  log('Next app -> resources/app');
}

// npm installs sharp's prebuilt binaries for the host arch only. Replace them
// with the target's, at the version and checksum in the app's lockfile.
async function swapSharp(appOut) {
  const imgDir = path.join(appOut, 'node_modules', '@img');
  if (!(await exists(imgDir))) return;
  const { packages } = JSON.parse(await readFile(path.join(APP_SRC, 'package-lock.json'), 'utf8'));
  const hostSuffix = `-${process.platform}-${process.arch}`;
  for (const name of await readdir(imgDir)) {
    if (!name.endsWith(hostSuffix)) continue;
    const wanted = name.slice(0, -hostSuffix.length) + `-${process.platform}-${TARGET_ARCH}`;
    const locked = packages[`node_modules/@img/${wanted}`];
    if (!locked?.integrity?.startsWith('sha512-')) throw new Error(`@img/${wanted} is not in package-lock.json`);
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'byh-sharp-'));
    const tgz = path.join(tmp, 'package.tgz');
    await download(locked.resolved, tgz);
    const sum = createHash('sha512').update(await readFile(tgz)).digest('base64');
    if (`sha512-${sum}` !== locked.integrity) throw new Error(`Checksum mismatch for @img/${wanted}`);
    const out = path.join(imgDir, wanted);
    await mkdir(out, { recursive: true });
    run('tar', ['-xzf', tgz, '-C', out, '--strip-components', '1']);
    await rm(path.join(imgDir, name), { recursive: true, force: true });
    await rm(tmp, { recursive: true, force: true });
    log(`@img/${name} -> @img/${wanted}`);
  }
}

// --- 2. Embedded Python ----------------------------------------------------
// Downloads the standalone CPython for `arch` into destDir/python.
async function fetchPython(arch, destDir) {
  const key = `${process.platform}-${arch}`;
  const triple = PY_TRIPLES[key];
  if (!triple) throw new Error(`No python-build-standalone triple mapped for ${key}`);

  const url =
    (arch === TARGET_ARCH && process.env.BYH_PYTHON_URL) ||
    `https://github.com/astral-sh/python-build-standalone/releases/download/${PY_TAG}/cpython-${PY_VER}+${PY_TAG}-${triple}-install_only.tar.gz`;

  const tmp = path.join(os.tmpdir(), `byh-python-${arch}-${Date.now()}.tar.gz`);
  await download(url, tmp);

  // `tar` is available on macOS, Linux, and Windows 10+ (bsdtar). The archive
  // extracts to a top-level `python/` dir.
  log(`Extracting Python (${arch})…`);
  run('tar', ['-xzf', tmp, '-C', destDir]);
  await rm(tmp, { force: true });

  const pyBin = isWin
    ? path.join(destDir, 'python', 'python.exe')
    : path.join(destDir, 'python', 'bin', 'python3');
  if (!(await exists(pyBin))) throw new Error(`Embedded python missing at ${pyBin}`);
  return pyBin;
}

// The embedded interpreter cannot run on this machine, so the same CPython
// build for the host arch installs the target's wheels into it.
async function crossInstall(hostPy, reqFiles) {
  const [major, minor] = PY_VER.split('.');
  const site = path.join(RES, 'python', 'lib', `python${major}.${minor}`, 'site-packages');
  const wheels = await mkdtemp(path.join(os.tmpdir(), 'byh-wheels-'));

  // esptool is published as source only, and pip refuses source packages for
  // another platform. Build the bridge's own requirements into wheels first;
  // they are pure Python, so the host's wheels are good for any arch.
  run(hostPy, ['-m', 'pip', 'wheel', '--no-deps', '-w', wheels,
    '-r', path.join(HOST_DIR, 'tcp_serial_bridge', 'requirements.txt')]);
  const native = (await readdir(wheels)).filter((f) => !f.endsWith('-none-any.whl'));
  if (native.length) throw new Error(`Cannot cross-build, not pure Python: ${native.join(', ')}`);

  run(hostPy, ['-m', 'pip', 'install',
    '--target', site,
    '--platform', `macosx_${CROSS_MACOS}_${TARGET_ARCH === 'x64' ? 'x86_64' : TARGET_ARCH}`,
    '--python-version', `${major}.${minor}`,
    '--implementation', 'cp',
    '--only-binary=:all:',
    '--find-links', wheels,
    ...reqFiles.flatMap((f) => ['-r', f])]);
  // Command-line wrappers that point at the host interpreter. The app starts
  // everything with `python -m`.
  await rm(path.join(site, 'bin'), { recursive: true, force: true });
  await rm(wheels, { recursive: true, force: true });
}

const AUDIO_CHECK = `
import numpy as np, librosa, soundfile, yt_dlp, scipy.ndimage, scipy.signal
y = np.zeros(22050, dtype='float32')
librosa.feature.rms(y=y)
librosa.stft(y)
librosa.onset.onset_strength(y=y, sr=22050)
`;

// Returns an interpreter that runs on this machine, for compileBytecode().
async function buildPython() {
  const pyOut = path.join(RES, 'python');
  await rm(pyOut, { recursive: true, force: true });
  await mkdir(RES, { recursive: true });
  const pyBin = await fetchPython(TARGET_ARCH, RES);
  const hostPy = isCross
    ? await fetchPython(process.arch, await mkdtemp(path.join(os.tmpdir(), 'byh-hostpy-')))
    : pyBin;

  log('Installing Python requirements into the embedded interpreter…');
  run(hostPy, ['-m', 'pip', 'install', '--upgrade', 'pip']);

  const reqFiles = INCLUDE_AUDIO
    // Full set: services + bridge + firing-profile audio stack.
    ? [path.join(HOST_DIR, 'pythings', 'requirements.txt'), path.join(HOST_DIR, 'tcp_serial_bridge', 'requirements.txt')]
    // Lean set: just what the always-on services + bridge need.
    : [path.join(DESKTOP_DIR, 'requirements-core.txt')];
  if (isCross) await crossInstall(hostPy, reqFiles);
  else run(hostPy, ['-m', 'pip', 'install', ...reqFiles.flatMap((f) => ['-r', f])]);
  log(`Removed ${await prunePython(pyOut)} Python files the app does not use`);
  if (INCLUDE_AUDIO && !isCross) {
    // after-pack.cjs covers the services; this covers the firing-profile
    // scripts (pythings/fp_gen). librosa loads its modules on first use, so
    // importing it alone would not notice a missing one.
    run(hostPy, ['-c', AUDIO_CHECK], { env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
  }
  log('Python -> resources/python');
  return hostPy;
}

// --- 3. Python sources + config seed --------------------------------------
async function copySources() {
  // Skip Python caches and the dev virtualenv when copying sources.
  const skipPy = (src) =>
    !src.includes('__pycache__') && !src.includes(`${path.sep}venv${path.sep}`) && !src.endsWith(`${path.sep}venv`);

  const pyThingsOut = path.join(RES, 'pythings');
  await rm(pyThingsOut, { recursive: true, force: true });
  await cp(path.join(HOST_DIR, 'pythings'), pyThingsOut, { recursive: true, filter: skipPy });

  const bridgeOut = path.join(RES, 'bridge');
  await rm(bridgeOut, { recursive: true, force: true });
  await cp(path.join(HOST_DIR, 'tcp_serial_bridge'), bridgeOut, { recursive: true, filter: skipPy });

  // The bridge's flash_server imports the shared esptool helpers from
  // devices/utils (dongle_flasher.py). In a source checkout these are two
  // levels up from the bridge; in the bundle there's no repo tree, so ship
  // them alongside under resources/devices/utils. The Python side finds them
  // via BYH_DEVICES_UTILS_DIR (set by the supervisor) or a bundle-relative
  // fallback. Without this, the flash server fails to start and UI dongle
  // flashing dies with "could not reach bridge at …:9001".
  const devUtilsOut = path.join(RES, 'devices', 'utils');
  await rm(devUtilsOut, { recursive: true, force: true });
  await mkdir(path.dirname(devUtilsOut), { recursive: true });
  await cp(path.join(REPO_ROOT, 'devices', 'utils'), devUtilsOut, { recursive: true, filter: skipPy });

  // Desktop-only launchers (see launcher/byh_launch.py). They live outside
  // the asar because the embedded Python has to read them from disk.
  const launcherOut = path.join(RES, 'launcher');
  await rm(launcherOut, { recursive: true, force: true });
  await cp(path.join(DESKTOP_DIR, 'launcher'), launcherOut, { recursive: true, filter: skipPy });

  // Outside the asar: agents start this file themselves.
  const mcpOut = path.join(RES, 'mcp');
  await rm(mcpOut, { recursive: true, force: true });
  await cp(path.join(HOST_DIR, 'mcp'), mcpOut, { recursive: true });

  const cfgOut = path.join(RES, 'config');
  await mkdir(cfgOut, { recursive: true });
  await cp(path.join(HOST_DIR, 'config', 'systemcfg.json'), path.join(cfgOut, 'systemcfg.json'));
  log('Sources + config seed -> resources/');
}

// --- 4. Build-time runtime config (secrets) --------------------------------
// Bakes the in-app support-ticket signing secret + cloud gateway URL into
// resources/runtime-config.json so the packaged Electron supervisor can inject
// them into the Next server's env (see desktop/src/main.js). This file is NEVER
// committed (resources/ is gitignored); CI provides BYH_BUGREPORT_SECRET as a
// GitHub Actions secret. Absent secret => the in-app reporter shows a
// "not configured" message instead of failing the build.
async function writeRuntimeConfig() {
  const cfg = {
    bugReportSecret: process.env.BYH_BUGREPORT_SECRET || '',
    bugReportUrl: process.env.BYH_BUGREPORT_URL || '',
    // Only a signed macOS build can update itself (see updater.js).
    releaseKey: JSON.parse(await readFile(path.join(APP_SRC, 'src/util/firmwareTrust.json'), 'utf8')).publicKey,
    macSelfUpdate: process.env.BYH_MAC_SELF_UPDATE === '1',
  };
  await mkdir(RES, { recursive: true });
  await writeFile(
    path.join(RES, 'runtime-config.json'),
    JSON.stringify(cfg, null, 2),
  );
  log(
    cfg.bugReportSecret
      ? 'Wrote runtime-config.json (bug-report secret present)'
      : 'Wrote runtime-config.json (NO BYH_BUGREPORT_SECRET set -- in-app reporting will be disabled in this build)',
  );
}

// --- 3b. Precompiled bytecode -------------------------------------------------
// The installed app sets PYTHONDONTWRITEBYTECODE=1 so Python never writes
// __pycache__ into the install directory (read-only for some users, and files
// the NSIS uninstaller would not know about). Ship the bytecode instead, so
// the first start is not slowed by compiling every module. unchecked-hash
// .pyc files stay valid even though packaging changes the source mtimes.
// -f is required: pip has already compiled its packages with timestamps, and
// compileall otherwise skips those.
async function compileBytecode(pyBin) {
  const targets = [path.join(RES, 'python'), path.join(RES, 'pythings'), path.join(RES, 'bridge'), path.join(RES, 'launcher'), path.join(RES, 'devices', 'utils')];
  const args = ['-m', 'compileall', '-f', '-q', '-j', '0', '--invalidation-mode', 'unchecked-hash', ...targets];
  log('$', pyBin, args.join(' '));
  // The variable only stops Python from caching its own imports meanwhile.
  const r = spawnSync(pyBin, args, { stdio: 'inherit', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
  // Some third-party packages ship files that do not compile (templates,
  // py2-only tests). That is harmless: those files are never imported.
  if (r.error || r.status !== 0) log(`compileall finished with status ${r.status ?? r.error?.message}; continuing`);
  else log('Bytecode precompiled');
  const stale = await findTimestampBytecode(targets);
  if (stale.length) throw new Error(`${stale.length} .pyc files depend on timestamps, e.g. ${stale[0]}`);
}

async function main() {
  log(`Platform ${process.platform}/${process.arch}, target ${TARGET_ARCH}, audio=${INCLUDE_AUDIO}`);
  await mkdir(RES, { recursive: true });
  await buildNext();
  const hostPy = await buildPython();
  await copySources();
  await compileBytecode(hostPy);
  await writeRuntimeConfig();
  log('Done. Now run: npx electron-builder');
}

main().catch((err) => {
  console.error('[build-resources] FAILED:', err.message);
  process.exit(1);
});
