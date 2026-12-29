'use strict';

/**
 * Backyard Hero desktop entrypoint.
 *
 * Replaces the Docker + supervisord stack with a native Electron app that:
 *   - resolves writable per-user data/config/run dirs (paths.js),
 *   - keeps the base systemcfg.json in step with the bundled one (config_sync.js),
 *   - backs up the database when the app version changes (upgrade.js),
 *   - supervises the Next.js server + 4 Python services (supervisor.js),
 *   - waits for the UI to come up, then shows it in a window (and a tray),
 *   - keeps the computer awake while a show is loaded (power.js).
 *
 * No Docker, no system Python, no manual COM config.
 *
 * Everything the main process does is logged to <dataDir>/log/main.log
 * (log.js).
 */

const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const {
  app, BrowserWindow, Tray, Menu, shell, nativeImage, ipcMain, dialog, powerMonitor, Notification,
} = require('electron');

// Older Windows MCP entries run this executable as Node. If a client drops
// ELECTRON_RUN_AS_NODE, the script lands here instead. A client may kill
// its child on timeout, so reject this before the desktop takes the lock.
function isBackgroundLaunch(argv = []) {
  return argv.some(arg =>
    /(?:^|[\\/"'\s])(?:byh-(?:desktop|mcp)\.mjs|agent_launch\.py|next_launch\.js)(?=$|["'\s])/i.test(arg) ||
    /^--byh-mcp(?:-key)?(?:$|[=\s])/i.test(arg));
}

const agentMode = ['--byh-mcp', '--byh-mcp-key'].find(flag => process.argv.includes(flag));
if (agentMode) {
  const id = process.argv[process.argv.indexOf(agentMode) + 1];
  const helper = require('./agentHelper');
  (agentMode === '--byh-mcp-key' ? helper.printKey(id) : helper.run(id)).then(() => app.exit(0), () => {
    process.stderr.write('Could not open the Backyard Hero agent connection.\n', () => app.exit(1));
  });
  return;
}

if (isBackgroundLaunch(process.argv)) {
  // Windows app mode cannot service a stdio connection. Never execute a
  // script path supplied by a caller. The client may have closed stderr.
  try { fs.writeSync(2, 'Invalid Backyard Hero helper launch. Check the client settings.\n'); } catch {}
  app.exit(1);
  return;
}

const agentSetup = require('./agentSetup');
const logmod = require('./log');

logmod.patchConsole();
const { logger } = logmod;

const { isWin, resources, userDirs } = require('./paths');
const { Supervisor } = require('./supervisor');
const { detectDonglePort } = require('./serial');
const { initAutoUpdates, confirmStartup, cancelInstallOnQuit } = require('./updater');
const { syncBaseConfig } = require('./config_sync');
const { prepareUpgrade, readHostVersion, writeHostVersion, isBrokenPython } = require('./upgrade');
const { checkBundle } = require('./bundlecheck');
const { cleanPythonEnv } = require('./pyenv');
const { readShowState, showActive } = require('./showstate');
const { initPower } = require('./power');
const { startHealthProbes, httpProbe } = require('./health');
const procutil = require('./procutil');
const { displayVersion } = require('./version');

const APP_VERSION = displayVersion(app.getVersion());

const UI_PORT = 1776;
const UI_URL = `http://127.0.0.1:${UI_PORT}/`;
// This version's installer (file names from electron-builder).
const INSTALLER_URL = 'https://backyard-hero.com/download/desktop/' + encodeURIComponent(
  isWin ? `Backyard Hero Setup ${APP_VERSION}.exe` : `Backyard Hero-${APP_VERSION}-arm64.dmg`,
);
const WHOAMI_URL = `http://127.0.0.1:${UI_PORT}/api/whoami`;
// TCP ports the services listen on (bridge 9000, flash server 9001, ws 8090,
// Next 1776). Checked before start so a foreign listener is reported instead
// of the services crash-looping.
const SERVICE_PORTS = [
  { port: UI_PORT, what: 'the app server' },
  { port: 8090, what: 'the live-update server' },
  { port: 9000, what: 'the dongle bridge' },
  { port: 9001, what: 'the dongle flash server' },
];
const FIRST_UI_WAIT_MS = 120 * 1000;
const UI_RETRY_MS = 5000;
const UNRESPONSIVE_RELOAD_MS = 15 * 1000;
// Random per launch; the Next server echoes it from /api/whoami so we only
// ever show our own server, never a leftover or unrelated one on :1776.
const AGENT_ADMIN_TOKEN = crypto.randomBytes(32).toString('hex');
const INSTANCE_TOKEN = crypto.randomBytes(16).toString('hex');

let mainWindow = null;
let tray = null;
let supervisor = null;
let dirs = null;
let power = null;
let systemShutdown = false;
let quitConfirmed = false;
let uiReady = false;

// --- crash handlers (T09) --------------------------------------------------
const recentErrors = [];
let errorDialogShown = false;
function onProcessError(kind, err) {
  logger.error(`${kind}:`, (err && err.stack) || err);
  const now = Date.now();
  recentErrors.push(now);
  while (recentErrors.length && now - recentErrors[0] > 60000) recentErrors.shift();
  if (recentErrors.length > 10 && !errorDialogShown && app.isReady()) {
    errorDialogShown = true;
    dialog
      .showMessageBox({
        type: 'error',
        buttons: ['Open logs folder', 'OK'],
        defaultId: 1,
        title: 'Backyard Hero',
        message: 'Backyard Hero is reporting repeated internal errors.',
        detail: 'It is still running. The details are in main.log in the logs folder.',
      })
      .then(({ response }) => { if (response === 0 && dirs) shell.openPath(dirs.logDir); })
      .catch(() => {});
  }
}
process.on('uncaughtException', (err) => onProcessError('uncaughtException', err));
process.on('unhandledRejection', (err) => onProcessError('unhandledRejection', err));

// The second process exits immediately. Pass its parent PID to the running
// copy so we can identify a repeated launcher without logging its arguments.
function logLauncher(kind, parentPid) {
  if (!isWin || !Number.isSafeInteger(parentPid) || parentPid <= 0) return;
  procutil.windowsImageName(parentPid).then(name => {
    logger.info(`${kind} parent: ${name || 'unknown'} (pid ${parentPid})`);
  }).catch(() => {});
}

// Single-instance: a second launch should focus the existing window rather
// than spin up a second copy of the whole service stack on the same ports.
if (!app.requestSingleInstanceLock({ parentPid: process.ppid })) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv, _cwd, data) => {
    logLauncher('second-instance', data?.parentPid);
    if (isBackgroundLaunch(argv)) {
      logger.warn('second-instance: ignored background helper');
      return;
    }
    logger.info('second-instance: focusing the existing window');
    focusOrCreate();
  });
  app.whenReady().then(main).catch((err) => {
    logger.error('Fatal startup error:', (err && err.stack) || err);
    app.quit();
  });
}

