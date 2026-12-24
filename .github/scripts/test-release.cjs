// Exercise the same code and candidate files as the promotion job, with an
// ephemeral keypair and no network, credentials or publication.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { firmware, desktop, canAdvance, checkHost } = require('./promote.cjs');
const trust = require('../../host/byh_app/backyardhero/src/util/firmwareTrust.cjs');

const tmp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'test-promotion-'));
const pair = crypto.generateKeyPairSync('ed25519');
const key = pair.privateKey.export({ type: 'pkcs8', format: 'pem' });
const pub = pair.publicKey.export({ type: 'spki', format: 'pem' });
const commit = 'c'.repeat(40);
const product = process.argv[2];
const base = 'https://backyard-hero.com/download/firmware';

function checkPi(latest, src) {
  execFileSync('python3', ['-B', '-c', [
    'import json, sys, pathlib, release, flash_release',
    'feed, key, product, src, tmp = json.load(sys.stdin)',
    'def read(url, limit):',
    '    if url.endswith(".json"): return json.dumps(feed).encode()',
    '    return (pathlib.Path(src) / pathlib.Path(url).name).read_bytes()',
    'release.read = read',
    'if product == "desktop": release.host_release(key)',
    'else:',
    '    dest = pathlib.Path(tmp) / "package"',
    '    release.firmware_release(product, dest, key)',
    '    image, version = flash_release.select_app(product, dest)',
    '    assert flash_release.select_app(product, dest, image)[1] == version == int(feed["version"])',
  ].join('\n')], {
    cwd: path.join(__dirname, '../../devices/utils'),
    input: JSON.stringify([latest, pub, product, src, tmp]),
  });
}

async function testFirmware() {
  const { checkImage } = await import('../../host/byh_app/backyardhero/src/util/firmwareImage.js');
  const meta = JSON.parse(execFileSync('python3', ['devices/utils/firmware.py', product, '--metadata']));
  const src = path.resolve(process.argv[3] || 'devices/' + meta.project + '/bin');
  const { assets, latest } = firmware(product, src, meta.tag, commit, key, pub);
  assert.equal(Object.keys(assets).length, 4);
  const record = trust.verifyRelease(product, latest, base, pub);
  const image = fs.readFileSync(assets[path.basename(latest.link)]);
  const check = (b, radio = 0) => checkImage(b, product, radio, record);
  assert.equal(check(image).version, Number(meta.version));
  if (product === 'omni') {
    assert.equal(check(image, 1).version, Number(meta.version));
    assert.deepEqual(trust.bootApp0(), fs.readFileSync(assets[path.basename(latest.link).replace('.bin', '.boot_app0.bin')]));
  } else assert.throws(() => check(image, 1));
  assert.throws(() => checkImage(image, product === 'omni' ? 'receiver' : 'omni', 0));
  assert.throws(() => trust.verifyRelease(product, { ...latest, payload: latest.payload + ' ' }, base, pub));
  assert.throws(() => trust.verifyRelease(product, { ...latest, link: latest.link + '.bad' }, base, pub));
  assert.throws(() => trust.verifyRelease(product, latest, base, ''));
  image[512] ^= 1;
  assert.throws(() => check(image), /digest/);
  assert.throws(() => checkImage(image, product, 0), /checksum/);
  checkPi(latest, src);
  testFirmwareWiki(latest, meta);
}

