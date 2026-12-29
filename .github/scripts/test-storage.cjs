const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { buffer } = require('node:stream/consumers');
const { releaseStorage, publishImmutable, verifyRemote } = require('./promote.cjs');
const { openBucket, syncAsset, isAsset } = require('./r2.cjs');
const { inventory } = require('./migrate-downloads.cjs');

const env = {
  R2_ACCOUNT_ID: 'a'.repeat(32), R2_BUCKET: 'byh-test',
  R2_ACCESS_KEY_ID: 'example', R2_SECRET_ACCESS_KEY: 'example',
};
const exe = 'Backyard Hero Setup 1.2.3.exe';
const key = 'download/desktop/' + exe;
const base = 'https://backyard-hero.com/download/';
const snapshot = { 'release-v1.2.3.json': Buffer.from('signed') };
const body = Buffer.from('installer');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'byh-storage-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, exe);
  fs.writeFileSync(file, body);
  return { root, file };
}

// Exercise the real SDK serializer and signing path. No requests leave the test.
function bucket(t, handle) {
  const r2 = openBucket(env);
  t.mock.method(r2.client.config.requestHandler, 'handle', async req => {
    assert.equal(req.hostname, env.R2_ACCOUNT_ID + '.r2.cloudflarestorage.com');
    assert.equal(req.path, '/byh-test/download/desktop/' + encodeURIComponent(exe));
    assert.match(req.headers.authorization, /\/auto\/s3\/aws4_request/);
    const [statusCode, data = ''] = await handle(req);
    return { response: { statusCode, headers: {}, body: Readable.from([Buffer.from(data)]) } };
  });
  return r2;
}

test('R2 writes once, reads back bytes and retries without overwriting', async t => {
  const { file } = fixture(t);
  let stored;
  const calls = [];
  const r2 = bucket(t, async req => {
    calls.push(req.method);
    if (req.method === 'GET') return stored ? [200, stored] : [404, '<Error><Code>NoSuchKey</Code></Error>'];
    assert.equal(req.method, 'PUT');
    assert.equal(req.headers['if-none-match'], '*');
    assert.equal(req.headers['content-type'], 'application/octet-stream');
    assert.match(req.headers['cache-control'], /immutable/);
    stored = await buffer(req.body);
    assert.deepEqual(stored, body);
    return [200];
  });
  await syncAsset(r2, key, file);
  await syncAsset(r2, key, file);
  stored = Buffer.from('different');
  await assert.rejects(syncAsset(r2, key, file), /bytes differ/);
  assert.deepEqual(calls, ['GET', 'PUT', 'GET', 'GET', 'GET']);
});

test('a racing writer cannot cause a different installer to be accepted', async t => {
  const { file } = fixture(t);
  let written = false;
  const r2 = bucket(t, async req => {
    if (req.method === 'GET') return written ? [200, 'wrong'] : [404, '<Error><Code>NoSuchKey</Code></Error>'];
    await buffer(req.body);
    written = true;
    return [412, '<Error><Code>PreconditionFailed</Code></Error>'];
  });
  await assert.rejects(syncAsset(r2, key, file), /bytes differ/);
});

test('read-only verification and access errors never trigger a PUT', async t => {
  const { file } = fixture(t);
  let denied = false;
  const r2 = bucket(t, req => {
    assert.equal(req.method, 'GET');
    return denied ? [403, '<Error><Code>AccessDenied</Code></Error>'] :
      [404, '<Error><Code>NoSuchKey</Code></Error>'];
  });
  await assert.rejects(syncAsset(r2, key, file, true), { name: 'NoSuchKey' });
  denied = true;
  await assert.rejects(syncAsset(r2, key, file), { name: 'AccessDenied' });
});

test('R2 config must be complete and scoped to Cloudflare', () => {
  assert.equal(releaseStorage({}).mode, 'ssh');
  assert.throws(() => releaseStorage({ DOWNLOAD_STORAGE: 'R22' }), /DOWNLOAD_STORAGE/);
  for (const mode of ['r2', 'mirror']) {
    for (const name of Object.keys(env)) {
      assert.throws(() => releaseStorage({ ...env, DOWNLOAD_STORAGE: mode, [name]: '' }), new RegExp(name));
    }
  }
  assert.throws(() => openBucket({ ...env, R2_ACCOUNT_ID: 'host.example/' }), /R2_ACCOUNT_ID/);
  assert.throws(() => openBucket({ ...env, R2_BUCKET: '../other' }), /R2_BUCKET/);
});

const assets = {
  desktop: [exe, exe + '.blockmap', 'Hero-1.2.3-arm64.dmg', 'Hero-1.2.3-arm64-mac.zip'],
};
for (const [product, stem] of Object.entries({ receiver: 'os4_receiver', dongle: 'os4_dongle', omni: 'byh_omni' })) {
  assets['firmware/' + product] = ['', '.bootloader', '.boot_app0', '.partitions'].map(s => stem + '_v50' + s + '.bin');
}

