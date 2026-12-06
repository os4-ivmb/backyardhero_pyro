const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Supervisor } = require('../../../desktop/src/supervisor');

test('desktop logs rotate while services remain running', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'byh-log-test-'));
  const supervisor = new Supervisor({ logDir: directory });
  supervisor.register({ name: 'daemon' });
  const log = supervisor._logStreamFor('daemon');
  try {
    log.write(Buffer.alloc(10 * 1024 * 1024, 'a'));
    log.write('after rotation');
    assert.equal(fs.statSync(path.join(directory, 'daemon.log.1')).size, 10 * 1024 * 1024);
    assert.equal(fs.readFileSync(path.join(directory, 'daemon.log'), 'utf8'), 'after rotation');
    log.write(Buffer.alloc(10 * 1024 * 1024, 'b'));
    assert.ok(fs.statSync(path.join(directory, 'daemon.log')).size <= 10 * 1024 * 1024);
    assert.equal(fs.readdirSync(directory).length, 2);
  } finally {
    log.end();
    fs.rmSync(directory, { recursive: true });
  }
});

const { RotatingLog } = require('../../../desktop/src/supervisor');

function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'byh-sup-test-'));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(check, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await sleep(25);
  }
  return check();
}

test('log keeps writing while rotation fails, then rotates', (t) => {
  const directory = tmpdir();
  const realRename = fs.renameSync;
  let failures = 0;
  t.mock.method(fs, 'renameSync', (...args) => {
    if (failures < 3) {
      failures += 1;
      const err = new Error('locked');
      err.code = 'EPERM';
      throw err;
    }
    return realRename(...args);
  });
  const file = path.join(directory, 'daemon.log');
  const log = new RotatingLog(file, { maxBytes: 10 * 1024 * 1024, rotateRetryMs: 0 });
  try {
    for (let i = 0; i < 25; i += 1) log.write(Buffer.alloc(1024 * 1024, 'a'));
    assert.equal(failures, 3);
    assert.ok(fs.existsSync(`${file}.1`), 'rotation succeeded once the lock cleared');
    const current = fs.readFileSync(file, 'utf8');
    assert.ok(current.length > 0 && current.length <= 10 * 1024 * 1024 + 200);
    assert.match(fs.readFileSync(`${file}.1`, 'utf8') + current, /log rotation (failed|recovered)/);
  } finally {
    log.end();
    fs.rmSync(directory, { recursive: true });
  }
});

test('a failed write is dropped without throwing; end() is idempotent', (t) => {
  const directory = tmpdir();
  const realWrite = fs.writeSync;
  let thrown = false;
  t.mock.method(fs, 'writeSync', (...args) => {
    if (!thrown) {
      thrown = true;
      const err = new Error('disk full');
      err.code = 'ENOSPC';
      throw err;
    }
    return realWrite(...args);
  });
  const file = path.join(directory, 'app.log');
  const log = new RotatingLog(file);
  try {
    assert.doesNotThrow(() => log.write('lost'));
    log.write('kept');
    assert.equal(fs.readFileSync(file, 'utf8'), 'kept');
  } finally {
    log.end();
    assert.doesNotThrow(() => log.end());
    fs.rmSync(directory, { recursive: true });
  }
});

