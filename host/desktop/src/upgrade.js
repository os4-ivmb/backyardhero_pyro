'use strict';

/**
 * Version bookkeeping across updates (T23).
 *
 * <dataDir>/host_version.json records which app version last ran against
 * this data directory. When a different version starts, the database is
 * backed up before any service (and so any migration) runs.
 */

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { cleanPythonEnv } = require('./pyenv');

const KEEP_PREUPDATE = 3;
const BACKUP_TIMEOUT_MS = 60 * 1000;

const BACKUP_SNIPPET = [
  'import sqlite3, sys',
  'src = sqlite3.connect(sys.argv[1])',
  'dst = sqlite3.connect(sys.argv[2])',
  'src.backup(dst)',
  'if dst.execute("PRAGMA integrity_check").fetchone()[0] != "ok": raise RuntimeError("Backup integrity check failed")',
  'dst.close()',
  'src.close()',
].join('\n');

/**
 * Compare dotted versions; returns -1, 0 or 1. Non-numeric parts compare as 0.
 * Release candidates (0.44.4.rc.1 or 0.44.4-rc.1) come before 0.44.4.
 */
function compareVersions(a, b) {
  const [coreA, rcA] = String(a || '').split(/[.-]rc\./);
  const [coreB, rcB] = String(b || '').split(/[.-]rc\./);
  const pa = coreA.split(/[.+-]/).map((x) => parseInt(x, 10) || 0);
  const pb = coreB.split(/[.+-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  const ra = rcA === undefined ? Infinity : parseInt(rcA, 10) || 0;
  const rb = rcB === undefined ? Infinity : parseInt(rcB, 10) || 0;
  if (ra !== rb) return ra > rb ? 1 : -1;
  return 0;
}

function readHostVersion(dataDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dataDir, 'host_version.json'), 'utf8'));
  } catch {
    return null;
  }
}

function writeHostVersion(dataDir, version, previous) {
  const file = path.join(dataDir, 'host_version.json');
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify({ version, updated_at: Date.now(), previous: previous || null }, null, 2));
    fs.renameSync(tmp, file);
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

function pruneBackups(dataDir, keep = KEEP_PREUPDATE) {
  const backups = fs
    .readdirSync(dataDir)
    .filter((f) => f.startsWith('backyardhero.db.preupdate-'))
    .map((f) => ({ f, t: fs.statSync(path.join(dataDir, f)).mtimeMs }))
    .sort((a, b) => b.t - a.t);
  for (const { f } of backups.slice(keep)) {
    try { fs.unlinkSync(path.join(dataDir, f)); } catch { /* ignore */ }
  }
}

function backupDatabase(pythonBin, src, dst, timeoutMs = BACKUP_TIMEOUT_MS) {
  return new Promise((resolve) => {
    execFile(pythonBin, ['-c', BACKUP_SNIPPET, src, dst], { timeout: timeoutMs, windowsHide: true, env: cleanPythonEnv() }, (err, _out, stderr) => {
      if (err) {
        try { fs.unlinkSync(dst); } catch { /* ignore */ }
        resolve({ ok: false, error: (stderr && String(stderr).trim()) || err.message });
      } else {
        resolve({ ok: true });
      }
    });
  });
}

/** True when the backup failed because the bundled Python itself is broken or missing. */
function isBrokenPython(error) {
  return /ModuleNotFoundError|ImportError|ENOENT|init_fs_encoding|python\d+\.dll/i.test(String(error || ''));
}

/**
 * Inspect host_version.json and back up the DB if the version changed.
 * Returns { previous, current, downgrade, backup, error }. Never throws.
 * The caller decides what to do about a downgrade, then calls
 * writeHostVersion() once it goes ahead.
 */
async function prepareUpgrade({ dataDir, version, pythonBin, log = () => {} }) {
  const stored = readHostVersion(dataDir);
  const previous = stored?.version || null;
  const db = path.join(dataDir, 'backyardhero.db');
  const result = { previous, current: version, downgrade: false, backup: null, error: null };
  if (previous && compareVersions(previous, version) > 0) {
    result.downgrade = true;
    log(`upgrade: data was last used by v${previous}, this is v${version} (older)`);
    return result;
  }
  if (previous === version) return result;
  if (!fs.existsSync(db)) return result;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dst = path.join(dataDir, `backyardhero.db.preupdate-${previous || 'unknown'}-${stamp}`);
  log(`upgrade: v${previous || 'unknown'} -> v${version}; backing up the database`);
  const r = await backupDatabase(pythonBin, db, dst);
  if (r.ok) {
    result.backup = dst;
    try { pruneBackups(dataDir); } catch { /* ignore */ }
    log(`upgrade: database backed up to ${path.basename(dst)}`);
  } else {
    result.error = r.error;
    log(`upgrade: database backup FAILED (${r.error})`);
  }
  return result;
}

module.exports = { prepareUpgrade, writeHostVersion, readHostVersion, compareVersions, backupDatabase, isBrokenPython };