test('desktop and every firmware set use the same public paths through migration', async () => {
  for (const [dir, filenames] of Object.entries(assets)) {
    const files = Object.fromEntries(filenames.map(name => [name, 'src/' + name]));
    for (const mode of ['ssh', 'mirror', 'r2']) {
      const calls = [];
      const storage = { mode, upload: async (key, file) => calls.push([key, file]) };
      await publishImmutable(storage, dir, base + dir, files, snapshot,
        (...args) => calls.push(['ssh', ...args]), async (...args) => calls.push(['verify', ...args]));
      const all = { ...files, ...snapshot };
      assert.deepEqual(calls, [
        ...(mode === 'ssh' ? [] : filenames.map(name => ['download/' + dir + '/' + name, files[name]])),
        ['ssh', dir, mode === 'r2' ? snapshot : all, true],
        ['verify', base + dir, all],
      ]);
    }
  }
});

test('failed uploads and bad paths halt promotion before SSH publication', async () => {
  const storage = { mode: 'r2', upload: async () => { throw Error('blocked'); } };
  const publish = url => publishImmutable(storage, 'desktop', url, { [exe]: 'file' }, snapshot, assert.fail, assert.fail);
  await assert.rejects(publish(base + 'desktop'), /blocked/);
  await assert.rejects(publish(base + 'elsewhere'), /Unexpected R2 public path/);
});

test('public verification checks exact encoded paths and rejects partial or corrupt responses', async t => {
  const { file } = fixture(t);
  let response;
  t.mock.method(global, 'fetch', async (url, options) => {
    assert.equal(url, base + 'desktop/' + encodeURIComponent(exe));
    assert.equal(options.redirect, 'error');
    return response;
  });
  const verify = () => verifyRemote(base + 'desktop', { [exe]: file });
  response = new Response(body, { status: 206 });
  await assert.rejects(verify(), /206/);
  response = new Response('corrupt');
  await assert.rejects(verify(), /differs/);
  response = new Response(body);
  await verify();
});

test('public verification retries a refused request and still fails if it never clears', async t => {
  const { file } = fixture(t);
  let statuses, calls;
  t.mock.method(global, 'fetch', async () => {
    const status = statuses[calls++] ?? 403;
    return new Response(status === 200 ? body : 'refused', { status, headers: { 'cf-ray': 'abc-YUL' } });
  });
  const verify = (...sequence) => {
    [statuses, calls] = [sequence, 0];
    return verifyRemote(base + 'desktop', { [exe]: file }, [0, 0]);
  };
  await verify(403, 503, 200);
  assert.equal(calls, 3);
  await assert.rejects(verify(), /HTTP 403 cf-ray=abc-YUL.*re-run/);
  assert.equal(calls, 3);
  await assert.rejects(verify(404), /HTTP 404/);
  assert.equal(calls, 1);
});

test('migration selects binaries only, excludes unrelated paths and rejects symlinks', t => {
  const { root } = fixture(t);
  const expected = [];
  for (const [dir, names] of Object.entries(assets)) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
    for (const name of names) {
      expected.push('download/' + dir + '/' + name);
      fs.writeFileSync(path.join(root, dir, name), body);
    }
    fs.writeFileSync(path.join(root, dir, 'latest.json'), '{}');
  }
  for (const other of ['desktop/manifest.json', 'desktop/latest-mac.yml', 'firmware/up.apk', 'firmware/omni/latest.bin',
    'firmware/receiver/../private.bin', 'desktop/.secret.zip', 'other/file.exe']) {
    assert.equal(isAsset('download/' + other), false);
  }
  assert.deepEqual(inventory(root).map(x => x.key).sort(), expected.sort());
  fs.symlinkSync(exe, path.join(root, 'desktop', 'link.exe'));
  assert.throws(() => inventory(root), /Invalid release file/);
});

test('only the promotion steps receive bucket credentials and both run the storage checks', () => {
  const yaml = require('yaml');
  for (const file of ['release-firmware.yml', 'publish-desktop.yml']) {
    const wf = yaml.parse(fs.readFileSync(path.join(__dirname, '../workflows', file), 'utf8'));
    const { steps } = wf.jobs.publish;
    assert.match(wf.jobs.publish.if, /github.event_name == 'push'/);
    assert.ok(steps.some(s => s.run?.startsWith('npm ci --prefix .github/scripts')));
    assert.ok(steps.some(s => /npm test|test-storage.cjs/.test(s.run)));
    const last = steps.at(-1);
    for (const name of ['DOWNLOAD_STORAGE', ...Object.keys(env)]) {
      assert.equal(last.env[name], '${{ secrets.' + name + ' }}');
    }
    for (const job of Object.values(wf.jobs)) {
      // A job that calls a reusable workflow has no steps; it must not be handed the keys either.
      if (!job.steps) {
        assert.ok(job.uses);
        assert.notEqual(job.secrets, 'inherit');
        assert.doesNotMatch(JSON.stringify(job), /secrets\.(R2_|DOWNLOAD_STORAGE)/);
        continue;
      }
      for (const step of job.steps) {
        if (step !== last) assert.doesNotMatch(JSON.stringify(step), /secrets\.(R2_|DOWNLOAD_STORAGE)/);
      }
    }
  }
});

