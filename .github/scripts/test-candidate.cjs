const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const yaml = require('yaml');
const { desktop, publishImmutable } = require('./promote.cjs');
const { candidate } = require('./publish-candidate.cjs');
const { template, updateList, linkList } = require('./update-candidate-wiki.cjs');

const base = 'https://backyard-hero.com/download/desktop';
const version = '1.2.4.rc.1';
const exe = 'Backyard Hero Setup ' + version + '.exe';
const hash = text => crypto.createHash('sha512').update(text).digest('hex');

function build(t, name, built = '1.2.4-rc.1') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-candidate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, name), name);
  const sha512 = Buffer.from(hash(name), 'hex').toString('base64');
  fs.writeFileSync(path.join(dir, 'latest.yml'), yaml.stringify({
    version: built, files: [{ url: name, size: name.length, sha512 }], path: name, sha512,
  }));
  return dir;
}

test('accepts only the installer built for this candidate', t => {
  const dir = build(t, exe);
  assert.deepEqual(candidate(dir, 'windows', version), { name: exe, file: path.join(dir, exe), sha512: hash(exe) });
  for (const bad of ['1.2.4', '1.2.4-rc.1', '1.2.4.rc.0', '1.2.4.rc.2']) assert.throws(() => candidate(dir, 'windows', bad));
  assert.throws(() => candidate(build(t, exe, '1.2.4'), 'windows', version), /built for/);
  fs.appendFileSync(path.join(dir, exe), 'x');
  assert.throws(() => candidate(dir, 'windows', version), /digest/);
});

test('uploads the installer and nothing else', async t => {
  const { name, file } = candidate(build(t, exe), 'windows', version);
  const uploads = [], copies = [];
  await publishImmutable({ mode: 'r2', upload: async key => uploads.push(key) }, 'desktop', base, { [name]: file }, {},
    (dir, entries) => copies.push(...Object.keys(entries)), async () => {});
  assert.deepEqual(uploads, ['download/desktop/' + exe]);
  assert.deepEqual(copies, []);
});

test('stable promotion refuses candidates', () => {
  for (const v of [version, '1.2.4-rc.1']) assert.throws(() => desktop('.', v, 'c'.repeat(40), 'x', ''), /Invalid host version/);
});

test('workflow keeps candidates away from the stable feeds', () => {
  const read = name => yaml.parse(fs.readFileSync(path.join(__dirname, '../workflows', name), 'utf8'));
  const { jobs } = read('build-host-image.yml');
  for (const [name, job] of Object.entries(jobs)) {
    const needs = [job.needs ?? []].flat();
    if (job.uses?.endsWith('publish-desktop.yml')) assert.match(job.if, /candidate == 'false' &&/, name);
    if (job.uses?.endsWith('publish-candidate.yml')) assert.match(job.if, /candidate == 'true' &&/, name);
    // Skipped along with the stable publication it needs.
    if (job.uses?.endsWith('update-installer-wiki.yml')) assert.ok(needs.some(n => n.startsWith('publish')), name);
  }
  const image = jobs.build.steps.find(s => s.id === 'image');
  assert.match(image.with.push, /candidate == 'false'/);
  assert.doesNotMatch(JSON.stringify(read('publish-candidate.yml').jobs), /FIRMWARE_SIGNING_KEY|DOCKERHUB/);
});

test('wiki lists each installer once, newest first', () => {
  const add = (page, platform, v, at = '2026-12-29T01:02:03Z') =>
    updateList(page, { platform, version: v, sha512: hash(platform + v) }, base, new Date(at));
  let page = add(template, 'windows', '1.2.4.rc.9');
  page = add(page, 'macos', '1.2.4.rc.9');
  page = add(page, 'windows', '1.2.4.rc.10');
  page = add(page, 'windows', '1.2.3.rc.11');
  const rows = page.split('\n').filter(l => l.startsWith('| 1.')).map(l => l.split(' | ').slice(0, 2).join(' '));
  assert.deepEqual(rows.map(r => r.replace(/^\| /, '').replace(/ (Mac|Windows).*/, ' $1')),
    ['1.2.4.rc.10 Windows', '1.2.4.rc.9 Mac', '1.2.4.rc.9 Windows', '1.2.3.rc.11 Windows']);
  assert.equal(page.match(/^[a-f0-9]{128} {2}/gm).length, 4);
  assert.ok(page.includes('](' + base + '/Backyard%20Hero-1.2.4.rc.9-arm64.dmg) | 2026-12-29 01:02 |'));
  assert.equal(add(page, 'macos', '1.2.4.rc.9', '2027-01-01T00:00:00Z'), page);
  assert.throws(() => updateList(page, { platform: 'macos', version: '1.2.4.rc.9', sha512: hash('other') }, base), /already listed/);
  assert.throws(() => add('unmarked', 'macos', version), /candidate block/);
  assert.throws(() => add(page, 'macos', '1.2.4'), /release candidate/);
});

test('installer page gets one link at the bottom', () => {
  const page = linkList('# Install\n\nLast paragraph\n');
  assert.ok(page.endsWith('Last paragraph\n\n[Release candidate versions](Release-Candidate-Versions)\n'));
  assert.equal(linkList(page), page);
});
