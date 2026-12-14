// CI is the only writer. Publish immutable objects first, then individual feeds,
// then rebuild both compatibility indexes from the three actual product feeds.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { verifyHost: checkHost, verifyRelease, digest } = require('../../host/byh_app/backyardhero/src/util/firmwareTrust.cjs');
const root = path.resolve(__dirname, '../..');
const env = process.env;
const fw = (env.DOWNLOAD_BASE_URL || 'https://backyard-hero.com/download/firmware').replace(/\/$/, '');
const desk = (env.DESKTOP_BASE_URL || 'https://backyard-hero.com/download/desktop').replace(/\/$/, '');
const targets = ['receiver', 'dongle', 'omni'];
const json = obj => Buffer.from(JSON.stringify(obj, null, 2) + '\n');

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function firmware(product, src, tag, commit, key, pub) {
  const meta = JSON.parse(execFileSync('python3', [path.join(root, 'devices/utils/firmware.py'),
    product, '--metadata', '--tag', tag, '--validate-dir', src]));
  const stem = meta.project + '_v' + meta.version;
  const link = fw + '/' + product + '/' + stem + '.bin';
  const files = {};
  const assets = {};
  for (const suffix of ['.bin', '.bootloader.bin', '.partitions.bin', '.boot_app0.bin']) {
    const name = stem + suffix;
    const file = path.join(src, name);
    const bytes = fs.readFileSync(file);
    check(bytes.length > 0, 'Empty ' + name);
    files[name] = { size: bytes.length, sha256: digest(bytes) };
    assets[name] = file;
  }
  const { version, radios } = meta;
  const payload = JSON.stringify({ ...meta, link, commit, files });
  const privateKey = crypto.createPrivateKey(key);
  check(privateKey.asymmetricKeyType === 'ed25519', 'Expected Ed25519 signing key');
  const signature = crypto.sign(null, Buffer.from(payload), privateKey).toString('base64');
  const latest = { version, link, radios, payload, signature };
  check(verifyRelease(product, latest, fw, pub).full, 'Unexpected bootloader or partition layout');
  return { assets, feeds: { 'latest.json': json(latest) }, latest };
}

function fileHash(file, algorithm = 'sha256', encoding = 'hex') {
  const hash = crypto.createHash(algorithm);
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(1024 * 1024);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null))) hash.update(buf.subarray(0, n));
    return hash.digest(encoding);
  } finally {
    fs.closeSync(fd);
  }
}