test('current-release copy verifies desktop and firmware hashes before uploading', async t => {
  const { root } = fixture(t);
  const { checkCurrent, downloadCurrent } = require('./migrate-downloads.cjs');
  const crypto = require('node:crypto');
  const current = new Map();
  for (const [dir, filenames] of Object.entries(assets)) {
    const info = { size: body.length };
    if (dir === 'desktop') info.sha512 = crypto.createHash('sha512').update(body).digest('base64');
    else info.sha256 = crypto.createHash('sha256').update(body).digest('hex');
    for (const name of filenames.filter(name => !name.endsWith('.blockmap'))) {
      current.set('download/' + dir + '/' + name, { dir, name, info });
    }
  }
  t.mock.method(global, 'fetch', async (url, options) => {
    assert.equal(options.redirect, 'error');
    assert.ok(url.startsWith(base) && !url.includes(' '));
    if (url.endsWith('.zip.blockmap')) return new Response(null, { status: 404 });
    return new Response(body);
  });
  await downloadCurrent(root, current);
  const entries = inventory(root);
  assert.equal(entries.length, current.size + 2);
  checkCurrent(entries, current);
  assert.throws(() => checkCurrent(entries.filter(item => item.key !== key), current), /incorrect/);
  for (const entry of entries.filter(item => !item.key.endsWith('.blockmap'))) {
    fs.writeFileSync(entry.file, 'corrupted');
    assert.throws(() => checkCurrent(entries, current), /incorrect/);
    fs.writeFileSync(entry.file, body);
  }
});

test('the manual migration accepts only signed records and has no publishing or SSH keys', async () => {
  const { currentAssets } = require('./migrate-downloads.cjs');
  const yaml = require('yaml');
  const file = path.join(__dirname, '../workflows/mirror-current-downloads.yml');
  const workflow = yaml.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(workflow.on, 'workflow_dispatch');
  assert.match(workflow.jobs.mirror.if, /refs\/heads\/main/);
  assert.doesNotMatch(JSON.stringify(workflow), /FIRMWARE_SIGNING_KEY|DOWNLOAD_DEPLOY|DOCKERHUB/);
  const copy = workflow.jobs.mirror.steps.at(-1);
  for (const name of Object.keys(env)) {
    assert.equal(copy.env[name], '${{ secrets.' + name + ' }}');
  }
  const crypto = require('node:crypto');
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const sign = fields => {
    const payload = JSON.stringify(fields);
    return { ...fields, payload, signature: crypto.sign(null, Buffer.from(payload), privateKey).toString('base64') };
  };
  const manifest = sign({
    version: '1.2.3',
    platforms: { 'win-x64': { link: 'win' }, 'mac-arm64': { link: 'mac' } },
    updates: {
      'win-x64': { files: [{ url: encodeURIComponent(exe), size: 1 }] },
      'mac-arm64': { files: [{ url: 'Hero.dmg', size: 2 }, { url: 'Hero.zip', size: 3 }] },
    },
  });
  const feeds = new Map([[base + 'desktop/manifest.json', manifest]]);
  for (const [product, project] of Object.entries({ receiver: 'os4_receiver', dongle: 'os4_dongle', omni: 'byh_omni' })) {
    const dir = base + 'firmware/' + product + '/';
    const stem = project + '_v50';
    const files = { [stem + '.bin']: { size: 112, sha256: '0'.repeat(64) } };
    for (const [suffix, info] of Object.entries(require('../../host/byh_app/backyardhero/src/util/firmwareTrust.cjs').layout)) {
      files[stem + '.' + suffix + '.bin'] = info;
    }
    feeds.set(dir + 'latest.json', sign({
      version: '50', product, project, files, link: dir + stem + '.bin', commit: 'a'.repeat(40),
      radios: product === 'omni' ? ['nrf24', 'sx1280'] : ['nrf24'],
    }));
  }
  const load = () => currentAssets(url => feeds.get(url), publicKey);
  const verified = await load();
  assert.equal(verified.size, 15);
  assert.ok(verified.has(key));
  feeds.get(base + 'firmware/omni/latest.json').signature = 'wrong';
  await assert.rejects(load(), /signature/);
  manifest.signature = 'wrong';
  await assert.rejects(load(), /signature/);
});
