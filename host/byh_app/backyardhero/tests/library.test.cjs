const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

// Run the Next server modules without a browser, aliases or a live app.
function library(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'byh-library-'));
  const modules = {};
  const load = name => {
    if (/^\.\/.+\.js$/.test(name)) name = '@/util/' + name.slice(2, -3);
    if (!name.startsWith('@/')) return require(name);
    if (modules[name]) return modules[name];
    const file = path.join(__dirname, '../src', name.slice(2) + '.js');
    const { code } = require('next/dist/build/swc').transformSync(fs.readFileSync(file, 'utf8'), {
      filename: file, module: { type: 'commonjs' }, jsc: { target: 'es2022' },
    });
    const exports = {};
    new Function('require', 'exports', code)(load, exports);
    return (modules[name] = exports);
  };
  modules['@/util/paths'] = {
    DB_PATH: path.join(dir, 'db'), SYSTEM_CFG_PATH: path.join(dir, 'config'),
  };
  const sql = load('@/util/sqldb');
  t.after(() => { sql.closeDb(); fs.rmSync(dir, { recursive: true, force: true }); });
  const repo = load('@/data/sqlite/index').createSqliteRepo();
  const db = sql.getDb();
  db.exec("INSERT INTO inventory(name,type,available_ct) VALUES ('A','test',10),('B','test',10)");
  db.prepare("INSERT INTO Show (name,duration,version,runtime_version,display_payload,runtime_payload,authorization_code,protocol) values ('Fixture',0,'1','1',?,'[]','test','test')")
    .run(JSON.stringify([{itemId:1},{itemId:2}]));
  return { dir, sql, repo, db, load, modules };
}

test('archive rolls back on the second inventory write and retry deducts once', async t => {
  const { db, repo } = library(t);
  const counts = () => db.prepare('SELECT available_ct FROM inventory ORDER BY id').pluck().all();
  db.exec("CREATE TRIGGER fail BEFORE UPDATE ON inventory WHEN old.id=2 BEGIN SELECT RAISE(ABORT,'second'); END");
  await assert.rejects(repo.shows.archive(1, true), /second/);
  assert.deepEqual(counts(), [10, 10]);
  assert.equal((await repo.shows.getById(1)).archived_at, null);
  db.exec('DROP TRIGGER fail');
  const first = await repo.shows.archive(1, true);
  assert.equal((await repo.shows.archive(1, true)).archived_at, first.archived_at);
  assert.deepEqual(counts(), [9, 9]);
  const [summary] = await repo.shows.summaries();
  assert.equal(summary.stats.cues, 2);
  assert.equal(summary.display_payload, undefined);
  assert.equal(summary.runtime_payload, undefined);
});

test('3D shot profiles are editable without a video and replacement requires an explicit profile id', async t => {
  const { db, repo, load, modules } = library(t);
  modules['@/data'] = { getRepo: async () => repo };
  modules['@/util/simulation/itemScene'] = await import('../src/util/simulation/itemScene.js');
  const handler = load('@/pages/api/inventory/[id]/firing-profile').default;
  const request = (method, body, id = '1') => handler({ method, body, query: { id } }, {
    status(status) { return { json: data => ({ status, data }) }; },
  });
  const render = { source: 'simulation3d' };
  assert.equal((await request('POST', render, '999')).status, 404);
  assert.equal((await request('POST', render)).status, 400);
  const metadata = JSON.stringify({ simulation3d: { version: 2, timeline: [
    { style: 'salute', colors: ['#abcdef'], at: 0, liftDelay: 1.234 },
  ] } });
  db.prepare("UPDATE inventory SET type='CAKE_350G', metadata=?, duration=12 WHERE id=1").run(metadata);
  const expected = [[0, 1554, '#abcdef']];
  assert.equal((await request('POST', render)).status, 201);
  const { data } = await request('GET');
  assert.deepEqual(data.shot_timestamps, expected);
  assert.equal(data.youtube_link, '');
  const manual = [[500, 1800, '#aabbcc']];
  assert.equal((await request('PATCH', { shot_timestamps: manual })).status, 200);
  assert.equal((await request('POST', render)).status, 409);
  assert.equal((await request('POST', { ...render, replaceId: 'wrong' })).status, 409);
  assert.deepEqual((await request('GET')).data.shot_timestamps, manual);
  db.prepare("UPDATE inventoryFiringProfile SET youtube_link='test-video', youtube_link_start_sec=4").run();
  assert.equal((await request('POST', { ...render, replaceId: data.id })).status, 200);
  const stored = (await request('GET')).data;
  assert.deepEqual(stored.shot_timestamps, expected);
  assert.equal(stored.youtube_link, 'test-video');
  assert.equal(stored.youtube_link_start_sec, 4);
  assert.equal((await repo.firingProfiles.list()).length, 1);
  assert.equal((await repo.inventory.getById(1)).duration, 12);
});

