// Desktop main-process helpers that run before the services start:
// base config refresh (T13), version bookkeeping + DB backup (T23), main.log.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { syncBaseConfig } = require('../../../desktop/src/config_sync');
const { prepareUpgrade, writeHostVersion, readHostVersion, compareVersions } = require('../../../desktop/src/upgrade');
const logmod = require('../../../desktop/src/log');

function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'byh-desktop-test-'));
}

function python() {
  for (const bin of ['python3', 'python']) {
    try {
      execFileSync(bin, ['-c', 'import sqlite3']);
      return bin;
    } catch { /* try next */ }
  }
  return null;
}

const BUNDLED = {
  system: { dongle_port: '/dev/tty.usbmodem01', dongle_baud: 115200 },
  protocols: { A: { config: { x: 1 }, caps: ['new'] } },
  types: ['t1', 't2'],
};

test('base config: seeds when missing, leaves an identical copy alone', () => {
  const dir = tmpdir();
  const bundled = path.join(dir, 'bundled.json');
  fs.writeFileSync(bundled, JSON.stringify(BUNDLED));
  const cfg = path.join(dir, 'cfg');
  fs.mkdirSync(cfg);
  try {
    assert.equal(syncBaseConfig(cfg, bundled).action, 'seeded');
    assert.equal(syncBaseConfig(cfg, bundled).action, 'unchanged');
    assert.equal(fs.readdirSync(cfg).length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

test('base config: refresh migrates operator settings and keeps three backups', () => {
  const dir = tmpdir();
  const bundled = path.join(dir, 'bundled.json');
  fs.writeFileSync(bundled, JSON.stringify(BUNDLED));
  const cfg = path.join(dir, 'cfg');
  fs.mkdirSync(cfg);
  const old = {
    system: { dongle_port: 'COM7', dongle_baud: 115200 },
    default_location: { lat: 1, lon: 2 },
    protocols: { A: { config: { x: 9 }, caps: ['old'] } },
    types: ['t1'],
  };
  try {
    fs.writeFileSync(path.join(cfg, 'systemcfg.json'), JSON.stringify(old));
    const r = syncBaseConfig(cfg, bundled, { tag: '0.30.38' });
    assert.equal(r.action, 'refreshed');
    assert.equal(r.migrated, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(cfg, 'systemcfg.json'), 'utf8')), BUNDLED);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(cfg, 'systemcfg.user.json'), 'utf8')), {
      system: old.system,
      default_location: old.default_location,
      protocols: { A: { config: { x: 9 } } },
    });
    assert.ok(fs.existsSync(path.join(cfg, 'systemcfg.json.bak-0.30.38')));

    // An existing user file is never overwritten.
    fs.writeFileSync(path.join(cfg, 'systemcfg.user.json'), '{"system":{"dongle_port":"COM3"}}');
    for (let i = 0; i < 4; i += 1) {
      fs.writeFileSync(path.join(cfg, 'systemcfg.json'), JSON.stringify({ ...old, n: i }));
      const t = new Date(Date.now() + i * 1000);
      for (const f of fs.readdirSync(cfg).filter((f) => f.includes('.bak-'))) fs.utimesSync(path.join(cfg, f), t, t);
      assert.equal(syncBaseConfig(cfg, bundled, { tag: `v${i}` }).migrated, false);
    }
    assert.equal(fs.readFileSync(path.join(cfg, 'systemcfg.user.json'), 'utf8'), '{"system":{"dongle_port":"COM3"}}');
    assert.equal(fs.readdirSync(cfg).filter((f) => f.includes('.bak-')).length, 3);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

test('version compare', () => {
  assert.equal(compareVersions('0.30.40', '0.30.9'), 1);
  assert.equal(compareVersions('0.30.40', '0.30.40'), 0);
  assert.equal(compareVersions('0.29.99', '0.30.0'), -1);
  for (const rc of ['0.30.40.rc.2', '0.30.40-rc.2']) {
    assert.equal(compareVersions(rc, '0.30.40'), -1);
    assert.equal(compareVersions('0.30.40', rc), 1);
    assert.equal(compareVersions(rc, '0.30.39'), 1);
    assert.equal(compareVersions(rc, '0.30.40.rc.10'), -1);
    assert.equal(compareVersions(rc, '0.30.40.rc.2'), 0);
  }
});

test('upgrade: backs up the database once per version change, refuses silently on downgrade', async (t) => {
  const py = python();
  if (!py) {
    t.skip('no python with sqlite3');
    return;
  }
  const dir = tmpdir();
  const db = path.join(dir, 'backyardhero.db');
  execFileSync(py, ['-c', `import sqlite3; c=sqlite3.connect(${JSON.stringify(db)}); c.execute("pragma journal_mode=wal"); c.execute("create table t(x)"); c.execute("insert into t values (42)"); c.commit()`]);
  try {
    writeHostVersion(dir, '0.30.39', null);
    const r = await prepareUpgrade({ dataDir: dir, version: '0.30.40', pythonBin: py });
    assert.equal(r.previous, '0.30.39');
    assert.ok(r.backup && path.basename(r.backup).startsWith('backyardhero.db.preupdate-0.30.39-'));
    const rows = execFileSync(py, ['-c', `import sqlite3; print(sqlite3.connect(${JSON.stringify(r.backup)}).execute("select x from t").fetchone()[0])`]);
    assert.equal(String(rows).trim(), '42');
    writeHostVersion(dir, '0.30.40', '0.30.39');
    assert.equal((await prepareUpgrade({ dataDir: dir, version: '0.30.40', pythonBin: py })).backup, null);
    assert.equal(readHostVersion(dir).previous, '0.30.39');

    const down = await prepareUpgrade({ dataDir: dir, version: '0.30.1', pythonBin: py });
    assert.equal(down.downgrade, true);
    assert.equal(down.backup, null);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

test('upgrade: backup failure is reported to the startup caller', async () => {
  const dir = tmpdir();
  fs.writeFileSync(path.join(dir, 'backyardhero.db'), 'not a database');
  try {
    const r = await prepareUpgrade({ dataDir: dir, version: '1.0.0', pythonBin: path.join(dir, 'no-such-python') });
    assert.ok(r.error);
    assert.equal(r.backup, null);
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.includes('preupdate')), []);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

test('main.log buffers lines logged before init', () => {
  const dir = tmpdir();
  try {
    logmod.logger.info('early line');
    logmod.init(dir);
    logmod.logger.child('[updater]').warn('later', 3);
    logmod.close();
    const text = fs.readFileSync(path.join(dir, 'main.log'), 'utf8');
    assert.match(text, /Z INFO  early line\n/);
    assert.match(text, /Z WARN  \[updater\] later 3\n/);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

const { cleanPythonEnv } = require('../../../desktop/src/pyenv');
const { writeManifest, checkBundle, MANIFEST } = require('../../../desktop/src/bundlecheck');
const { isBrokenPython } = require('../../../desktop/src/upgrade');

test('python env: drops the user\'s own Python settings, whatever their case', () => {
  const env = cleanPythonEnv({ PATH: '/bin', PYTHONHOME: '/x', PythonPath: '/y', BYH_DATA_DIR: '/d' });
  assert.equal(env.PATH, '/bin');
  assert.equal(env.BYH_DATA_DIR, '/d');
  assert.equal(env.PYTHONHOME, undefined);
  assert.equal(env.PythonPath, undefined);
  assert.equal(env.PYTHONNOUSERSITE, '1');
});

test('upgrade: a PYTHONPATH on the machine cannot break the backup', async (t) => {
  const py = python();
  if (!py) {
    t.skip('no python with sqlite3');
    return;
  }
  const dir = tmpdir();
  const saved = process.env.PYTHONPATH;
  try {
    // A foreign sqlite3 that fails exactly like the reported error.
    fs.writeFileSync(path.join(dir, 'sqlite3.py'), 'raise ModuleNotFoundError("No module named \'sqlite3\'")');
    execFileSync(py, ['-c', `import sqlite3; sqlite3.connect(${JSON.stringify(path.join(dir, 'backyardhero.db'))}).execute("create table t(x)")`]);
    process.env.PYTHONPATH = dir;
    const r = await prepareUpgrade({ dataDir: dir, version: '1.0.0', pythonBin: py });
    assert.equal(r.error, null);
    assert.ok(r.backup);
  } finally {
    if (saved === undefined) delete process.env.PYTHONPATH;
    else process.env.PYTHONPATH = saved;
    fs.rmSync(dir, { recursive: true });
  }
});

test('install check: finds missing files and a missing list', async () => {
  const dir = tmpdir();
  const lib = path.join(dir, 'python', 'Lib');
  fs.mkdirSync(path.join(lib, 'sqlite3'), { recursive: true });
  fs.writeFileSync(path.join(lib, 'os.py'), 'x');
  fs.writeFileSync(path.join(lib, 'sqlite3', '__init__.py'), 'x');
  try {
    assert.equal((await checkBundle(dir)).ok, false);
    assert.equal(writeManifest(dir), 2);
    assert.deepEqual(await checkBundle(dir), { ok: true, total: 2, bad: [] });
    // Written again over an existing list: the list never lists itself.
    assert.equal(writeManifest(dir), 2);
    fs.rmSync(path.join(lib, 'sqlite3'), { recursive: true });
    assert.deepEqual(await checkBundle(dir), { ok: false, total: 2, bad: ['python/Lib/sqlite3/__init__.py'] });
    fs.rmSync(path.join(dir, MANIFEST));
    assert.deepEqual((await checkBundle(dir)).bad, [MANIFEST]);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

test('upgrade: tells a broken Python from a failed backup', () => {
  assert.equal(isBrokenPython("ModuleNotFoundError: No module named 'sqlite3'"), true);
  assert.equal(isBrokenPython('spawn C:\\x\\python.exe ENOENT'), true);
  assert.equal(isBrokenPython('sqlite3.OperationalError: database or disk is full'), false);
  assert.equal(isBrokenPython('sqlite3.DatabaseError: file is not a database'), false);
});