test('restartAll reopens the log and keeps one child', async () => {
  const directory = tmpdir();
  const supervisor = new Supervisor({ logDir: directory, runDir: directory, dataDir: directory });
  supervisor.register({
    name: 'ticker',
    command: process.execPath,
    args: ['-e', "setInterval(() => console.log('x'), 50)"],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  try {
    supervisor.startAll();
    const log = path.join(directory, 'ticker.log');
    assert.ok(await until(() => fs.readFileSync(log, 'utf8').includes('x\n')));
    const first = supervisor.status().ticker.pid;
    await Promise.all([supervisor.restartAll(), supervisor.restartAll()]);
    const text = () => fs.readFileSync(log, 'utf8');
    assert.ok(await until(() => text().split('starting').length === 3 && /starting[^]*starting[^]*x\n/.test(text())));
    const st = supervisor.status().ticker;
    assert.ok(st.running && st.pid !== first);
    const recorded = JSON.parse(fs.readFileSync(path.join(directory, 'services.json'), 'utf8'));
    assert.deepEqual(recorded.services.map((s) => s.pid), [st.pid]);
    const health = JSON.parse(fs.readFileSync(path.join(directory, 'host_services.json'), 'utf8'));
    assert.equal(health.services.ticker.state, 'running');
  } finally {
    await supervisor.stopAll();
    fs.rmSync(directory, { recursive: true });
  }
});

test('crash loop goes backoff -> failed, notifies once, restartAll leaves one child', async () => {
  const directory = tmpdir();
  const supervisor = new Supervisor({
    logDir: directory,
    dataDir: directory,
    timing: { backoffMs: 10, backoffMaxMs: 20, failedAfter: 3 },
  });
  supervisor.register({
    name: 'crasher',
    command: process.execPath,
    args: ['-e', 'process.exit(3)'],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  const states = [];
  const failed = [];
  supervisor.on('status', (s) => states.push(s.crasher.state));
  supervisor.on('service-failed', (e) => failed.push(e));
  try {
    supervisor.startAll();
    assert.ok(await until(() => supervisor.status().crasher.restarts >= 5));
    assert.ok(states.indexOf('backoff') >= 0 && states.indexOf('backoff') < states.indexOf('failed'));
    assert.equal(failed.length, 1);
    assert.equal(supervisor.status().crasher.lastExitCode, 3);
    let live = supervisor.status().crasher.running ? 1 : 0;
    let maxLive = live;
    let starts = 0;
    supervisor.on('service-start', () => { starts += 1; live += 1; maxLive = Math.max(maxLive, live); });
    supervisor.on('service-exit', () => { live -= 1; });
    await Promise.all([supervisor.restartAll(), supervisor.restartAll()]);
    await sleep(150);
    assert.ok(starts > 0);
    assert.ok(maxLive <= 1, 'never two copies at once');
  } finally {
    await supervisor.stopAll();
    fs.rmSync(directory, { recursive: true });
  }
});

test('a service that stays up recovers from failed to running', async () => {
  const directory = tmpdir();
  const supervisor = new Supervisor({
    logDir: directory,
    dataDir: directory,
    timing: { backoffMs: 10, backoffMaxMs: 10, failedAfter: 2, healthyMs: 300 },
  });
  const flag = path.join(directory, 'count');
  fs.writeFileSync(flag, '0');
  // Crashes on its first three runs, then stays up.
  const script = `const fs=require('fs');const n=+fs.readFileSync(${JSON.stringify(flag)},'utf8');` +
    `fs.writeFileSync(${JSON.stringify(flag)},String(n+1));if(n<3)process.exit(1);setInterval(()=>{},1000)`;
  supervisor.register({ name: 'flaky', command: process.execPath, args: ['-e', script], env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
  const recovered = [];
  supervisor.on('service-recovered', (e) => recovered.push(e));
  try {
    supervisor.startAll();
    assert.ok(await until(() => supervisor.status().flaky.state === 'failed'));
    assert.ok(await until(() => recovered.length === 1));
    assert.equal(supervisor.status().flaky.state, 'running');
    assert.equal(supervisor.status().flaky.restarts, 0);
  } finally {
    await supervisor.stopAll();
    fs.rmSync(directory, { recursive: true });
  }
});

test('stopAll returns as soon as services exit', async () => {
  const directory = tmpdir();
  const supervisor = new Supervisor({ logDir: directory });
  supervisor.register({
    name: 'idle',
    command: process.execPath,
    args: ['-e', 'setInterval(() => {}, 1000)'],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  try {
    supervisor.startAll();
    await sleep(200);
    const started = Date.now();
    await supervisor.stopAll();
    assert.ok(Date.now() - started < 2000, `stop took ${Date.now() - started}ms`);
    assert.equal(supervisor.status().idle.running, false);
  } finally {
    fs.rmSync(directory, { recursive: true });
  }
});

test('cleanupStale kills only leftovers that run from this install', async () => {
  const directory = tmpdir();
  fs.writeFileSync(path.join(directory, 'services.json'), JSON.stringify({
    services: [
      { name: 'daemon', pid: 1111 },
      { name: 'ws', pid: 2222 },
      { name: 'bridge', pid: 3333 },
    ],
  }));
  const killed = [];
  const proc = {
    pidAlive: (pid) => pid !== 3333,
    commandLines: async () => new Map([
      [1111, '/Applications/Backyard Hero.app/Contents/Resources/python/bin/python3 byh_launch.py pc_daemon.py'],
      [2222, '/usr/bin/vim notes.txt'], // PID recycled by an unrelated program
    ]),
    treeKill: async (pid) => { killed.push(pid); },
    waitForExit: async () => [],
  };
  const supervisor = new Supervisor({
    logDir: directory,
    runDir: directory,
    ownedPaths: ['/Applications/Backyard Hero.app/Contents/Resources'],
    proc,
  });
  try {
    assert.deepEqual(await supervisor.cleanupStale(), [1111]);
    assert.deepEqual(killed, [1111]);
    assert.ok(!fs.existsSync(path.join(directory, 'services.json')));
  } finally {
    fs.rmSync(directory, { recursive: true });
  }
});

test('cleanupStale leaves everything alone when the lookup fails', async () => {
  const directory = tmpdir();
  fs.writeFileSync(path.join(directory, 'services.json'), JSON.stringify({ services: [{ name: 'daemon', pid: 1111 }] }));
  const killed = [];
  const supervisor = new Supervisor({
    logDir: directory,
    runDir: directory,
    ownedPaths: ['/x'],
    proc: {
      pidAlive: () => true,
      commandLines: async () => { throw new Error('ps failed'); },
      treeKill: async (pid) => { killed.push(pid); },
      waitForExit: async () => [],
    },
  });
  try {
    assert.deepEqual(await supervisor.cleanupStale(), []);
    assert.deepEqual(killed, []);
  } finally {
    fs.rmSync(directory, { recursive: true });
  }
});

test('cleanupStale requires the recorded script in the command line', async () => {
  const directory = tmpdir();
  fs.writeFileSync(path.join(directory, 'services.json'), JSON.stringify({
    services: [
      { name: 'app', pid: 4444, marker: 'next_launch.js' },
      { name: 'daemon', pid: 5555, marker: 'pc_daemon.py' },
    ],
  }));
  const killed = [];
  const exe = 'C:\\Program Files\\Backyard Hero\\Backyard Hero.exe';
  const supervisor = new Supervisor({
    logDir: directory,
    runDir: directory,
    ownedPaths: [exe],
    proc: {
      pidAlive: () => true,
      commandLines: async () => new Map([
        // Same executable, but this PID is now one of our renderer processes.
        [4444, `${exe} --type=renderer`],
        [5555, `${exe} launcher/byh_launch.py pc_daemon.py`],
      ]),
      treeKill: async (pid) => { killed.push(pid); },
      waitForExit: async () => [],
    },
  });
  try {
    assert.deepEqual(await supervisor.cleanupStale(), [5555]);
    assert.deepEqual(killed, [5555]);
  } finally {
    fs.rmSync(directory, { recursive: true });
  }
});