function desktop(src, version, commit, image, key, pub) {
  const yaml = require('yaml');
  const assets = {}, feeds = {}, platforms = {}, updates = {};
  check(/^\d+\.\d+\.\d+$/.test(version), 'Invalid host version');
  check(/^[^@\s]+@sha256:[a-f0-9]{64}$/.test(image), 'Missing or invalid host image digest');
  for (const [feed, platform, extensions] of [
    ['latest.yml', 'win-x64', ['.exe']], ['latest-mac.yml', 'mac-arm64', ['.dmg', '.zip']],
  ]) {
    feeds[feed] = fs.readFileSync(path.join(src, feed));
    const doc = yaml.parse(feeds[feed].toString());
    check(doc.version === version && doc.files?.length === extensions.length, 'Incomplete ' + feed);
    const primary = doc.files.find(f => f.url === doc.path);
    check(primary && primary.sha512 === doc.sha512 && primary.url.endsWith(extensions.at(-1)), 'Bad path in ' + feed);
    updates[platform] = { path: doc.path, sha512: doc.sha512,
      files: doc.files.map(({ url, size, sha512 }) => ({ url, size, sha512 })) };
    for (const ext of extensions) {
      const entry = doc.files.find(f => f.url.endsWith(ext));
      const name = decodeURIComponent(entry?.url || '');
      check(name && !/[\\/?#:\x00-\x1f]/.test(name) && path.basename(name) === name && name.includes(version) &&
        (platform !== 'mac-arm64' || name.includes('arm64')), 'Bad installer name ' + name);
      const file = path.join(src, name);
      const size = fs.statSync(file).size;
      check(size > 0 && entry.size === size && fileHash(file, 'sha512', 'base64') === entry.sha512,
        'Installer digest mismatch ' + name);
      assets[name] = file;
      if (fs.existsSync(file + '.blockmap')) assets[name + '.blockmap'] = file + '.blockmap';
      if (ext !== '.zip') platforms[platform] = { file: name, link: desk + '/' + encodeURIComponent(name), size };
    }
  }
  const record = { version, commit, image, platforms, updates };
  const payload = JSON.stringify(record);
  const signature = crypto.sign(null, Buffer.from(payload), crypto.createPrivateKey(key)).toString('base64');
  const latest = { ...record, payload, signature };
  checkHost(latest, pub);
  feeds['manifest.json'] = json(latest);
  return { assets, feeds, latest };
}

async function read(url) {
  const resp = await fetch(url, { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(15000) });
  check(resp.ok, 'Cannot read ' + url + ' HTTP ' + resp.status);
  return resp.json();
}

function send(subdir, entries, immutable) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-'));
  try {
    for (const [name, source] of Object.entries(entries)) {
      const dest = path.join(tmp, subdir, name);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      if (Buffer.isBuffer(source)) fs.writeFileSync(dest, source);
      else fs.copyFileSync(source, dest);
    }
    execFileSync(path.join(__dirname, 'scoped_download_rsync.sh'), [tmp],
      { stdio: 'inherit', env: { ...env, IMMUTABLE: immutable ? '1' : '0' } });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function verifyRemote(base, entries) {
  for (const [name, source] of Object.entries(entries)) {
    const resp = await fetch(base + '/' + encodeURIComponent(name), {
      redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(240000),
    });
    check(resp.ok, 'Missing published file ' + name);
    const hash = crypto.createHash('sha256');
    for await (const bytes of resp.body) hash.update(bytes);
    check(hash.digest('hex') === (Buffer.isBuffer(source) ? digest(source) : fileHash(source)),
      'Public file differs from candidate ' + name);
  }
}

function canAdvance(previous, candidate) {
  const parse = value => {
    check(/^(?:0|[1-9]\d*)(?:\.\d+\.\d+)?$/.test(String(value)), 'Invalid version');
    return String(value).split('.').map(Number);
  };
  const a = parse(previous.version), b = parse(candidate.version);
  check(a.length === b.length, 'Incompatible versions');
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return b[i] > a[i];
  }
  return JSON.stringify(previous) === JSON.stringify(candidate);
}

async function main() {
  const { DEVICE: product, SRC_DIR: src, VERSION: version, GITHUB_SHA: commit, GITHUB_REF_NAME: tag } = env;
  const host = product === 'desktop';
  check(host || targets.includes(product), 'Unknown target');
  check(/^[a-f0-9]{40}$/.test(commit) && fw.startsWith('https://') && desk.startsWith('https://'), 'Bad release environment');
  if (host) check(tag === 'host-' + version, 'Host tag mismatch');
  const key = env.FIRMWARE_SIGNING_KEY;
  delete env.FIRMWARE_SIGNING_KEY;
  check(key, 'Configure FIRMWARE_SIGNING_KEY before publishing');
  const candidate = host ? desktop(src, version, commit, env.HOST_IMAGE_DIGEST, key)
    : firmware(product, src, tag, commit, key);
  const catalog = {};
  for (const name of targets) {
    const current = await read(fw + '/' + name + '/latest.json');
    verifyRelease(name, current, fw);
    catalog[name] = current;
  }
  let app = await read(desk + '/manifest.json');
  checkHost(app);
  check(canAdvance(host ? app : catalog[product], candidate.latest), 'Refusing a downgrade or conflicting version');
  if (host) app = candidate.latest;
  else catalog[product] = candidate.latest;
  if (env.DRY_RUN === '1') return console.log('Validated', product, candidate.latest.version);
  check(env.GITHUB_ACTIONS === 'true' && env.GITHUB_EVENT_NAME === 'push' && env.GITHUB_REF_TYPE === 'tag',
    'Production publication requires a tag workflow');
  const subdir = host ? 'desktop' : 'firmware/' + product;
  const base = host ? desk : fw + '/' + product;
  // Keep the signed record usable for recovery after the next feed change.
  const immutable = { ...candidate.assets, ['release-v' + candidate.latest.version + '.json']: json(candidate.latest) };
  send(subdir, immutable, true);
  await verifyRemote(base, immutable);
  if (host) {
    const [repo, sha] = app.image.split('@');
    const inspect = ref => execFileSync('docker', ['buildx', 'imagetools', 'inspect', ref], { encoding: 'utf8' });
    const info = inspect(app.image);
    check(info.includes('linux/amd64') && info.includes('linux/arm64'), 'Missing image architecture');
    const versionTag = repo + ':v' + version;
    let existing;
    try { existing = inspect(versionTag); } catch (e) {
      if (!/not found|manifest unknown/i.test(String(e.stderr))) throw e;
    }
    check(!existing || existing.includes(sha), 'Existing Docker release differs');
    execFileSync('docker', ['buildx', 'imagetools', 'create', '-t', versionTag, '-t', repo + ':latest', app.image]);
    for (const ref of [versionTag, repo + ':latest']) check(inspect(ref).includes(sha), 'Docker promotion failed');
  }
  send(subdir, candidate.feeds, false);
  await verifyRemote(base, candidate.feeds);
  const index = {}, summary = {host_current_version: app.version};
  for (const [name, entry] of Object.entries(catalog)) {
    index[name] = { version: Number(entry.version), link: entry.link };
    summary[name + '_current_version'] = String(entry.version);
  }
  const indexes = { 'firmware/manifest.json': json(index), 'manifest.json': json(summary) };
  send('', indexes, false);
  await verifyRemote(fw, { 'manifest.json': indexes['firmware/manifest.json'] });
  await verifyRemote(fw.slice(0, fw.lastIndexOf('/')), { 'manifest.json': indexes['manifest.json'] });
}

module.exports = { firmware, desktop, canAdvance, checkHost };
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