// Read the build-time runtime config (resources/runtime-config.json). Baked by
// scripts/build-resources.mjs from CI secrets/vars; absent in dev or when the
// secret isn't configured, in which case the in-app support ticket falls back
// to a "not configured" message. Best-effort: never throw on a missing/garbled
// file.
function loadRuntimeConfig() {
  try {
    return JSON.parse(fs.readFileSync(resources.runtimeConfig, 'utf8')) || {};
  } catch {
    return {};
  }
}

function buildEnv(userPaths, runtimeCfg) {
  const ffmpegDir = path.dirname(resources.ffmpeg);
  const pathSep = isWin ? ';' : ':';
  const pathParts = (process.env.PATH || '').split(pathSep).filter(Boolean);
  // A Finder/Dock-launched macOS app inherits launchd's minimal PATH
  // (/usr/bin:/bin:/usr/sbin:/sbin), so Homebrew tools like ffmpeg/ffprobe
  // are invisible to the Python services. Append the standard Homebrew dirs.
  if (process.platform === 'darwin') {
    for (const d of ['/opt/homebrew/bin', '/usr/local/bin']) {
      if (!pathParts.includes(d) && fs.existsSync(d)) pathParts.push(d);
    }
  }
  // A bundled ffmpeg (if shipped) takes precedence over anything on PATH.
  if (fs.existsSync(ffmpegDir)) pathParts.unshift(ffmpegDir);
  const augmentedPath = pathParts.join(pathSep);

  return {
    ...cleanPythonEnv(),
    PATH: augmentedPath,
    BYH_DATA_DIR: userPaths.dataDir,
    BYH_CONFIG_DIR: userPaths.configDir,
    BYH_RUN_DIR: userPaths.runDir,
    // The dongle port comes from systemcfg (system.dongle_port); when that
    // port does not open, the bridge finds the dongle by USB vendor id. The
    // env value is only the bridge's last fallback.
    SERIAL_PORT: process.env.SERIAL_PORT || '',
    SERIAL_BAUD: '115200',
    // Native (non-Docker) build: the bridge + flash server are supervised
    // here on the same machine and bind 127.0.0.1. Point the daemon's
    // serial-bridge socket (:9000) and dongle-flash HTTP client (:9001) at
    // loopback. The Python defaults are the Docker-only host.docker.internal,
    // which on Windows resolves to a non-loopback interface the bridge never
    // listens on -> "connection refused" (WinError 10061).
    BYH_BRIDGE_HOST: '127.0.0.1',
    BYH_FLASH_HOST: '127.0.0.1',
    // The UI is served on 127.0.0.1 only, so the live-update WebSocket has
    // no reason to listen on the network (and trigger a firewall prompt).
    BYH_WS_BIND: '127.0.0.1',
    // Windows: read/write files and print as UTF-8, not the ANSI code page,
    // so non-ASCII show and receiver names work.
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
    // Never write __pycache__ into the install directory; the bundle ships
    // precompiled bytecode instead (build-resources.mjs).
    PYTHONDONTWRITEBYTECODE: '1',
    // The bridge's flash_server imports devices/utils/dongle_flasher.py. There
    // is no repo tree in the bundle, so point it at the copy shipped under
    // resources/devices/utils. Without this the flash server never binds :9001
    // and UI dongle flashing fails with WinError 10061 (connection refused).
    BYH_DEVICES_UTILS_DIR: resources.devicesUtilsDir,
    // Let the Next server surface the running host version + "this is the
    // desktop app" flag (drives the Settings version/update footer). The
    // actual self-update is handled by electron-updater in this process.
    BYH_HOST_VERSION: APP_VERSION,
    BYH_DESKTOP: '1',
    BYH_INSTANCE_TOKEN: INSTANCE_TOKEN,
    // In-app support ticket signing secret + cloud gateway URL. Baked at build
    // time (CI) into resources/runtime-config.json; the Next /api/support route
    // uses these to sign + forward diagnostic bug reports. Env wins over the
    // baked file so a dev can override locally without rebuilding resources.
    BYH_BUGREPORT_SECRET: process.env.BYH_BUGREPORT_SECRET || runtimeCfg.bugReportSecret || '',
    BYH_BUGREPORT_URL: process.env.BYH_BUGREPORT_URL || runtimeCfg.bugReportUrl || '',
  };
}