// The wiki block lists this candidate next to the other two products' legacy
// (unsigned, pinned) feeds, and refuses anything the host would refuse.
function testFirmwareWiki(latest, meta) {
  const { updatePage } = require('./update-firmware-wiki.cjs');
  const legacy = { receiver: 'os4_receiver', dongle: 'os4_dongle', omni: 'byh_omni' };
  const feeds = Object.fromEntries(Object.entries(legacy).map(([id, project]) => {
    const v = String(trust.legacy[id][0]);
    return [id, { version: v, link: base + '/' + id + '/' + project + '_v' + v + '.bin' }];
  }));
  feeds[product] = latest;
  const page = 'Intro\n<!-- firmware-downloads:start -->\nold table\n<!-- firmware-downloads:end -->\nNotes';
  const repo = 'os4-ivmb/backyardhero_pyro';
  const dates = { [meta.tag]: '2026-12-17' };
  const sync = (text, f = feeds, extra = {}) => updatePage(text, f, { base, publicKey: pub, repo, dates, ...extra });
  const { page: updated, summary } = sync(page);
  assert.ok(updated.startsWith('Intro\n') && updated.endsWith('\nNotes') && !updated.includes('old table'));
  assert.ok(summary.includes(product + ' v' + meta.version));
  for (const kind of ['', '.bootloader', '.partitions', '.boot_app0']) {
    const name = meta.project + '_v' + meta.version + kind + '.bin';
    assert.ok(updated.includes('](' + base + '/' + product + '/' + name + ')'), name);
  }
  assert.ok(updated.includes('| 2026-12-17 |') && updated.includes(', released 2026-12-17'));
  assert.ok(updated.includes('/tree/' + meta.tag + ')'));
  assert.equal(sync(updated).page, updated);
  // Per-version notes link only when the wiki page exists.
  const notes = { receiver: 'Firmware-Receiver-v', dongle: 'Firmware-Dongle-v' }[product];
  if (notes) {
    assert.ok(!updated.includes('(' + notes + meta.version + ')'));
    assert.ok(sync(page, feeds, { pages: new Set([notes + meta.version]) }).page
      .includes('[Release notes](' + notes + meta.version + ')'));
  }
  assert.throws(() => sync('unmarked'), /downloads block/);
  assert.throws(() => sync(page + page), /downloads block/);
  assert.throws(() => sync(page, { ...feeds, [product]: { ...latest, signature: '' } }), /signature/);
  assert.throws(() => sync(page, feeds, { dates: { [meta.tag]: 'yesterday' } }), /release date/);
  assert.throws(() => sync(page, feeds, { repo: 'bad repo' }), /owner/);
}

function testDesktopWorkflow() {
  const yaml = require('yaml');
  const file = path.join(__dirname, '../workflows/build-host-image.yml');
  const { jobs } = yaml.parse(fs.readFileSync(file, 'utf8'));
  // A queued Mac runner must never be a prerequisite of the initial release.
  const prerequisites = name => {
    const needs = [jobs[name].needs ?? []].flat();
    return new Set(needs.flatMap(job => [job, ...prerequisites(job)]));
  };
  assert.deepEqual(prerequisites('publish'), new Set(['build', 'windows']));
  assert.deepEqual(prerequisites('publish-mac'), new Set(['build', 'windows', 'publish', 'macos']));
  assert.equal(jobs.windows.with.platform, 'windows');
  assert.equal(jobs.macos.with.platform, 'macos');
  assert.equal(jobs.publish.with.platform, 'windows');
  assert.equal(jobs['publish-mac'].with.platform, 'macos');
}

