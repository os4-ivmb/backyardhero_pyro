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

// Older signed releases used one version and commit for both installers.
function previousInstaller(record, platform, extensions) {
  const installer = record.platforms[platform];
  const { version = record.version, commit = record.commit } = installer;
  check(/^\d+\.\d+\.\d+$/.test(version) && /^[a-f0-9]{40}$/.test(commit) &&
    installer.file?.includes(version) && installer.file.endsWith(extensions[0]) &&
    record.updates[platform]?.files?.length === extensions.length,
    'Incomplete previous installer record');
  check(version === record.version ? commit === record.commit :
    platform === 'mac-arm64' && canAdvance({ version }, { version: record.version }),
    'Inconsistent previous installer version or commit');
  return { ...installer, version, commit };
}

// Keep the last signed Mac installer available until this exact host
// release gets a Mac build.
function desktop(src, version, commit, image, key, pub, stage = 'both', previous) {
  const yaml = require('yaml');
  const assets = {}, feeds = {}, platforms = {}, updates = {};
  check(/^\d+\.\d+\.\d+$/.test(version), 'Invalid host version');
  check(/^[a-f0-9]{40}$/.test(commit), 'Invalid host commit');
  check(/^[^@\s]+@sha256:[a-f0-9]{64}$/.test(image), 'Missing or invalid host image digest');
  check(['windows', 'macos', 'both'].includes(stage), 'Unknown desktop platform');
  if (stage !== 'both') {
    checkHost(previous, pub);
    check(previous.signature && previous.updates, 'Cannot carry forward unsigned installers');
    if (stage === 'macos' || previous.version === version) {
      check(previous.version === version && previous.commit === commit && previous.image === image,
        'This build does not match the live Windows and Docker release');
    } else {
      check(canAdvance(previous, { version }), 'Refusing a host downgrade');
    }
  }
  for (const [target, feed, platform, extensions] of [
    ['windows', 'latest.yml', 'win-x64', ['.exe']], ['macos', 'latest-mac.yml', 'mac-arm64', ['.dmg', '.zip']],
  ]) {
    const prior = stage === 'both' ? null : previousInstaller(previous, platform, extensions);
    if (prior && target !== stage) {
      platforms[platform] = prior;
      updates[platform] = previous.updates[platform];
      continue;
    }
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
      if (ext !== '.zip') platforms[platform] = { file: name, link: desk + '/' + encodeURIComponent(name), size,
        version, commit };
    }
    if (prior) {
      if (prior.version === version) {
        check(prior.commit === commit && prior.link === platforms[platform].link &&
          prior.size === platforms[platform].size && prior.file === platforms[platform].file &&
          JSON.stringify(previous.updates[platform]) === JSON.stringify(updates[platform]),
          'Conflicting installer for an already published version');
      } else {
        check(canAdvance({ version: prior.version }, { version }), 'Refusing an installer downgrade');
      }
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
  if (!Object.keys(entries).length) return;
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

// Cloudflare sometimes refuses one runner while serving everyone else. Retry,
// then log what identifies the refusal in Cloudflare's security events.
async function fetchPublic(url, name, delays) {
  for (let attempt = 0; ; attempt++) {
    const resp = await fetch(url, {
      redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(240000),
    });
    if (resp.status === 200) return resp;
    const refused = [403, 429].includes(resp.status) || resp.status >= 500;
    const info = ['server', 'cf-ray', 'cf-mitigated'].filter(h => resp.headers.get(h))
      .map(h => ' ' + h + '=' + resp.headers.get(h)).join('');
    const message = 'Cannot verify ' + name + ' HTTP ' + resp.status + info;
    await resp.body?.cancel();
    check(refused, message);
    check(attempt < delays.length, message + '. If the link works in a browser, re-run the failed job to get another runner.');
    console.log(message + '. Trying again.');
    await new Promise(resolve => setTimeout(resolve, delays[attempt]));
  }
}

async function verifyRemote(base, entries, delays = [5000, 15000, 30000]) {
  for (const [name, source] of Object.entries(entries)) {
    const resp = await fetchPublic(base + '/' + encodeURIComponent(name), name, delays);
    const hash = crypto.createHash('sha256');
    for await (const bytes of resp.body) hash.update(bytes);
    check(hash.digest('hex') === (Buffer.isBuffer(source) ? digest(source) : fileHash(source)),
      'Public file differs from candidate ' + name);
  }
}

function releaseStorage(env) {
  const mode = env.DOWNLOAD_STORAGE || 'ssh';
  if (mode === 'ssh') return { mode };
  check(mode === 'mirror' || mode === 'r2', 'Invalid DOWNLOAD_STORAGE');
  const { openBucket, syncAsset } = require('./r2.cjs');
  const bucket = openBucket(env);
  return { mode, upload: (key, file) => syncAsset(bucket, key, file) };
}

// Only versioned binaries move to R2. The SSH origin continues to serve signed
// recovery records, feeds and indexes. Verify the customer URL in every mode.
async function publishImmutable(storage, subdir, base, assets, snapshot, copy = send, verify = verifyRemote) {
  if (storage.mode !== 'ssh') {
    check(new URL(base).pathname === '/download/' + subdir, 'Unexpected R2 public path ' + base);
    for (const [name, file] of Object.entries(assets)) {
      await storage.upload('download/' + subdir + '/' + name, file);
    }
  }
  const immutable = { ...assets, ...snapshot };
  copy(subdir, storage.mode === 'r2' ? snapshot : immutable, true);
  await verify(base, immutable);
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
  const storage = env.DRY_RUN === '1' ? null : releaseStorage(env);
  // Do not pass bucket credentials to Python, Docker or rsync.
  delete env.R2_ACCESS_KEY_ID;
  delete env.R2_SECRET_ACCESS_KEY;
  const stage = env.DESKTOP_PLATFORM;
  if (host) check(stage === 'windows' || stage === 'macos', 'Missing desktop platform');
  let app = await read(desk + '/manifest.json');
  checkHost(app);
  const candidate = host ? desktop(src, version, commit, env.HOST_IMAGE_DIGEST, key, undefined, stage, app)
    : firmware(product, src, tag, commit, key);
  if (host && stage === 'windows' && app.version === version &&
      app.platforms['mac-arm64'].version === version) {
    // Replaying the Windows job after Mac caught up must never replace
    // the original immutable, Windows-first snapshot.
    console.log('Both platforms already published for', version);
    return;
  }
  const catalog = {};
  const macOnly = host && stage === 'macos';
  if (!macOnly) {
    for (const name of targets) {
      const current = await read(fw + '/' + name + '/latest.json');
      verifyRelease(name, current, fw);
      catalog[name] = current;
    }
  }
  if (host) app = candidate.latest;
  else {
    check(canAdvance(catalog[product], candidate.latest), 'Refusing a downgrade or conflicting version');
    catalog[product] = candidate.latest;
  }
  if (env.DRY_RUN === '1') return console.log('Validated', product, candidate.latest.version);
  check(env.GITHUB_ACTIONS === 'true' && env.GITHUB_EVENT_NAME === 'push' && env.GITHUB_REF_TYPE === 'tag',
    'Production publication requires a tag workflow');
  const subdir = host ? 'desktop' : 'firmware/' + product;
  const base = host ? desk : fw + '/' + product;
  // Keep the signed record usable for recovery after the next feed change.
  const suffix = host && stage === 'windows' ? '-windows' : '';
  const snapshot = { ['release-v' + candidate.latest.version + suffix + '.json']: json(candidate.latest) };
  await publishImmutable(storage, subdir, base, candidate.assets, snapshot);
  if (host && !macOnly) {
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
  if (macOnly) return;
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

module.exports = {
  firmware, desktop, canAdvance, checkHost, releaseStorage, publishImmutable, verifyRemote, read, fileHash,
};
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