function registerServices(baseEnv) {
  // Every Python service runs through launcher/byh_launch.py, which stops it
  // when this process goes away (crash, force quit). Bridge first (owns the
  // serial port; daemon connects to it on TCP 9000), then ws + daemon, then
  // the web app. stopAll() reverses this order.
  const py = (script, extra = []) => [...extra, resources.pyLauncher, script];

  supervisor.register({
    name: 'bridge',
    command: resources.python,
    args: py('tcp_serial_bridge.py'),
    cwd: resources.bridgeDir,
    env: baseEnv,
  });

  supervisor.register({
    name: 'ws',
    command: resources.python,
    args: py('ws_server.py'),
    cwd: path.join(resources.pythingsDir, 'websock_server'),
    env: baseEnv,
  });

  supervisor.register({
    name: 'daemon',
    command: resources.python,
    args: py('pc_daemon.py'),
    cwd: path.join(resources.pythingsDir, 'pc_daemon'),
    env: baseEnv,
  });

  // Host-device show audio ("Play show audio on this device"). When that
  // setting is on, the Console mutes the browser and relies on this daemon to
  // play the soundtrack via ffplay, keyed to the daemon's sst. Mirrors the
  // `audio_player` program in supervisord.conf; without it the desktop build
  // plays NO show audio while the setting is enabled (the Settings test tone
  // still works because it runs inside the Next server, not here).
  supervisor.register({
    name: 'audio',
    command: resources.python,
    args: py('audio_player.py', ['-u']),
    cwd: path.join(resources.pythingsDir, 'audio_player'),
    env: { ...baseEnv, BYH_APP_URL: UI_URL },
  });

  // The Next standalone server runs on Electron's own bundled Node via
  // ELECTRON_RUN_AS_NODE -- no separate node binary needed -- wrapped in
  // launcher/next_launch.js for the same parent-watch. PYTHON_PATH +
  // BYH_PYTHINGS_DIR let the on-demand firing-profile feature find the
  // bundled interpreter and its scripts.
  supervisor.register({
    name: 'app',
    command: process.execPath,
    args: [resources.nextLauncher, resources.nextServer],
    cwd: resources.nextDir,
    env: {
      ...baseEnv,
      BYH_MCP_ADMIN_TOKEN: AGENT_ADMIN_TOKEN,
      BYH_MCP_HELPER: resources.mcpHelper,
      ELECTRON_RUN_AS_NODE: '1',
      NODE_ENV: 'production',
      PORT: String(UI_PORT),
      HOSTNAME: '127.0.0.1',
      PYTHON_PATH: resources.python,
      BYH_PYTHINGS_DIR: resources.pythingsDir,
    },
  });
}

/** One check: is OUR Next server answering on :1776? */
function uiAnswers() {
  return new Promise((resolve) => {
    const req = http.get(WHOAMI_URL, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { body += d; });
      res.on('end', () => {
        try {
          resolve(res.statusCode === 200 && JSON.parse(body).instance === INSTANCE_TOKEN);
        } catch {
          resolve(false);
        }
      });
    });
    req.on('error', () => resolve(false));
    req.setTimeout(3000, () => { req.destroy(); resolve(false); });
  });
}

// Builds a horizontal sprite sheet of spiky "burning ember" frames as an inline
// SVG data URI. Each frame jitters the spike lengths/rotation so cycling through
// them with a CSS steps() animation reads as a flickering, crackling fuse end.
function buildSparkSprite() {
  const frames = 5;
  const fw = 64;
  const fh = 64;
  const cx = fw / 2;
  const cy = fh / 2;
  const spikes = 11;

  // Deterministic LCG so the sprite is identical every run (no flashing diff).
  let seed = 1337;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };

  let body = '';
  for (let f = 0; f < frames; f++) {
    const ox = f * fw;
    const pts = [];
    const phase = rnd() * Math.PI; // rotate the whole burst per frame
    for (let i = 0; i < spikes * 2; i++) {
      const ang = (i * Math.PI) / spikes - Math.PI / 2 + phase;
      const outer = i % 2 === 0;
      const r = outer ? 18 + rnd() * 12 : 7 + rnd() * 4;
      const x = cx + Math.cos(ang) * r;
      const y = cy + Math.sin(ang) * r;
      pts.push(`${(ox + x).toFixed(1)},${y.toFixed(1)}`);
    }
    body += `<polygon points="${pts.join(' ')}" fill="url(#g)"/>`;
    body += `<circle cx="${ox + cx}" cy="${cy}" r="${(6 + rnd() * 2).toFixed(1)}" fill="#fff7d6"/>`;
  }

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${frames * fw}" height="${fh}" ` +
    `viewBox="0 0 ${frames * fw} ${fh}">` +
    `<defs><radialGradient id="g" cx="50%" cy="50%" r="50%">` +
    `<stop offset="0%" stop-color="#fff3b0"/>` +
    `<stop offset="38%" stop-color="#ffb013"/>` +
    `<stop offset="72%" stop-color="#ff5a00"/>` +
    `<stop offset="100%" stop-color="#c81e00"/>` +
    `</radialGradient></defs>${body}</svg>`;

  return { uri: `data:image/svg+xml,${encodeURIComponent(svg)}`, frames, fw, fh };
}

