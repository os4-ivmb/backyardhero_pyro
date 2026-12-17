// Copy the signed live set, or run against the production download tree.
// Never modify the source or replace an object already in the bucket.
const fs = require('node:fs');
const os = require('node:os');
const { pipeline } = require('node:stream/promises');
const path = require('node:path');
const { isAsset, openBucket, syncAsset } = require('./r2.cjs');
const { checkHost, read, fileHash, verifyRemote } = require('./promote.cjs');
const { verifyRelease } = require('../../host/byh_app/backyardhero/src/util/firmwareTrust.cjs');

const dirs = ['desktop', 'firmware/receiver', 'firmware/dongle', 'firmware/omni'];
const base = 'https://backyard-hero.com/download/';

function inventory(root) {
  if (!fs.lstatSync(path.join(root, 'firmware')).isDirectory()) throw Error('Expected a firmware directory');
  const files = [];
  for (const dir of dirs) {
    const directory = path.join(root, dir);
    if (!fs.lstatSync(directory).isDirectory()) throw Error('Expected a directory at ' + directory);
    const before = files.length;
    for (const name of fs.readdirSync(directory).sort()) {
      const key = 'download/' + dir + '/' + name;
      if (!isAsset(key)) continue;
      const file = path.join(directory, name);
      const entry = fs.lstatSync(file);
      if (!entry.isFile() || !entry.size) throw Error('Invalid release file ' + file);
      files.push({ key, file, size: entry.size, dir, name });
    }
    if (files.length === before) throw Error('No release binaries in ' + directory);
  }
  return files;
}

// Read the signed records clients actually use. A stale copy of the site
// must not pass verification just because all of its old files match R2.
async function currentAssets(get = read, publicKey) {
  const current = new Map();
  function add(dir, name, info) {
    const key = 'download/' + dir + '/' + name;
    if (!isAsset(key) || current.has(key) || !Number.isSafeInteger(info.size) || info.size < 1)
      throw Error('Invalid current asset ' + key);
    current.set(key, { name, dir, info });
  }
  const host = await get(base + 'desktop/manifest.json');
  checkHost(host, publicKey);
  if (!host.signature) throw Error('Expected a signed desktop release');
  for (const platform of ['win-x64', 'mac-arm64']) {
    const assets = host.updates[platform].files;
    if (assets.length !== (platform === 'win-x64' ? 1 : 2)) throw Error('Incomplete ' + platform + ' feed');
    for (const item of assets) add('desktop', decodeURIComponent(item.url), item);
  }
  for (const dir of dirs.slice(1)) {
    const feed = await get(base + dir + '/latest.json');
    const product = path.basename(dir);
    if (!verifyRelease(product, feed, base + 'firmware', publicKey).full) throw Error('Incomplete ' + product + ' release');
    for (const [name, info] of Object.entries(JSON.parse(feed.payload).files)) add(dir, name, info);
  }
  return current;
}

function checkCurrent(files, current) {
  const local = new Map(files.map(entry => [entry.key, entry]));
  for (const [key, { info, dir }] of current) {
    const entry = local.get(key);
    if (!entry || entry.size !== info.size ||
        (dir === 'desktop' ? fileHash(entry.file, 'sha512', 'base64') !== info.sha512 :
          fileHash(entry.file) !== info.sha256)) throw Error('Missing or incorrect current release file ' + key);
  }
}

// A manual Actions job can populate the current releases without giving a
// developer machine credentials or a runner shell access to the SSH host.
async function downloadCurrent(root, current) {
  async function download(dir, name, optional = false) {
    const url = base + dir + '/' + encodeURIComponent(name);
    const response = await fetch(url, { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(240000) });
    if (optional && response.status === 404) {
      await response.body?.cancel();
      return;
    }
    if (response.status !== 200) throw Error('HTTP ' + response.status + ' fetching ' + url);
    const file = path.join(root, dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    await pipeline(response.body, fs.createWriteStream(file, { flags: 'wx' }));
  }
  for (const { dir, name } of current.values()) {
    await download(dir, name);
    // Electron's optional blockmaps are auxiliary data outside the signed feed.
    if (dir === 'desktop') await download(dir, name + '.blockmap', true);
  }
}

async function mirrorCurrent() {
  const r2 = openBucket(process.env);
  const current = await currentAssets();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'byh-current-'));
  try {
    await downloadCurrent(root, current);
    const files = inventory(root);
    checkCurrent(files, current);
    for (const { key, file } of files) await syncAsset(r2, key, file);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function main() {
  const [root, action = '--dry-run', extra] = process.argv.slice(2);
  if (root === '--mirror-current' && process.argv.length === 3) return mirrorCurrent();
  if (!root || root.startsWith('-') || extra ||
      !['--dry-run', '--apply', '--verify', '--verify-public'].includes(action)) {
    console.log('Usage: migrate_downloads PATH_TO_DOWNLOAD [--dry-run | --apply | --verify | --verify-public]');
    console.log('       migrate_downloads --mirror-current   Copy current releases from the public site to R2');
    if (root !== '--help') process.exitCode = 1;
    return;
  }
  const files = inventory(root);
  for (const { key, size } of files) console.log(size, key);
  console.log(files.length, 'files,', files.reduce((n, f) => n + f.size, 0), 'bytes');
  if (action === '--dry-run') return;
  const r2 = action === '--verify-public' ? null : openBucket(process.env);
  checkCurrent(files, await currentAssets());
  for (const { key, file, name, dir } of files) {
    if (r2) await syncAsset(r2, key, file, action === '--verify');
    else await verifyRemote(base + dir, { [name]: file });
  }
  console.log('Verified', files.length, r2 ? 'R2 objects' : 'public files');
}

module.exports = { inventory, currentAssets, checkCurrent, downloadCurrent };
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
