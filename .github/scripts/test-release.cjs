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
}

function testDesktop() {
  const version = '1.2.3';
  const build = (image = 'os4ivmb/backyardhero@sha256:' + '1'.repeat(64)) =>
    desktop(tmp, version, commit, image, key, pub);
  for (const invalid of ['', 'os4ivmb/backyardhero@', 'os4ivmb/backyardhero:latest']) {
    assert.throws(() => build(invalid), /host image digest/);
  }
  const fixture = (name, extensions) => {
    const files = extensions.map(ext => {
      const url = 'Backyard Hero-' + version + '-arm64.' + ext;
      const data = Buffer.from(url);
      fs.writeFileSync(path.join(tmp, url), data);
      return { url, size: data.length, sha512: crypto.createHash('sha512').update(data).digest('base64') };
    });
    fs.writeFileSync(path.join(tmp, name), JSON.stringify({ version, files, path: files.at(-1).url, sha512: files.at(-1).sha512 }));
  };
  fixture('latest.yml', ['exe']);
  assert.throws(build);
  fixture('latest-mac.yml', ['dmg', 'zip']);
  const { latest, assets } = build();
  checkHost(latest, pub);
  const { updatePage } = require('./update-installer-wiki.cjs');
  const page = 'Intro\n<!-- desktop-installers:start -->\nold links\n<!-- desktop-installers:end -->\nNotes';
  const sync = (text, record = latest, sha = commit, v = version) =>
    updatePage(text, record, v, sha, 'https://backyard-hero.com/download/desktop', pub);
  const updated = sync(page);
  for (const { link } of Object.values(latest.platforms)) assert.ok(updated.includes('](' + link + ')'));
  assert.ok(updated.startsWith('Intro\n') && updated.endsWith('\nNotes') && !updated.includes('old links'));
  assert.equal(sync(updated), updated);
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