function buildLoadingHTML() {
  // Embed the logo as a base64 data URI so it renders without a file:// load
  // (the loading screen itself is a data: URL with no asset base). The CSS
  // filter recolors the artwork to solid white regardless of its source colors.
  let logoTag = '';
  let hasLogo = false;
  try {
    const logoPath = path.join(__dirname, 'assets', 'BYHv2Logo.png');
    const logoData = fs.readFileSync(logoPath).toString('base64');
    logoTag = `<img src="data:image/png;base64,${logoData}" alt="Backyard Hero" style="display:block;width:280px;max-width:62vw;height:auto;filter:brightness(0) invert(1)" />`;
    hasLogo = true;
  } catch {
    logoTag = '<h2>Backyard Hero</h2>';
  }

  let version = '';
  try {
    version = APP_VERSION;
  } catch {
    version = '';
  }

  const spark = buildSparkSprite();
  const em = 30; // on-screen ember size (px); sprite frames are scaled to this

  // The fuse cord sits "inside" the logo, starting right off the star after
  // HERO. It burns left->right away from the star: the lit ember rides the
  // burn front and the consumed (left) section is clipped away to transparent,
  // so it reads as gone/burned. Both the clip and the ember share one
  // timing/loop, so it re-lights and burns down forever.
  const burnMs = 3200;
  const flickerMs = 360; // full cycle through all 5 ember frames

  // Geometry as % of the logo box (800x400) so it tracks the logo at any size:
  //   star tip ends ~40% across; star vertical center ~52% down.
  const fuseInner = '<div class="track"></div><div class="ember"></div>';
  const stage = hasLogo
    ? `<div class="logo">${logoTag}<div class="fuse">${fuseInner}</div></div>`
    : `${logoTag}<div class="fuse fuse--below">${fuseInner}</div>`;

  return `data:text/html,${encodeURIComponent(
    `<!doctype html><html><head><meta charset="utf-8"><style>
      html,body{height:100%;margin:0}
      body{background:#0b0b0f;color:#fff;font-family:sans-serif;display:flex;align-items:center;justify-content:center}
      .wrap{text-align:center}
      .logo{position:relative;display:inline-block;line-height:0}
      .status{margin-top:24px;font-size:18px;letter-spacing:0.5px}
      .ver{margin-top:8px;font-size:13px;color:#888}
      .fuse{position:absolute;left:40%;top:52%;width:57%;height:${em}px;transform:translateY(-50%)}
      .fuse--below{position:relative;left:auto;top:auto;transform:none;width:380px;max-width:72vw;margin:18px auto 0}
      .track{position:absolute;left:0;right:0;top:50%;height:7px;transform:translateY(-50%);
        border-radius:4px;overflow:hidden;
        background:repeating-linear-gradient(-45deg,#2e8b40 0 6px,#0b3d18 6px 12px);
        box-shadow:inset 0 0 0 1px rgba(0,0,0,0.3);
        animation:burn ${burnMs}ms linear infinite}
      .ember{position:absolute;top:50%;left:0;width:${em}px;height:${em}px;
        margin-left:-${em / 2}px;margin-top:-${em / 2}px;
        background-image:url('${spark.uri}');background-repeat:no-repeat;
        background-size:${spark.frames * em}px ${em}px;
        filter:drop-shadow(0 0 4px #ff7a18) drop-shadow(0 0 10px #ff3b00);
        animation:travel ${burnMs}ms linear infinite, flicker ${flickerMs}ms steps(${spark.frames}) infinite}
      @keyframes burn{from{clip-path:inset(0 0 0 0)}to{clip-path:inset(0 0 0 100%)}}
      @keyframes travel{from{left:0}to{left:100%}}
      @keyframes flicker{from{background-position-x:0}to{background-position-x:-${spark.frames * em}px}}
    </style></head><body><div class="wrap">
      ${stage}
      <p class="status">Starting up System</p>
      ${version ? `<p class="ver">v${version}</p>` : ''}
    </div></body></html>`
  )}`;
}

function failurePage(message) {
  return `data:text/html,${encodeURIComponent(
    `<body style="background:#0b0b0f;color:#eee;font-family:sans-serif;padding:40px">` +
      `<h2>Backyard Hero is taking too long to start</h2><p>${message}</p>` +
      `<p>It keeps trying in the background and opens as soon as it is ready. ` +
      `<a style="color:#ffb013" href="${UI_URL}">Retry now</a></p>` +
      `<p>Logs: <code>${dirs ? dirs.logDir : ''}</code></p></body>`
  )}`;
}

// --- UI loading and recovery (T15) ----------------------------------------
let uiWait = null;
/**
 * Show the loading page, wait for our server, then load the UI. Overlapping
 * calls share one wait. After the first-attempt budget the failure page is
 * shown and polling continues; the UI loads as soon as it answers.
 */
function showUiWhenReady({ reason = 'start', budgetMs = FIRST_UI_WAIT_MS } = {}) {
  if (uiWait) return uiWait;
  uiWait = (async () => {
    logger.info(`ui: waiting for the app server (${reason})`);
    const started = Date.now();
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.loadURL(buildLoadingHTML());
    let failedShown = false;
    for (;;) {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      if (await uiAnswers()) break;
      const elapsed = Date.now() - started;
      if (!failedShown && elapsed > budgetMs) {
        failedShown = true;
        logger.warn(`ui: app server not answering after ${Math.round(elapsed / 1000)} s; still trying`);
        mainWindow.loadURL(failurePage(`The app server has not answered for ${Math.round(elapsed / 1000)} seconds.`));
      } else if (!failedShown && elapsed > 15000) {
        mainWindow.webContents
          .executeJavaScript(
            `(() => { const s = document.querySelector('.status'); if (s) s.textContent = 'Starting up System (${Math.round(elapsed / 1000)} s)'; })()`
          )
          .catch(() => {});
      }
      await new Promise((r) => setTimeout(r, failedShown ? UI_RETRY_MS : 500));
    }
    if (!uiReady) logger.info(`ui: app server answered after ${Date.now() - started} ms`);
    uiReady = true;
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.loadURL(UI_URL);
  })().finally(() => { uiWait = null; });
  return uiWait;
}

function dialogFor(opts) {
  return mainWindow && !mainWindow.isDestroyed() ? dialog.showMessageBox(mainWindow, opts) : dialog.showMessageBox(opts);
}

/** Part of the app is missing: explain, offer the installer, and quit. */
async function reportIncompleteInstall(reason) {
  logger.error(`incomplete install: ${reason}`);
  const { response } = await dialogFor({
    type: 'error',
    buttons: ['Download installer', 'Quit'],
    defaultId: 0,
    cancelId: 1,
    title: 'Installation incomplete',
    message: `Backyard Hero v${APP_VERSION} did not finish installing.`,
    detail:
      'Some of its files are missing. This can happen if the computer is restarted during an update, or if security software removes files.\n\n' +
      'Your shows and settings are stored separately and have not been changed. Download the installer again, run it, and wait for it to finish.',
  });
  if (response === 0) await shell.openExternal(INSTALLER_URL).catch((err) => logger.warn(`openExternal failed: ${err.message}`));
  quitConfirmed = true;
  app.quit();
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    title: 'Backyard Hero',
    backgroundColor: '#0b0b0f',
    show: false,
    webPreferences: {
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js'),
      // The console page times the show on the client; don't let Chromium
      // clamp its timers when the window is hidden or covered.
      backgroundThrottling: false,
    },
  });

  mainWindow.loadURL(buildLoadingHTML());
  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    logger.info('window shown');
  });

  const wc = mainWindow.webContents;
  // Links that open a new window (target="_blank": YouTube previews, the
  // manual update download) go to the system browser. Without this Electron
  // opens them in a bare app window, and a download there has nowhere to go.
  wc.setWindowOpenHandler(({ url }) => {
    if (String(url).startsWith(UI_URL)) return { action: 'allow' };
    if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url).catch((err) => logger.warn(`openExternal failed: ${err.message}`));
    }
    return { action: 'deny' };
  });
  wc.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    if (!isMainFrame || code === -3 /* ERR_ABORTED */) return;
    logger.warn(`window: did-fail-load ${code} ${desc} ${url}`);
    if (String(url).startsWith(UI_URL)) showUiWhenReady({ reason: 'load failed', budgetMs: 30000 });
  });
  wc.on('render-process-gone', (_e, details) => {
    logger.error(`window: render-process-gone ${details?.reason} (exit ${details?.exitCode})`);
    if (details?.reason !== 'clean-exit') showUiWhenReady({ reason: 'renderer gone', budgetMs: 30000 });
  });
  let unresponsiveTimer = null;
  mainWindow.on('unresponsive', () => {
    logger.warn('window: unresponsive');
    if (unresponsiveTimer) return;
    unresponsiveTimer = setTimeout(() => {
      unresponsiveTimer = null;
      if (!mainWindow || mainWindow.isDestroyed()) return;
      dialogFor({
        type: 'warning',
        buttons: ['Reload', 'Wait'],
        defaultId: 1,
        cancelId: 1,
        title: 'Backyard Hero',
        message: 'The window is not responding.',
        detail: 'Reloading the window does not affect a running show; the firing daemon keeps running.',
      })
        .then(({ response }) => {
          if (response === 0 && mainWindow && !mainWindow.isDestroyed()) {
            logger.info('window: reload after unresponsive');
            mainWindow.webContents.forcefullyCrashRenderer();
            mainWindow.webContents.reload();
          }
        })
        .catch(() => {});
    }, UNRESPONSIVE_RELOAD_MS);
  });
  mainWindow.on('responsive', () => {
    logger.info('window: responsive');
    if (unresponsiveTimer) {
      clearTimeout(unresponsiveTimer);
      unresponsiveTimer = null;
    }
  });
  // Windows logoff/shutdown (T18): stop the services without waiting.
  mainWindow.on('session-end', () => {
    logger.warn('session-end: Windows is ending the session; stopping services');
    systemShutdown = true;
    cancelInstallOnQuit();
    if (supervisor) supervisor.signalAll();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

async function confirmIfShowActive(action, consequence) {
  const state = dirs ? readShowState(dirs.dataDir) : 'idle';
  if (!showActive(state)) return true;
  const { response } = await dialogFor({
    type: 'warning',
    buttons: ['Cancel', action],
    defaultId: 0,
    cancelId: 0,
    title: 'Show in progress',
    message: `A show is ${state === 'running' ? 'running' : 'loaded'}.`,
    detail: consequence,
  });
  return response === 1;
}

async function restartServices() {
  const ok = await confirmIfShowActive(
    'Restart services',
    'Restarting the services stops the firing daemon. The loaded show will have to be loaded again.'
  );
  if (!ok) return;
  logger.info('tray: restarting services');
  await supervisor.restartAll();
  showUiWhenReady({ reason: 'services restarted' });
}

const STATE_LABEL = {
  running: 'running',
  backoff: 'restarting',
  failed: 'failing',
  unresponsive: 'not responding',
  stopped: 'stopped',
};

function buildTrayMenu() {
  const status = supervisor ? supervisor.status() : {};
  return Menu.buildFromTemplate([
    { label: 'Open Backyard Hero', click: () => focusOrCreate() },
    { label: 'Open in browser', click: () => shell.openExternal(UI_URL) },
    { type: 'separator' },
    {
      label: 'Services',
      submenu: Object.keys(status).length
        ? Object.entries(status).map(([name, s]) => ({
          label: `${name}: ${STATE_LABEL[s.state] || s.state}${s.pid ? ` (pid ${s.pid})` : ''}`,
          enabled: false,
        }))
        : [{ label: 'Starting…', enabled: false }],
    },
    { label: 'Open logs folder', click: () => shell.openPath(dirs.logDir) },
    { label: 'Restart services', click: () => { restartServices().catch((e) => logger.error('restart failed:', e)); } },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() },
  ]);
}

let trayRefresh = null;
function refreshTray() {
  if (!tray || trayRefresh) return;
  trayRefresh = setTimeout(() => {
    trayRefresh = null;
    if (tray && !tray.isDestroyed()) tray.setContextMenu(buildTrayMenu());
  }, 250);
}

function createTray() {
  // Tray assets live under src/assets so they're packed into the asar -- the
  // build/ buildResources dir (where icon.png lives for electron-builder) is
  // NOT bundled into the running app. Best-effort: if the icon can't load, skip
  // the tray rather than crash (the main window is the primary surface anyway).
  const iconPath = path.join(__dirname, 'assets', isWin ? 'tray.ico' : 'tray.png');
  const image = nativeImage.createFromPath(iconPath);
  if (image.isEmpty()) return;

  tray = new Tray(image);
  tray.setToolTip('Backyard Hero');
  tray.setContextMenu(buildTrayMenu());
  tray.on('click', () => focusOrCreate());
}

function focusOrCreate() {
  if (!app.isReady() || !dirs) return;
  if (!mainWindow) {
    createWindow();
    showUiWhenReady({ reason: 'window reopened' });
  } else {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
}

function wireSupervisorEvents() {
  supervisor.on('service-start', ({ name, pid }) => logger.info(`service ${name} started (pid ${pid})`));
  supervisor.on('service-exit', ({ name, pid, code, signal, uptimeMs }) => {
    const level = supervisor.shuttingDown ? 'info' : 'warn';
    logger[level](`service ${name} exited (pid ${pid}, code ${code}, signal ${signal}, up ${Math.round(uptimeMs / 1000)} s)`);
  });
  supervisor.on('service-error', ({ name, error }) => logger.error(`service ${name} failed to spawn: ${error.message}`));
  supervisor.on('service-recovered', ({ name }) => logger.info(`service ${name} recovered`));
  supervisor.on('service-failed', ({ name, code, restarts }) => {
    logger.error(`service ${name} keeps exiting (last code ${code}, ${restarts} quick restarts); still retrying`);
    if (Notification.isSupported()) {
      new Notification({
        title: 'Backyard Hero',
        body: `The ${name} service keeps stopping. Open the logs folder from the tray menu for details.`,
      }).show();
    } else {
      dialogFor({
        type: 'error',
        buttons: ['Open logs folder', 'OK'],
        defaultId: 1,
        title: 'Backyard Hero',
        message: `The ${name} service keeps stopping.`,
        detail: 'It is retried automatically. The logs folder has the details.',
      })
        .then(({ response }) => { if (response === 0) shell.openPath(dirs.logDir); })
        .catch(() => {});
    }
  });
  supervisor.on('status', refreshTray);
}

/** Ports in use by someone else: ask Retry/Quit until they are free. */
async function ensurePortsFree() {
  for (;;) {
    const busy = [];
    for (const p of SERVICE_PORTS) {
      if (!(await procutil.portFree(p.port))) busy.push(p);
    }
    if (!busy.length) return true;
    const lines = [];
    for (const p of busy) {
      const owner = await procutil.portOwner(p.port).catch(() => null);
      lines.push(`Port ${p.port} (${p.what})${owner ? ` is used by ${owner}` : ' is in use'}`);
    }
    logger.error(`ports in use: ${lines.join('; ')}`);
    const { response } = await dialogFor({
      type: 'error',
      buttons: ['Retry', 'Quit'],
      defaultId: 0,
      cancelId: 1,
      title: 'Backyard Hero cannot start',
      message: 'Another program is using a port Backyard Hero needs.',
      detail: `${lines.join('\n')}\n\nClose that program (for example a Docker copy of Backyard Hero) and choose Retry.`,
    });
    if (response !== 0) return false;
  }
}

async function offerMoveToApplications() {
  if (process.platform !== 'darwin' || !app.isPackaged) return false;
  try {
    if (app.isInApplicationsFolder()) return false;
  } catch {
    return false;
  }
  const marker = path.join(dirs.dataDir, '.move_to_applications_declined');
  if (fs.existsSync(marker)) return false;
  const { response } = await dialog.showMessageBox({
    type: 'question',
    buttons: ['Move to Applications', 'Not now'],
    defaultId: 0,
    cancelId: 1,
    title: 'Backyard Hero',
    message: 'Move Backyard Hero to the Applications folder?',
    detail: 'Running it from the download or the disk image means updates cannot be applied.',
  });
  if (response !== 0) {
    try { fs.writeFileSync(marker, String(Date.now())); } catch { /* ignore */ }
    return false;
  }
  try {
    logger.info('moving the app to /Applications');
    return app.moveToApplicationsFolder();
  } catch (err) {
    logger.error('move to Applications failed:', err.message);
    return false;
  }
}

async function main() {
  dirs = userDirs();
  logmod.init(dirs.logDir);
  logger.info(
    `start v${APP_VERSION} ${process.platform}/${process.arch} electron ${process.versions.electron} ` +
      `pid=${process.pid} packaged=${app.isPackaged} exe=${process.execPath} resources=${resources.root} userData=${dirs.base}`
  );
  logLauncher('start', process.ppid);
  const runtimeCfg = loadRuntimeConfig();

  if (await offerMoveToApplications()) return; // the app relaunches from /Applications

  supervisor = new Supervisor({
    logDir: dirs.logDir,
    runDir: dirs.runDir,
    dataDir: dirs.dataDir,
    // A leftover is ours only if its command line names one of these (and
    // the script it was started with). The launcher dir is listed too: on
    // macOS a framework Python re-execs, so its own path can differ.
    ownedPaths: [resources.root, process.execPath, path.dirname(resources.pyLauncher)],
  });
  wireSupervisorEvents();

  createWindow();
  createTray();

  ipcMain.handle('byh:agents', async (event, operation) => {
    if (!uiReady || !agentSetup.trustedWindow(event, mainWindow, UI_URL)) {
      throw new Error('Use the main Backyard Hero window.');
    }
    if (!await uiAnswers()) throw new Error('Backyard Hero is not ready.');
    // Setting up again happens only here. The server just supplies the
    // current connections.
    const local = operation?.action === 'register';
    const response = await fetch(UI_URL + 'api/agent/connections', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + AGENT_ADMIN_TOKEN },
      body: JSON.stringify(local ? { action: 'list' } : operation),
    });
    const result = await response.json();
    if (!response.ok) return { error: result.error || 'Could not update agent access.' };
    return agentSetup.configure(result, operation, {
      app, storage: require('electron').safeStorage, base: dirs.base, resources,
    });
  });

  // Work around the Electron/Chromium Windows bug where keyboard focus to the
  // web contents dies after a native confirm/alert/prompt (the renderer asks
  // for this via the preload's byhDesktop.fixDialogFocus). Bouncing the window
  // focus restores typing; element/window.focus() alone does not. Harmless on
  // macOS/Linux, where the dialogs don't break focus.
  ipcMain.on('byh:fix-dialog-focus', () => {
    if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused()) {
      mainWindow.blur();
      mainWindow.focus();
    }
  });

  // Services a crashed or force-quit previous run left behind (T01).
  const stale = await supervisor.cleanupStale();
  if (stale.length) logger.warn(`killed leftover services from a previous run: pids ${stale.join(', ')}`);

  // First start of this version: is everything there? An update that was cut
  // short leaves an app that opens but cannot run its services.
  if (app.isPackaged && readHostVersion(dirs.dataDir)?.version !== APP_VERSION) {
    const bundle = await checkBundle(resources.root);
    if (!bundle.ok) {
      await reportIncompleteInstall(`${bundle.bad.length} of ${bundle.total} files missing or damaged: ${bundle.bad.slice(0, 20).join(', ')}`);
      return;
    }
    logger.info(`install check: ${bundle.total} files present`);
  }

  // Base config in step with this version (T13); DB backup on version change (T23).
  syncBaseConfig(dirs.configDir, resources.defaultConfig, {
    tag: (() => { try { return JSON.parse(fs.readFileSync(path.join(dirs.dataDir, 'host_version.json'), 'utf8')).version; } catch { return null; } })(),
    log: (m) => logger.info(m),
  });
  const upgrade = await prepareUpgrade({
    dataDir: dirs.dataDir,
    version: APP_VERSION,
    pythonBin: resources.python,
    log: (m) => logger.info(m),
  });
  if (upgrade.downgrade) {
    const { response } = await dialogFor({
      type: 'warning',
      buttons: ['Quit', 'Continue'],
      defaultId: 0,
      cancelId: 0,
      title: 'Older version',
      message: `Your data was last used by Backyard Hero v${upgrade.previous}. This is v${upgrade.current}.`,
      detail: 'An older version may not work with newer data. Install the newer version, or continue at your own risk.',
    });
    logger.warn(`downgrade from v${upgrade.previous}: user chose ${response === 1 ? 'Continue' : 'Quit'}`);
    if (response !== 1) {
      quitConfirmed = true;
      app.quit();
      return;
    }
  }
  if (upgrade.error && isBrokenPython(upgrade.error)) {
    await reportIncompleteInstall(upgrade.error);
    return;
  }
  if (upgrade.error) {
    dialog.showErrorBox('Database backup failed', upgrade.error + '\nStartup stopped to protect your data. Check free space and try again.');
    quitConfirmed = true;
    app.quit();
    return;
  }

  // Something else on our ports (a Docker copy, a dev server): say so (T16).
  if (!(await ensurePortsFree())) {
    quitConfirmed = true;
    app.quit();
    return;
  }

  const instanceFile = path.join(dirs.runDir, 'agent-instance');
  fs.writeFileSync(instanceFile, INSTANCE_TOKEN, { mode: 0o600 });
  app.once('will-quit', () => { try { fs.unlinkSync(instanceFile); } catch {} });

  const baseEnv = buildEnv(dirs, runtimeCfg);
  registerServices(baseEnv);
  supervisor.startAll();

  // Port detection is informational now (the bridge resolves the dongle by
  // USB vendor id itself), so it never delays start-up.
  detectDonglePort(resources.python)
    .then((port) => logger.info(`detected dongle port: ${port || '(none)'}`))
    .catch((err) => logger.warn('serial detection failed:', err.message));

  // Background auto-updates. Reads/writes status + command files under the
  // same per-user dirs the services use, so the Settings footer can show
  // update state and trigger an install. Best-effort; only active in a
  // packaged build.
  try {
    initAutoUpdates(dirs, {
      // Stop the services before handing off to Squirrel/NSIS, so the quit
      // proceeds cleanly (see before-quit below) ...
      beforeInstall: () => supervisor.stopAll(),
      // ... and bring them back if the install did not happen.
      installFailed: async () => {
        await supervisor.restartAll();
        showUiWhenReady({ reason: 'update did not install' });
      },
      getWindow: () => mainWindow,
      runtimeConfig: runtimeCfg,
    });
  } catch (err) {
    logger.error('Auto-update init failed:', err.message);
  }

  power = initPower({ dataDir: dirs.dataDir, runDir: dirs.runDir, getWindow: () => mainWindow });

  startHealthProbes({
    supervisor,
    showState: () => readShowState(dirs.dataDir),
    probes: {
      app: () => httpProbe(WHOAMI_URL),
      // /healthz answers plain HTTP (ws_server.py), so the probe doesn't
      // leave a failed-handshake line in the ws log every 10 s.
      ws: () => httpProbe('http://127.0.0.1:8090/healthz'),
      // No bridge probe: every connection to :9000 is a full bridge client
      // whose reader thread takes bytes off the dongle's serial port, so a
      // probe would steal lines meant for the daemon.
    },
  });

  // macOS/Linux shutdown, restart or logout (T18): don't hold it up.
  powerMonitor.on('shutdown', () => {
    logger.warn('system shutdown/logout: stopping services without waiting');
    systemShutdown = true;
    cancelInstallOnQuit();
    supervisor.signalAll();
  });

  await showUiWhenReady({ reason: 'start' });
  confirmStartup(uiReady);
  if (uiReady) writeHostVersion(dirs.dataDir, APP_VERSION, upgrade.previous);
}

