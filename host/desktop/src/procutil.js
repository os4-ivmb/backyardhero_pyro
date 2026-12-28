'use strict';

/**
 * Small process helpers for the supervisor: is a PID alive, what is it
 * running, and kill a service together with its children.
 *
 * Everything here is best-effort and bounded by a timeout. A failed lookup
 * means "unknown", and callers must treat unknown as "not ours".
 */

const net = require('net');
const path = require('path');
const { execFile } = require('child_process');

const isWin = process.platform === 'win32';
const LOOKUP_TIMEOUT_MS = 5000;

function run(cmd, args, timeout = LOOKUP_TIMEOUT_MS) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      resolve(err ? null : String(stdout || ''));
    });
  });
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

// Launch diagnostics need only the parent's image name. Command lines can
// contain paths, credentials and the user's prompt.
async function windowsImageName(pid) {
  if (!isWin || !Number.isSafeInteger(pid) || pid <= 0 || !process.env.SystemRoot) return null;
  const tasklist = path.join(process.env.SystemRoot, 'System32', 'tasklist.exe');
  const row = await run(tasklist, ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH']);
  return row?.trim().match(/^"([^"\\/\r\n]+\.exe)",/i)?.[1] || null;
}

/**
 * Map pid -> full command line (macOS/Linux) or executable path + command
 * line (Windows). PIDs that could not be looked up are absent.
 */
async function commandLines(pids) {
  const out = new Map();
  const list = pids.filter((p) => Number.isInteger(p) && p > 0);
  if (!list.length) return out;
  if (isWin) {
    const filter = list.map((p) => `ProcessId=${p}`).join(' OR ');
    const ps =
      `Get-CimInstance Win32_Process -Filter '${filter}' | ` +
      'ForEach-Object { "$($_.ProcessId)`t$($_.ExecutablePath) $($_.CommandLine)" }';
    const stdout = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps]);
    for (const line of (stdout || '').split(/\r?\n/)) {
      const tab = line.indexOf('\t');
      if (tab > 0) out.set(Number(line.slice(0, tab)), line.slice(tab + 1));
    }
    return out;
  }
  const stdout = await run('ps', ['-o', 'pid=,args=', '-p', list.join(',')]);
  for (const line of (stdout || '').split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(.*)$/);
    if (m) out.set(Number(m[1]), m[2]);
  }
  return out;
}

/**
 * Kill a service and everything it started. On Windows this is
 * `taskkill /T` (the only way to reach grandchildren); elsewhere the service
 * leads its own process group, so signal the group, falling back to the PID.
 */
function treeKill(pid, { force = false } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve();
  if (isWin) {
    const args = ['/PID', String(pid), '/T'];
    if (force) args.push('/F');
    return run('taskkill', args, 10000).then(() => {});
  }
  const sig = force ? 'SIGKILL' : 'SIGTERM';
  try {
    process.kill(-pid, sig);
  } catch {
    try { process.kill(pid, sig); } catch { /* already gone */ }
  }
  return Promise.resolve();
}

async function waitForExit(pids, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let alive = pids.filter(pidAlive);
  while (alive.length && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
    alive = alive.filter(pidAlive);
  }
  return alive;
}

/** Resolve true if host:port can be bound right now (and release it). */
function portFree(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', () => resolve(false));
    srv.listen({ port, host, exclusive: true }, () => srv.close(() => resolve(true)));
  });
}

/** Best-effort description of who is listening on a TCP port, or null. */
async function portOwner(port) {
  if (isWin) {
    const ps =
      `$c = Get-NetTCPConnection -LocalPort ${Number(port)} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1; ` +
      'if ($c) { $p = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue; "$($c.OwningProcess) $($p.Path)" }';
    const stdout = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps]);
    return (stdout || '').trim() || null;
  }
  const stdout = await run('lsof', ['-nP', `-iTCP:${Number(port)}`, '-sTCP:LISTEN']);
  const line = (stdout || '').split('\n')[1];
  if (!line) return null;
  const [command, pid] = line.trim().split(/\s+/);
  return `${command} (pid ${pid})`;
}

module.exports = { pidAlive, windowsImageName, commandLines, treeKill, waitForExit, portFree, portOwner };
