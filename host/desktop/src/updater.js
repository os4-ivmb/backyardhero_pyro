'use strict';

/**
 * Background auto-updater for the desktop bundle.
 *
 * electron-updater pulls latest.yml / latest-mac.yml from the generic feed
 * configured in electron-builder.yml (https://backyard-hero.com/download/desktop/),
 * which stays the same when Cloudflare serves installer bytes from R2.
 * On Windows (NSIS) it downloads the new installer in the background
 * and applies it on quit; on macOS the same flow works once the app is signed
 * + notarized.
 *
 * The Next.js UI runs as a separate process (loaded over HTTP), so it can't
 * use Electron IPC. We bridge two ways through the shared per-user dirs the
 * supervisor already hands every child:
 *
 *   - We WRITE a small status file (dataDir/host_update.json) the
 *     /api/system/host_update route reads, so the Settings footer can show
 *     "checking / update available / downloaded".
 *   - We POLL a command file (runDir/host_update_cmd.json) the same route
 *     writes, so the footer's "Check for updates" / "Restart & install"
 *     buttons can drive the updater.
 *
 * Show safety: nothing here interrupts a show. The install prompt waits
 * until <dataDir>/byh_show_state has been idle for 30 s, an install request
 * is refused while a show is loaded, and periodic checks are skipped then.
 *
 * macOS without a signing identity: Squirrel.Mac refuses ad-hoc signed
 * updates, so such builds run in "manual" mode: check only, then offer the
 * download page (phase "manual").
 *
 * Everything here is best-effort: the updater only runs in a packaged build
 * (a dev `npm start` has no app-update.yml / feed), and any failure just
 * lands in the status file as phase:"error" rather than disrupting the app.
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const { app, dialog } = require('electron');
const { readShowState } = require('./showstate');
const { logger } = require('./log');

const ulog = logger.child('[updater]');

let autoUpdater = null;
try {
  ({ autoUpdater } = require('electron-updater'));
} catch (err) {
  // Dependency missing (e.g. a dev tree that skipped `npm ci`). Degrade to a
  // no-op rather than crashing the whole app on startup.
  ulog.error('electron-updater not available:', err.message);
}

// Re-check cadence once the app is up. Mirrors the 6h TTL the firmware-latest
// resolver uses -- updates are infrequent and the manual button forces a check.
const PERIODIC_CHECK_MS = 6 * 60 * 60 * 1000;
// Small delay after launch so the update check doesn't compete with the
// service stack coming up.
const INITIAL_CHECK_MS = 15 * 1000;
// How often we look for a UI-issued command (check / install).
const CMD_POLL_MS = 2000;
// A UI command older than this is stale (the app was busy or restarting).
const CMD_MAX_AGE_MS = 30 * 1000;
// How long the show state must have been idle before we prompt to install.
const PROMPT_IDLE_MS = 30 * 1000;
// If we are still alive this long after quitAndInstall(), the install did
// not proceed.
const INSTALL_WATCHDOG_MS = 20 * 1000;
const MANIFEST_URL = 'https://backyard-hero.com/download/desktop/manifest.json';
const { checkUpdate, installationResult } = require('./release');
let releaseKey = null;
let previousUpdate = null;
let checkingRelease = false;

let dataDir = null;
let statusPath = null;
let cmdPath = null;
let cmdTimer = null;
let initialTimer = null;
let periodicTimer = null;
let eventsBound = false;
let lastStatus = { phase: 'idle' };
let manualMode = false;
// Hooks set by main.js: stop the services before we hand off to
// Squirrel/NSIS, and bring them back if the install does not happen.
let beforeInstallHook = null;
let installFailedHook = null;
let getWindow = () => null;
// Guards against re-entrant installs (the prompt + a UI "install" command could
// both fire).
let installing = false;
// Update downloaded while a show was loaded: prompt once it is idle.
let pendingPrompt = null;
let idleSince = null;
let promptOpen = false;

function writeStatus(patch) {
  lastStatus = {
    ...lastStatus,
    ...patch,
    running: app.getVersion(),
    checked_at: Date.now(),
  };
  if (!statusPath) return;
  const tmp = `${statusPath}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(lastStatus, null, 2));
    fs.renameSync(tmp, statusPath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    ulog.error('could not write status file:', err.message);
  }
}

function showState() {
  return dataDir ? readShowState(dataDir) : 'idle';
}

function fetchJson(url, timeoutMs = 10000) {
  return new Promise((resolve) => {
    const req = https.get(url, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        resolve(null);
        return;
      }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { body += d; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.setTimeout(timeoutMs, () => req.destroy());
  });
}

function confirmStartup(ready) {
  if (!app.isPackaged) return;
  const result = installationResult(previousUpdate, app.getVersion(), ready);
  if (!result) return;
  const patch = { last_install: result, pending_version: null };
  if (!result.verified) {
    ulog.error(result.error);
    Object.assign(patch, { phase: 'error', error: result.error });
  }
  writeStatus(patch);
}

function bindEvents() {
  if (eventsBound) return;
  eventsBound = true;
  autoUpdater.on('checking-for-update', () => writeStatus({ phase: 'checking', error: null }));

  autoUpdater.on('update-available', async (info) => {
    const version = info?.version || null;
    checkingRelease = true;
    let downloadUrl;
    try {
      const platform = process.platform === 'darwin' ? 'mac-' + process.arch : 'win-' + process.arch;
      downloadUrl = checkUpdate(await fetchJson(MANIFEST_URL), info, platform, releaseKey);
    } catch (err) {
      writeStatus({ phase: 'error', error: err.message });
      return;
    } finally {
      checkingRelease = false;
    }
    if (manualMode) {
      ulog.info(`v${version} available; manual download (unsigned macOS build): ${downloadUrl}`);
      writeStatus({
        phase: 'manual',
        available_version: version,
        download_url: downloadUrl,
        progress_pct: null,
        error: null,
        message: 'Download the new version and replace the app in Applications.',
      });
      return;
    }
    writeStatus({ phase: 'downloading', available_version: version, progress_pct: 0, error: null, message: null });
    try { await autoUpdater.downloadUpdate(); }
    catch (err) { writeStatus({ phase: 'error', error: err.message }); }
  });

  autoUpdater.on('update-not-available', (info) => {
    writeStatus({
      phase: 'up-to-date',
      available_version: info?.version || null,
      progress_pct: null,
      error: null,
      message: null,
    });
  });

  autoUpdater.on('download-progress', (p) => {
    writeStatus({ phase: 'downloading', progress_pct: Math.round(p?.percent ?? 0) });
  });

  autoUpdater.on('update-downloaded', (info) => {
    ulog.info(`update downloaded: v${info?.version}`);
    writeStatus({
      phase: 'downloaded',
      pending_version: info?.version || null,
      available_version: info?.version || null,
      progress_pct: 100,
      error: null,
      message: null,
    });
    pendingPrompt = { version: info?.version || null };
    maybePrompt();
  });

  autoUpdater.on('error', (err) => {
    ulog.error('update error:', (err && err.stack) || err);
    writeStatus({ phase: 'error', error: (err && err.message) || String(err) });
  });
}

/** Show the install prompt if one is pending and the show state allows it. */
function maybePrompt() {
  if (!pendingPrompt || promptOpen || installing) return;
  if (showState() !== 'idle') {
    idleSince = null;
    return;
  }
  if (idleSince == null) idleSince = Date.now();
  // Fresh download while idle: prompt now. After a show: wait for 30 s idle.
  if (pendingPrompt.deferred && Date.now() - idleSince < PROMPT_IDLE_MS) return;
  const { version } = pendingPrompt;
  pendingPrompt = null;
  promptInstall(version);
}