function testDesktop() {
  testDesktopWorkflow();
  const version = '1.2.3';
  const build = (image = 'os4ivmb/backyardhero@sha256:' + '1'.repeat(64)) =>
    desktop(tmp, version, commit, image, key, pub);
  for (const invalid of ['', 'os4ivmb/backyardhero@', 'os4ivmb/backyardhero:latest']) {
    assert.throws(() => build(invalid), /host image digest/);
  }
  const fixture = (name, extensions, v = version) => {
    const files = extensions.map(ext => {
      const url = ext === 'exe' ? 'Backyard Hero Setup ' + v + '.exe' : 'Backyard Hero-' + v + '-arm64.' + ext;
      const data = Buffer.from(url);
      fs.writeFileSync(path.join(tmp, url), data);
      return { url, size: data.length, sha512: crypto.createHash('sha512').update(data).digest('base64') };
    });
    fs.writeFileSync(path.join(tmp, name), JSON.stringify({ version: v, files, path: files.at(-1).url, sha512: files.at(-1).sha512 }));
  };
  fixture('latest.yml', ['exe']);
  assert.throws(build);
  fixture('latest-mac.yml', ['dmg', 'zip']);
  const { latest, assets } = build();
  checkHost(latest, pub);
  const { updatePage } = require('./update-installer-wiki.cjs');
  const page = 'Intro\n<!-- desktop-installers:start -->\nold links\n<!-- desktop-installers:end -->\nNotes';
  const first = new Date('2026-12-17T23:45:51Z');
  const windowsTime = new Date('2026-12-18T04:05:00Z');
  const macTime = new Date('2026-12-18T06:30:00Z');
  const sync = (text, record = latest, sha = commit, v = version, now = first) =>
    updatePage(text, record, v, sha, 'https://backyard-hero.com/download/desktop', pub, now);
  const win = 'win-x64', mac = 'mac-arm64';
  function checkWiki(text, record, macStamp, winStamp) {
    const checksums = [];
    for (const [platform, stamp] of [[mac, macStamp], [win, winStamp]]) {
      const { link, file } = record.platforms[platform];
      assert.ok(text.includes('](' + link + ') | ' + stamp + ' |'));
      // Each fixture's bytes are its filename. Only the two linked files belong here.
      checksums.push(crypto.createHash('sha512').update(file).digest('hex'));
    }
    assert.deepEqual(text.match(/^[a-f0-9]{128}$/gm), checksums);
  }
  const updated = sync(page);
  assert.ok(updated.includes('Released (UTC)') && updated.includes('SHA-512'));
  checkWiki(updated, latest, '2026-12-17 23:45', '2026-12-17 23:45');
  assert.ok(updated.startsWith('Intro\n') && updated.endsWith('\nNotes') && !updated.includes('old links'));
  assert.equal(sync(updated, latest, commit, version, windowsTime), updated);
  assert.throws(() => sync('unmarked'), /installer block/);
  assert.throws(() => sync(page + page), /installer block/);
  assert.throws(() => sync(page, latest, 'd'.repeat(40)), /does not match/);
  assert.throws(() => sync(page, latest, commit, '1.2.2'), /does not match/);
  assert.throws(() => sync(page, { ...latest, signature: '' }), /signature/);
  const { checkUpdate, installationResult } = require('../../host/desktop/src/release.js');
  for (const [platform, feed] of Object.entries(latest.updates)) {
    const info = { version, ...feed };
    assert.equal(checkUpdate(latest, info, platform, pub), latest.platforms[platform].link);
    assert.throws(() => checkUpdate(latest, { ...info, version: '9.9.9' }, platform, pub));
    assert.throws(() => checkUpdate(latest, { ...info, files: [] }, platform, pub));
  }
  const previous = { pending_version: version };
  assert.ok(installationResult(previous, version, true).verified);
  assert.ok(!installationResult(previous, version, false).verified);
  assert.ok(!installationResult(previous, '0.4.0', true).verified);
  checkPi(latest, tmp);
  assert.throws(() => checkHost({ ...latest, image: 'other' }, pub));
  fs.appendFileSync(Object.values(assets)[0], 'bad');
  assert.throws(build, /digest/);

  // Start with the original shared-version record and no Mac build.
  const sign = fields => {
    const payload = JSON.stringify(fields);
    return { ...fields, payload, signature: crypto.sign(null, Buffer.from(payload), pair.privateKey).toString('base64') };
  };
  const old = JSON.parse(latest.payload);
  for (const entry of Object.values(old.platforms)) {
    delete entry.version;
    delete entry.commit;
  }
  const legacy = sign(old);
  const badHash = JSON.parse(latest.payload);
  badHash.updates[win].files[0].sha512 = 'invalid';
  assert.throws(() => sync(page, sign(badHash)), /installer checksum/);
  const missingDmg = JSON.parse(latest.payload);
  missingDmg.updates[mac].files = missingDmg.updates[mac].files.filter(f => f.url.endsWith('.zip'));
  assert.throws(() => sync(page, sign(missingDmg)), /installer checksum/);
  const next = '1.2.4', sha = 'a'.repeat(40), image = 'os4ivmb/backyardhero@sha256:' + '2'.repeat(64);
  const promote = (stage, current, v = next, revision = sha, digest = image) =>
    desktop(tmp, v, revision, digest, key, pub, stage, current);
  const info = (release, platform) => ({ version: release.platforms[platform].version ?? release.version,
    ...release.updates[platform] });
  assert.equal(checkUpdate(legacy, info(legacy, mac), mac, pub), old.platforms[mac].link);
  fs.unlinkSync(path.join(tmp, 'latest-mac.yml'));
  fixture('latest.yml', ['exe'], next);
  const windows = promote('windows', legacy);
  const mixed = windows.latest;
  assert.deepEqual(Object.keys(windows.feeds), ['latest.yml', 'manifest.json']);
  assert.deepEqual(Object.keys(windows.assets), [mixed.platforms[win].file]);
  assert.deepEqual(mixed.platforms[mac], { ...old.platforms[mac], version, commit });
  assert.deepEqual(mixed.updates[mac], old.updates[mac]);
  assert.equal(mixed.version, next);
  assert.equal(mixed.image, image);
  assert.equal(mixed.platforms[win].commit, sha);
  assert.equal(checkUpdate(mixed, info(legacy, mac), mac, pub), old.platforms[mac].link);
  assert.equal(checkUpdate(mixed, info(mixed, win), win, pub), mixed.platforms[win].link);
  assert.throws(() => checkUpdate(mixed, { ...info(legacy, mac), version: next }, mac, pub));
  assert.throws(() => checkUpdate(mixed, info(legacy, win), win, pub));
  const mixedPage = sync(updated, mixed, sha, next, windowsTime);
  assert.ok(mixedPage.includes(version + ' for Mac') && mixedPage.includes('Setup ' + next));
  checkWiki(mixedPage, mixed, '2026-12-17 23:45', '2026-12-18 04:05');
  // A carried-over Mac build may predate timestamped wiki entries.
  checkWiki(sync(page, mixed, sha, next, windowsTime), mixed, '—', '2026-12-18 04:05');
  checkPi(mixed, tmp);
  assert.deepEqual(promote('windows', mixed).latest, mixed);
  assert.throws(() => promote('windows', { ...legacy, signature: 'invalid' }), /signature/);
  assert.throws(() => promote('windows', mixed, version), /downgrade/);
  assert.throws(() => promote('macos', legacy), /does not match/);
  assert.throws(() => promote('macos', mixed, next, commit), /does not match/);
  assert.throws(() => promote('macos', mixed, next, sha, old.image), /does not match/);

  // Even a newly signed feed cannot replace an existing version's bytes.
  const conflict = JSON.parse(mixed.payload);
  conflict.updates[win].files[0].sha512 = 'different';
  assert.throws(() => promote('windows', sign(conflict)), /Conflicting installer/);
  const invalid = JSON.parse(mixed.payload);
  invalid.platforms[mac].commit = sha;
  invalid.platforms[mac].version = '1.2.5';
  invalid.platforms[mac].file = invalid.platforms[mac].file.replace(version, '1.2.5');
  assert.throws(() => promote('windows', sign(invalid)), /Inconsistent/);

  fixture('latest.yml', ['exe'], '1.2.5');
  const newer = promote('windows', mixed, '1.2.5', 'b'.repeat(40)).latest;
  assert.deepEqual(newer.platforms[mac], mixed.platforms[mac]);
  assert.throws(() => promote('macos', newer), /does not match/);

  // Catch-up consumes only the Mac artifact and preserves Windows/Docker.
  fs.unlinkSync(path.join(tmp, 'latest.yml'));
  fixture('latest-mac.yml', ['dmg', 'zip'], next);
  const caughtUp = promote('macos', mixed);
  const current = caughtUp.latest;
  assert.deepEqual(Object.keys(caughtUp.feeds), ['latest-mac.yml', 'manifest.json']);
  assert.deepEqual(Object.keys(caughtUp.assets).map(name => path.extname(name)), ['.dmg', '.zip']);
  assert.deepEqual(current.platforms[win], mixed.platforms[win]);
  assert.deepEqual(current.updates[win], mixed.updates[win]);
  assert.equal(current.image, mixed.image);
  assert.equal(current.platforms[mac].version, next);
  assert.equal(current.platforms[mac].commit, sha);
  assert.equal(checkUpdate(current, info(current, mac), mac, pub), current.platforms[mac].link);
  assert.throws(() => checkUpdate(current, info(legacy, mac), mac, pub));
  const currentPage = sync(mixedPage, current, sha, next, macTime);
  assert.ok(currentPage.includes(next + ' for Mac'));
  checkWiki(currentPage, current, '2026-12-18 06:30', '2026-12-18 04:05');
  assert.deepEqual(promote('macos', current).latest, current);
  checkPi(current, tmp);
}

(async () => {
  try {
    assert.ok(canAdvance({ version: '39' }, { version: '40' }));
    assert.ok(canAdvance({ version: '1.2.9' }, { version: '1.2.10' }));
    assert.ok(canAdvance({ version: '49' }, { version: '49' }));
    assert.ok(!canAdvance({ version: '49' }, { version: '49', link: 'new' }));
    assert.ok(!canAdvance({ version: '49' }, { version: '48' }));
    if (product === 'desktop') testDesktop();
    else await testFirmware();
    console.log('Release checks passed for', product);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})().catch(e => { console.error(e); process.exitCode = 1; });