app.on('child-process-gone', (_e, details) => {
  logger.warn(`child-process-gone: ${details?.type} ${details?.reason} (exit ${details?.exitCode})`);
});

app.on('window-all-closed', () => {
  logger.info('window-all-closed');
  // Keep running in the tray on macOS/Windows so services stay up; only fully
  // quit when the user explicitly chooses Quit. If there's no tray, quit.
  if (!tray) app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) focusOrCreate();
});

let quitInProgress = false;
app.on('before-quit', (event) => {
  // System shutdown/logout: never cancel it. The services were already told
  // to stop and also exit on their own when this process ends.
  if (systemShutdown) {
    logger.info('before-quit: system shutdown, quitting immediately');
    if (power) power.stop();
    return;
  }
  // If the services are already (being) torn down, let the quit run its normal
  // course. This is the second pass after our own cleanup, and it's also the
  // path the auto-updater takes (it stops the services first): we must NOT
  // hard-exit here, or electron-updater can't apply a pending update on quit
  // and Squirrel/NSIS can't relaunch into the new version.
  if (!supervisor || supervisor.shuttingDown) {
    logger.info('before-quit: services stopped, quitting');
    if (power) power.stop();
    return;
  }

  event.preventDefault();
  if (quitInProgress) return;
  quitInProgress = true;
  (async () => {
    if (!quitConfirmed) {
      const ok = await confirmIfShowActive('Quit', 'Quitting stops the firing daemon and the show.');
      if (!ok) {
        logger.info('before-quit: cancelled by the user (show in progress)');
        quitInProgress = false;
        return;
      }
    }
    logger.info('before-quit: stopping services');
    const started = Date.now();
    await supervisor.stopAll();
    logger.info(`before-quit: services stopped in ${Date.now() - started} ms`);
    if (power) power.stop();
    app.quit();
  })().catch((err) => {
    logger.error('before-quit failed:', err);
    app.exit(0);
  });
});

app.on('will-quit', () => logger.info('will-quit'));
app.on('quit', (_e, code) => {
  logger.info(`quit (code ${code})`);
  logmod.close();
});