function promptInstall(version) {
  // Offer an immediate restart, but never force it. If they decline,
  // electron-updater applies the update on the next quit
  // (autoInstallOnAppQuit) and the footer keeps showing "ready".
  promptOpen = true;
  const win = getWindow();
  const opts = {
    type: 'info',
    buttons: ['Install now', 'Later'],
    defaultId: 1,
    cancelId: 1,
    title: 'Update ready',
    message: `Backyard Hero ${version ? `v${version} ` : ''}is ready to install.`,
    detail:
      'Backyard Hero will close, install the update and open again. This can take a few minutes with nothing on screen. ' +
      'Do not restart or shut down the computer until it has opened.\n\n' +
      'If you choose Later, it installs the next time you quit. Leave the computer on for a few minutes after that.',
  };
  (win && !win.isDestroyed() ? dialog.showMessageBox(win, opts) : dialog.showMessageBox(opts))
    .then(({ response }) => {
      if (response === 0) quitAndInstall();
    })
    .catch(() => {})
    .finally(() => { promptOpen = false; });
}

async function quitAndInstall() {
  if (!autoUpdater || installing) return;
  if (manualMode) {
    writeStatus({ message: 'This build cannot install updates itself. Use the download link.' });
    return;
  }
  if (lastStatus.phase !== 'downloaded') {
    ulog.warn(`install refused: no update downloaded (phase ${lastStatus.phase})`);
    writeStatus({ message: 'No update has been downloaded yet.' });
    return;
  }
  const state = showState();
  if (state !== 'idle') {
    ulog.warn(`install refused: show state is ${state}`);
    writeStatus({ message: 'Unload the show before installing the update.' });
    return;
  }
  installing = true;
  ulog.info('installing update: stopping services');

  // Stop the supervised services first. This both frees the ports the
  // relaunched (updated) app needs to rebind, and -- crucially -- means the
  // app's before-quit handler sees an already-shutting-down supervisor and
  // lets the quit proceed.
  try {
    if (typeof beforeInstallHook === 'function') await beforeInstallHook();
  } catch (err) {
    ulog.error('pre-install cleanup failed:', err.message);
  }

  const watchdog = setTimeout(async () => {
    ulog.error('install did not proceed within 20 s; restarting services');
    installing = false;
    writeStatus({ phase: 'error', error: 'The update did not start. Try again, or quit the app to install it.' });
    try {
      if (typeof installFailedHook === 'function') await installFailedHook();
    } catch (err) {
      ulog.error('could not restart services:', err.message);
    }
  }, INSTALL_WATCHDOG_MS);

  try {
    // isSilent=true: on Windows the NSIS installer runs without its wizard
    // and reuses the existing install folder (the folder choice is only
    // offered on the first install). isForceRunAfter=true relaunches the
    // app once the update lands. Ignored on macOS.
    autoUpdater.quitAndInstall(true, true);
  } catch (err) {
    clearTimeout(watchdog);
    installing = false;
    ulog.error('quitAndInstall threw:', err.message);
    writeStatus({ phase: 'error', error: `install failed: ${err.message}` });
    try {
      if (typeof installFailedHook === 'function') await installFailedHook();
    } catch { /* ignore */ }
  }
}

