'use strict';

/**
 * Minimal process supervisor -- the desktop equivalent of supervisord.conf.
 *
 * Each managed service is spawned as a child process; stdout/stderr are
 * appended to a per-service rotating log file under the user log dir; and a
 * crashed service is restarted with capped exponential backoff (mirrors
 * supervisord's autorestart=true). On shutdown the services are stopped in
 * reverse start order.
 *
 * Lifetime: every child gets a stdin pipe that is never written to. The
 * desktop launchers (launcher/byh_launch.py, launcher/next_launch.js) exit
 * when it closes, so the services go away with the main process even after a
 * crash or force quit. `runDir/services.json` records what we started so the
 * next launch can clean up anything that still survived (cleanupStale()).
 *
 * Health: `<dataDir>/host_services.json` is rewritten whenever a service
 * changes state (running | backoff | failed | unresponsive | stopped).
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const procutil = require('./procutil');

const isWin = process.platform === 'win32';

const RESTART_BACKOFF_MS = 1000;
const RESTART_BACKOFF_MAX_MS = 15000;
// If a service stays up at least this long, treat the next crash as fresh
// (reset the backoff) rather than part of a crash loop.
const HEALTHY_UPTIME_MS = 20000;
// This many short-lived runs in a row marks a service "failed". It keeps
// being retried at the backoff cap; the state only drives the UI/tray.
const FAILED_AFTER_RESTARTS = 5;
const STOP_TIMEOUT_MS = 5000;

const LOG_MAX_BYTES = 10 * 1024 * 1024;
// If rotation keeps failing (Windows: another program holds the file), the
// current file is truncated in place once it reaches this size.
const LOG_HARD_CAP_BYTES = 50 * 1024 * 1024;
const LOG_ROTATE_RETRY_MS = 60 * 1000;

function atomicWriteJson(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
    fs.renameSync(tmp, file);
    return true;
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    return false;
  }
}

/**
 * Append-only log file with one rotated generation (`<file>.1`). write()
 * never throws: a log problem must never take down the main process.
 */
class RotatingLog {
  constructor(file, opts = {}) {
    this.file = file;
    this.maxBytes = opts.maxBytes ?? LOG_MAX_BYTES;
    this.hardCapBytes = opts.hardCapBytes ?? LOG_HARD_CAP_BYTES;
    this.rotateRetryMs = opts.rotateRetryMs ?? LOG_ROTATE_RETRY_MS;
    this.fd = null;
    this.bytes = 0;
    this.closed = false;
    this.rotationFailing = false;
    this.lastRotateFailAt = 0;
    this.dropped = 0;
    if (opts.rotateOnOpen) {
      try {
        if (fs.existsSync(file) && fs.statSync(file).size > 0) this._moveToBackup();
      } catch {
        /* best effort: keep appending to the old file */
      }
    }
    this._open();
  }

  _open() {
    try {
      this.fd = fs.openSync(this.file, 'a');
      this.bytes = fs.fstatSync(this.fd).size;
    } catch {
      this.fd = null;
    }
  }