test('import checks schema and restores atomically with an open second connection', async t => {
  const { dir, db, sql } = library(t);
  const file = path.join(dir, 'incoming');
  const invalid = new Database(file);
  invalid.exec('CREATE TABLE inventory(unrelated TEXT)');
  invalid.close();
  assert.throws(() => sql.prepareImport(file), /required/);
  await db.backup(file);
  sql.prepareImport(file);
  const reader = new Database(sql.DB_PATH);
  try {
    const name = () => reader.prepare('SELECT name FROM Show').pluck().get();
    db.exec("UPDATE Show SET name='Changed'");
    db.exec("CREATE TRIGGER fail BEFORE INSERT ON inventory BEGIN SELECT RAISE(ABORT,'reject'); END");
    assert.throws(() => sql.restoreImport(db, file), /reject/);
    assert.equal(name(), 'Changed');
    db.exec('DROP TRIGGER fail');
    sql.restoreImport(db, file);
    assert.equal(name(), 'Fixture');
  } finally { reader.close(); }
});

test('portable backup includes local media and a missing file report, excluding sync credentials', async t => {
  const { dir, db, load, modules } = library(t);
  modules['@/data/blobStore'] = { getBlobStore: () => ({
    openForServe(key) { return key === 'song.mp3' ? { path: path.join(dir, key), size: 4 } : null; },
  }) };
  const { prepareExport, writeLibraryArchive } = load('@/util/libraryArchive');
  db.exec('CREATE TABLE cloud_sync_account(token TEXT)');
  db.prepare('UPDATE Show SET audio_file=?').run(JSON.stringify({ tracks: [{url:'/api/shows/audio/song.mp3'}] }));
  db.exec("UPDATE inventory SET image='/api/inventory/image/missing.png' WHERE id=1");
  fs.writeFileSync(path.join(dir, 'song.mp3'), 'test');
  const snapshot = path.join(dir, 'copy.db');
  await db.backup(snapshot);
  const files = prepareExport(snapshot);
  const output = path.join(dir, 'export.tar');
  await writeLibraryArchive(snapshot, files, fs.createWriteStream(output));
  const entries = {};
  const tar = require('tar-stream').extract();
  tar.on('entry', (header, stream, next) => {
    const chunks = [];
    stream.on('data', data => chunks.push(data));
    stream.on('end', () => { entries[header.name] = Buffer.concat(chunks); next(); });
  });
  await require('node:stream/promises').pipeline(fs.createReadStream(output), tar);
  assert.equal(String(entries['uploads/audio/song.mp3']), 'test');
  assert.deepEqual(JSON.parse(entries['missing-media.json']), ['/api/inventory/image/missing.png']);
  assert.equal(entries['backyardhero.db'].includes('cloud_sync_account'), false);
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name='cloud_sync_account'").get());
});

test('device types and receiver fixtures are stored, restored and cleared', async t => {
  const { sql, repo, db } = library(t);
  const type = { id: 'acme/par', manufacturer: 'Acme', model: 'Par', kind: 'par', modes: [{ name: '3', channels: [], groups: [] }] };
  await repo.dmxTypes.put(type);
  await repo.dmxTypes.put({ ...type, kind: 'other' });
  assert.deepEqual(await repo.dmxTypes.list(), [{ ...type, kind: 'other' }]);

  await repo.receivers.insert({ id: 'RX1', type: 'T' });
  assert.equal((await repo.receivers.getById('RX1')).fixtures, null);
  const fixtures = [{ id: 'f1', name: 'Left', address: 1, type: 'acme/par', mode: '3', uid: null }];
  await repo.receivers.update('RX1', { fixtures });
  await repo.receivers.update('RX1', { label: 'Lights' });
  assert.deepEqual((await repo.receivers.getById('RX1')).fixtures, fixtures);

  const backup = db.name + '.backup';
  await db.backup(backup);
  await repo.receivers.update('RX1', { fixtures: null });
  assert.equal((await repo.receivers.getById('RX1')).fixtures, null);
  await repo.dmxTypes.remove(type.id);
  sql.prepareImport(backup);
  sql.restoreImport(db, backup);
  assert.equal((await repo.dmxTypes.list()).length, 1);
  assert.deepEqual((await repo.receivers.getById('RX1')).fixtures, fixtures);
});
