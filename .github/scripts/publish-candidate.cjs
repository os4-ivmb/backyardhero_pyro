// Upload one release candidate installer beside the stable ones. Nothing here
// writes latest*.yml, manifest.json or a Docker tag, which are all that
// installed apps and Pi updates read, so no host is ever offered a candidate.
const fs = require('node:fs');
const path = require('node:path');
const { fileHash, releaseStorage, publishImmutable } = require('./promote.cjs');

const pattern = /^(\d+\.\d+\.\d+)\.rc\.([1-9]\d*)$/;
const platforms = {
  windows: { feed: 'latest.yml', file: v => 'Backyard Hero Setup ' + v + '.exe' },
  macos: { feed: 'latest-mac.yml', file: v => 'Backyard Hero-' + v + '-arm64.dmg' },
};

function check(condition, message) {
  if (!condition) throw Error(message);
}

function candidateName(platform, version) {
  check(pattern.test(version), 'Expected a release candidate version X.Y.Z.rc.N');
  check(Object.hasOwn(platforms, platform), 'Unknown desktop platform');
  return platforms[platform].file(version);
}

// The builder's own feed file proves that the installer is the one it built
// for this version. It is checked here and never published.
function candidate(src, platform, version) {
  const name = candidateName(platform, version);
  const doc = require('yaml').parse(fs.readFileSync(path.join(src, platforms[platform].feed), 'utf8'));
  check(doc.version === version.replace('.rc.', '-rc.'), 'Installer was built for ' + doc.version);
  const entry = doc.files?.find(f => decodeURIComponent(f.url) === name);
  check(entry, 'Missing installer ' + name);
  const file = path.join(src, name);
  const size = fs.statSync(file).size;
  check(size > 0 && size === entry.size && fileHash(file, 'sha512', 'base64') === entry.sha512,
    'Installer digest mismatch ' + name);
  return { name, file, sha512: fileHash(file, 'sha512') };
}

async function main() {
  const { env } = process;
  check(env.GITHUB_ACTIONS === 'true' && env.GITHUB_EVENT_NAME === 'push' && env.GITHUB_REF_TYPE === 'tag' &&
    env.GITHUB_REF_NAME === 'host-' + env.VERSION, 'Publication requires the matching tag workflow');
  const { name, file, sha512 } = candidate(env.SRC_DIR, env.DESKTOP_PLATFORM, env.VERSION);
  const storage = releaseStorage(env);
  delete env.R2_ACCESS_KEY_ID;
  delete env.R2_SECRET_ACCESS_KEY;
  const base = (env.DESKTOP_BASE_URL || 'https://backyard-hero.com/download/desktop').replace(/\/$/, '');
  check(base.startsWith('https://'), 'Expected an HTTPS download address');
  await publishImmutable(storage, 'desktop', base, { [name]: file }, {});
  fs.appendFileSync(env.GITHUB_OUTPUT, 'sha512=' + sha512 + '\n');
  console.log('Published', base + '/' + encodeURIComponent(name));
}

module.exports = { pattern, candidate, candidateName };
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