  _close() {
    const fd = this.fd;
    this.fd = null;
    if (fd != null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }

  _moveToBackup() {
    try {
      fs.unlinkSync(`${this.file}.1`);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    fs.renameSync(this.file, `${this.file}.1`);
  }

  _note(text) {
    if (this.fd == null) return;
    try {
      const b = Buffer.from(`[${new Date().toISOString()}] [supervisor] ${text}\n`);
      this.bytes += fs.writeSync(this.fd, b, 0, b.length);
    } catch { /* ignore */ }
  }

  _rotate() {
    this._close();
    let error = null;
    try {
      this._moveToBackup();
    } catch (err) {
      error = err;
    }
    this._open();
    if (error) {
      this.lastRotateFailAt = Date.now();
      if (!this.rotationFailing) {
        this.rotationFailing = true;
        this._note(`log rotation failed (${error.code || error.message}); still writing to ${path.basename(this.file)}`);
      }
      return false;
    }
    if (this.rotationFailing) {
      this.rotationFailing = false;
      this._note('log rotation recovered');
    }
    this.lastRotateFailAt = 0;
    return true;
  }

  write(data) {
    if (this.closed) return;
    try {
      if (this.fd == null) this._open();
      if (this.fd == null) {
        this.dropped += 1;
        return;
      }
      const buffer = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
      let offset = 0;
      while (offset < buffer.length) {
        if (this.bytes >= this.maxBytes && Date.now() - this.lastRotateFailAt >= this.rotateRetryMs) {
          this._rotate();
          if (this.fd == null) return;
        }
        if (this.bytes >= this.hardCapBytes) {
          fs.ftruncateSync(this.fd, 0);
          this.bytes = 0;
          this._note('log truncated: it could not be rotated and reached the size cap');
        }
        const room = this.bytes < this.maxBytes ? this.maxBytes - this.bytes : this.hardCapBytes - this.bytes;
        const length = Math.max(1, Math.min(buffer.length - offset, room));
        const written = fs.writeSync(this.fd, buffer, offset, length);
        this.bytes += written;
        offset += written;
      }
    } catch {
      // Disk full, file yanked away, ...: drop this chunk and reopen next time.
      this.dropped += 1;
      this._close();
    }
  }

  end() {
    if (this.closed) return;
    this.closed = true;
    this._close();
  }
}

class Supervisor extends EventEmitter {
  /**
   * @param {object} opts
   * @param {string} opts.logDir
   * @param {string} [opts.runDir]   where services.json (PID backstop) lives
   * @param {string} [opts.dataDir]  where host_services.json (health) lives
   * @param {string[]} [opts.ownedPaths] executables/dirs that belong to this
   *        install; cleanupStale() only kills processes running from these
   * @param {object} [opts.proc]     process helpers (tests inject a fake)
   */
  constructor({ logDir, runDir = null, dataDir = null, ownedPaths = [], proc = procutil, logOptions = {}, timing = {} }) {
    super();
    this.timing = {
      backoffMs: RESTART_BACKOFF_MS,
      backoffMaxMs: RESTART_BACKOFF_MAX_MS,
      healthyMs: HEALTHY_UPTIME_MS,
      failedAfter: FAILED_AFTER_RESTARTS,
      stopTimeoutMs: STOP_TIMEOUT_MS,
      ...timing,
    };
    this.logDir = logDir;
    this.runDir = runDir;
    this.dataDir = dataDir;
    this.ownedPaths = ownedPaths.filter(Boolean);
    this.proc = proc;
    this.logOptions = logOptions;
    this.services = new Map();
    this.shuttingDown = false;
    this._restarting = null;
  }

  /**
   * @param {object} def
   * @param {string} def.name
   * @param {string} def.command       executable to run
   * @param {string[]} def.args
   * @param {string} def.cwd
   * @param {object} def.env
   */
  register(def) {
    this.services.set(def.name, {
      def,
      child: null,
      exited: Promise.resolve(),
      restarts: 0,
      startedAt: 0,
      stopping: false,
      logStream: null,
      logOpened: false,
      restartTimer: null,
      healthyTimer: null,
      state: 'stopped',
      unresponsive: false,
      lastExitCode: null,
      lastExitSignal: null,
      lastExitAt: null,
      failedNotified: false,
    });
  }

  startAll() {
    this.shuttingDown = false;
    for (const name of this.services.keys()) this._start(name);
  }

  _logStreamFor(name) {
    const s = this.services.get(name);
    if (s.logStream) return s.logStream;
    // Rotate the previous run's log once per app launch so a crash loop stays
    // diagnosable but logs don't grow without bound. A restart inside the same
    // launch appends instead, so the restart is visible in one file.
    s.logStream = new RotatingLog(path.join(this.logDir, `${name}.log`), {
      ...this.logOptions,
      rotateOnOpen: !s.logOpened,
    });
    s.logOpened = true;
    return s.logStream;
  }

  _setState(s, state) {
    if (s.state === state) return;
    s.state = state;
    this._writeHealth();
  }

  _start(name) {
    const s = this.services.get(name);
    if (!s || this.shuttingDown) return;
    if (s.restartTimer) {
      clearTimeout(s.restartTimer);
      s.restartTimer = null;
    }
    if (s.child) return; // still running (or still exiting)
    const { def } = s;
    const log = this._logStreamFor(name);

    const stamp = () => new Date().toISOString();
    log.write(`\n[${stamp()}] [supervisor] starting ${def.command} ${(def.args || []).join(' ')}\n`);

    let child;
    try {
      child = spawn(def.command, def.args || [], {
        cwd: def.cwd,
        env: { ...(def.env || process.env), PYTHONUNBUFFERED: '1' },
        // stdin stays an open pipe we never write to: its EOF is how the
        // child notices that we are gone.
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        // Own process group on macOS/Linux so a stop reaches grandchildren.
        detached: !isWin,
      });
    } catch (err) {
      log.write(`[${stamp()}] [supervisor] ${name} failed to spawn: ${err.message}\n`);
      this.emit('service-error', { name, error: err });
      this._scheduleRestart(name, null, null);
      return;
    }

    let resolveExited;
    s.exited = new Promise((r) => { resolveExited = r; });
    s.child = child;
    s.startedAt = Date.now();
    s.stopping = false;
    s.unresponsive = false;

    child.stdout.on('data', (d) => log.write(d));
    child.stderr.on('data', (d) => log.write(d));
    // A child that dies leaves our end of its stdin pipe broken.
    child.stdin.on('error', () => {});

    let finished = false;
    const finish = (code, signal) => {
      if (finished) return;
      finished = true;
      if (s.healthyTimer) {
        clearTimeout(s.healthyTimer);
        s.healthyTimer = null;
      }
      log.write(`[${stamp()}] [supervisor] ${name} exited code=${code} signal=${signal}\n`);
      if (s.child === child) s.child = null;
      s.lastExitCode = code;
      s.lastExitSignal = signal;
      s.lastExitAt = Date.now();
      resolveExited();
      this._writePidFile();
      this.emit('service-exit', { name, pid: child.pid, code, signal, uptimeMs: Date.now() - s.startedAt });

      if (this.shuttingDown) {
        this._setState(s, 'stopped');
        return;
      }
      if (s.stopping) {
        // Stopped by a stopAll() that restartAll() has already followed with
        // startAll(): this straggler was the only thing in the way.
        s.stopping = false;
        this._start(name);
        return;
      }
      this._scheduleRestart(name, code, signal);
    };

    child.on('error', (err) => {
      log.write(`[${stamp()}] [supervisor] ${name} failed to spawn: ${err.message}\n`);
      this.emit('service-error', { name, error: err });
      // A spawn failure produces no 'exit' event.
      if (child.pid == null) finish(null, null);
    });
    child.on('exit', finish);

    if (s.state !== 'failed') this._setState(s, 'running');
    else this._writeHealth();
    s.healthyTimer = setTimeout(() => {
      s.healthyTimer = null;
      if (s.child !== child) return;
      const wasFailed = s.state === 'failed';
      s.restarts = 0;
      s.failedNotified = false;
      this._setState(s, s.unresponsive ? 'unresponsive' : 'running');
      if (wasFailed) this.emit('service-recovered', { name });
    }, this.timing.healthyMs);
    if (s.healthyTimer.unref) s.healthyTimer.unref();

    this._writePidFile();
    this.emit('service-start', { name, pid: child.pid });
  }

  _scheduleRestart(name, code, signal) {
    const s = this.services.get(name);
    const uptime = Date.now() - s.startedAt;
    const t = this.timing;
    if (s.startedAt && uptime > t.healthyMs) s.restarts = 0;
    s.restarts += 1;

    const delay = Math.min(t.backoffMaxMs, t.backoffMs * 2 ** Math.max(0, s.restarts - 1));
    if (s.restarts >= t.failedAfter) {
      this._setState(s, 'failed');
      if (!s.failedNotified) {
        s.failedNotified = true;
        this.emit('service-failed', { name, code, signal, restarts: s.restarts });
      }
    } else {
      this._setState(s, 'backoff');
    }
    this._logStreamFor(name).write(
      `[${new Date().toISOString()}] [supervisor] restarting ${name} in ${delay}ms (attempt ${s.restarts})\n`
    );
    if (s.restartTimer) clearTimeout(s.restartTimer);
    s.restartTimer = setTimeout(() => {
      s.restartTimer = null;
      this._start(name);
    }, delay);
  }

  /** Liveness probes report here; it only changes the reported state. */
  setUnresponsive(name, unresponsive) {
    const s = this.services.get(name);
    if (!s || s.unresponsive === unresponsive) return;
    s.unresponsive = unresponsive;
    if (!s.child) return;
    if (unresponsive) this._setState(s, 'unresponsive');
    else if (s.state === 'unresponsive') this._setState(s, 'running');
  }

  status() {
    const out = {};
    for (const [name, s] of this.services) {
      out[name] = {
        running: !!s.child,
        pid: s.child ? s.child.pid : null,
        restarts: s.restarts,
        state: s.state,
        startedAt: s.child ? s.startedAt : null,
        lastExitCode: s.lastExitCode,
        lastExitSignal: s.lastExitSignal,
        lastExitAt: s.lastExitAt,
      };
    }
    return out;
  }

  _writeHealth() {
    if (!this.dataDir) return;
    atomicWriteJson(path.join(this.dataDir, 'host_services.json'), {
      updated_at: Date.now(),
      services: this.status(),
    });
    this.emit('status', this.status());
  }

  _writePidFile() {
    if (!this.runDir) return;
    const entries = [];
    for (const [name, s] of this.services) {
      if (s.child && s.child.pid) {
        entries.push({ name, pid: s.child.pid, exe: s.def.command, marker: this._marker(s.def), startedAt: s.startedAt });
      }
    }
    atomicWriteJson(path.join(this.runDir, 'services.json'), { owner: process.pid, services: entries });
  }

  // The script a service runs (e.g. pc_daemon.py). Required in the command
  // line of a leftover before we kill it, on top of the install path, so a
  // recycled PID that now belongs to e.g. our own renderer is never hit.
  _marker(def) {
    const args = def.args || [];
    return args.length ? path.basename(String(args[args.length - 1])) : null;
  }

  _isOurs(commandLine, marker) {
    if (!commandLine) return false;
    const norm = (p) => (isWin ? p.toLowerCase().replace(/\//g, '\\') : p);
    const cmd = norm(commandLine);
    if (marker && !cmd.includes(norm(marker))) return false;
    return this.ownedPaths.some((p) => cmd.includes(norm(p)));
  }

  /**
   * Kill services a previous run left behind (crash, force quit). Only PIDs
   * that are alive AND run from this install are touched, so a recycled PID
   * belonging to another program is never killed. Returns the killed PIDs.
   */
  async cleanupStale({ timeoutMs = this.timing.stopTimeoutMs } = {}) {
    if (!this.runDir) return [];
    const file = path.join(this.runDir, 'services.json');
    let recorded;
    try {
      recorded = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return [];
    }
    const markers = new Map();
    for (const e of recorded?.services || []) markers.set(Number(e.pid), e.marker || null);
    const pids = [...markers.keys()]
      .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid && this.proc.pidAlive(pid));
    if (!pids.length) {
      try { fs.unlinkSync(file); } catch { /* ignore */ }
      return [];
    }
    let lines;
    try {
      lines = await this.proc.commandLines(pids);
    } catch {
      lines = new Map();
    }
    const ours = pids.filter((pid) => this._isOurs(lines.get(pid), markers.get(pid)));
    for (const pid of ours) await this.proc.treeKill(pid, { force: true });
    if (ours.length) await this.proc.waitForExit(ours, timeoutMs);
    try { fs.unlinkSync(file); } catch { /* ignore */ }
    return ours;
  }

  async stopAll({ timeoutMs = this.timing.stopTimeoutMs } = {}) {
    this.shuttingDown = true;
    const names = [...this.services.keys()].reverse();
    const waits = [];
    for (const name of names) {
      const s = this.services.get(name);
      if (s.restartTimer) {
        clearTimeout(s.restartTimer);
        s.restartTimer = null;
      }
      if (!s.child) continue;
      s.stopping = true;
      waits.push(s.exited);
      const child = s.child;
      if (isWin) {
        // Graceful on Windows: closing stdin makes the launcher run the
        // service's own shutdown. taskkill without /F does nothing useful
        // for a hidden console process.
        try { child.stdin.end(); } catch { /* ignore */ }
      } else {
        await this.proc.treeKill(child.pid, { force: false });
      }
    }
    const sleep = (ms) => new Promise((r) => { const t = setTimeout(r, ms); if (t.unref) t.unref(); });
    await Promise.race([Promise.all(waits), sleep(timeoutMs)]);
    const stragglers = names.map((n) => this.services.get(n)).filter((s) => s.child);
    for (const s of stragglers) await this.proc.treeKill(s.child.pid, { force: true });
    if (stragglers.length) await Promise.race([Promise.all(stragglers.map((s) => s.exited)), sleep(2000)]);
    for (const name of names) {
      const s = this.services.get(name);
      if (s.logStream) {
        s.logStream.end();
        s.logStream = null;
      }
      if (!s.child) s.state = 'stopped';
    }
    this._writePidFile();
    this._writeHealth();
  }

  /**
   * System shutdown/logout: ask every service to stop and return at once.
   * The OS is about to end the processes anyway; the services' own
   * parent-watch covers whatever is left when we exit.
   */
  signalAll() {
    this.shuttingDown = true;
    for (const s of this.services.values()) {
      if (s.restartTimer) {
        clearTimeout(s.restartTimer);
        s.restartTimer = null;
      }
      if (!s.child) continue;
      s.stopping = true;
      if (isWin) {
        try { s.child.stdin.end(); } catch { /* ignore */ }
      } else {
        this.proc.treeKill(s.child.pid, { force: false });
      }
    }
  }

  /** Stop everything and start it again. A second call while one is in flight is ignored. */
  async restartAll() {
    if (this._restarting) return this._restarting;
    this._restarting = (async () => {
      try {
        await this.stopAll();
        for (const s of this.services.values()) {
          s.restarts = 0;
          s.failedNotified = false;
          s.state = 'stopped';
        }
        this.startAll();
      } finally {
        this._restarting = null;
      }
    })();
    return this._restarting;
  }
}

module.exports = { Supervisor, RotatingLog, FAILED_AFTER_RESTARTS, HEALTHY_UPTIME_MS };