/** The computer is shutting down: installing now would be cut off halfway. */
function cancelInstallOnQuit() {
  if (autoUpdater) autoUpdater.autoInstallOnAppQuit = false;
}

function checkForUpdates({ periodic = false } = {}) {
  if (!autoUpdater || !app.isPackaged || checkingRelease || installing || lastStatus.phase === 'downloading') return;
  if (periodic && showState() !== 'idle') {
    ulog.info('periodic update check skipped: show loaded');
    return;
  }
  autoUpdater.checkForUpdates().catch((err) => {
    writeStatus({ phase: 'error', error: (err && err.message) || String(err) });
  });
}

function pollCommands() {
  // Gate a pending install prompt on the show state.
  if (pendingPrompt && showState() !== 'idle') pendingPrompt.deferred = true;
  maybePrompt();

  if (!cmdPath) return;
  let cmd = null;
  try {
    if (!fs.existsSync(cmdPath)) return;
    cmd = JSON.parse(fs.readFileSync(cmdPath, 'utf-8'));
  } catch {
    // Half-written file: leave it for the next tick.
    return;
  } finally {
    // Consume the command regardless so we don't loop on a bad file.
    try {
      if (fs.existsSync(cmdPath)) fs.unlinkSync(cmdPath);
    } catch {
      /* best effort */
    }
  }
  if (!cmd) return;
  const age = Date.now() - Number(cmd.ts);
  if (!Number.isFinite(age) || age > CMD_MAX_AGE_MS) {
    ulog.warn(`ignoring stale update command ${cmd.action} (ts ${cmd.ts})`);
    return;
  }
  ulog.info(`update command from UI: ${cmd.action}`);
  if (cmd.action === 'check') checkForUpdates();
  else if (cmd.action === 'install') quitAndInstall();
}

function cleanMacPendingDownloads() {
  // Leftovers of earlier failed Squirrel.Mac attempts. Only ever inside the
  // updater's own cache directory.
  try {
    const dir = path.join(app.getPath('cache'), 'backyardhero-desktop-updater', 'pending');
    if (!fs.existsSync(dir)) return;
    for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f), { recursive: true, force: true });
    ulog.info(`cleared ${dir}`);
  } catch (err) {
    ulog.warn('could not clear pending update cache:', err.message);
  }
}

/**
 * Wire up auto-updates. `dirs` is the supervisor's resolved per-user dirs
 * ({ dataDir, runDir, ... }) so the status/command files land where the Next
 * server (same BYH_DATA_DIR / BYH_RUN_DIR) can read/write them. Idempotent.
 *
 * opts.beforeInstall   async, stop the services before installing
 * opts.installFailed   async, bring them back if the install did not happen
 * opts.getWindow       returns the main window (dialog parent) or null
 * opts.runtimeConfig   resources/runtime-config.json contents
 */
function initAutoUpdates(dirs, opts = {}) {
  dataDir = dirs.dataDir;
  statusPath = path.join(dirs.dataDir, 'host_update.json');
  cmdPath = path.join(dirs.runDir, 'host_update_cmd.json');
  beforeInstallHook = typeof opts.beforeInstall === 'function' ? opts.beforeInstall : null;
  installFailedHook = typeof opts.installFailed === 'function' ? opts.installFailed : null;
  if (typeof opts.getWindow === 'function') getWindow = opts.getWindow;
  manualMode = process.platform === 'darwin' && opts.runtimeConfig?.macSelfUpdate !== true;

  // Command polling works even when the updater itself can't run (so the UI
  // button gives feedback rather than hanging), but the actual check is gated
  // on a packaged build below.
  if (cmdTimer) clearInterval(cmdTimer);
  cmdTimer = setInterval(pollCommands, CMD_POLL_MS);
  if (initialTimer) clearTimeout(initialTimer);
  if (periodicTimer) clearInterval(periodicTimer);

  if (!autoUpdater) {
    writeStatus({ phase: 'unsupported', error: 'electron-updater unavailable' });
    return;
  }
  if (!app.isPackaged) {
    // Dev runs have no embedded feed config; checking would just error.
    writeStatus({ phase: 'dev', error: null });
    return;
  }

  releaseKey = opts.runtimeConfig?.releaseKey;
  try { previousUpdate = JSON.parse(fs.readFileSync(statusPath, 'utf8')); } catch { previousUpdate = null; }
  if (previousUpdate?.pending_version) lastStatus.pending_version = previousUpdate.pending_version;
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = !manualMode;
  autoUpdater.logger = ulog;
  if (manualMode) {
    ulog.info('macOS build without a signing identity: manual update mode');
    cleanMacPendingDownloads();
  }

  bindEvents();
  writeStatus({ phase: 'idle', error: null, message: null });

  initialTimer = setTimeout(() => checkForUpdates(), INITIAL_CHECK_MS);
  periodicTimer = setInterval(() => checkForUpdates({ periodic: true }), PERIODIC_CHECK_MS);
}

module.exports = { initAutoUpdates, checkForUpdates, quitAndInstall, confirmStartup, cancelInstallOnQuit };
