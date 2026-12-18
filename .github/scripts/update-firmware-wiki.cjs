'use strict';

// Rewrite the release block of the wiki's Firmware-Downloads page from the
// three live firmware feeds. Every feed is checked with the same verifier
// the host uses, so the wiki never links a release the host would refuse.
// Text outside the markers is hand-written and left alone.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { verifyRelease } = require('../../host/byh_app/backyardhero/src/util/firmwareTrust.cjs');

const start = '<!-- firmware-downloads:start -->';
const end = '<!-- firmware-downloads:end -->';

const products = [
  { id: 'receiver', name: 'Dedicated receiver', project: 'os4_receiver', tag: 'h-rcv-', notes: 'Firmware-Receiver-v',
    app: 'App partition. Used for routine updates and OTA.' },
  { id: 'dongle', name: 'Dedicated dongle', project: 'os4_dongle', tag: 'h-dng-', notes: 'Firmware-Dongle-v',
    app: 'App partition. Used for routine updates.' },
  { id: 'omni', name: 'Omni, either role', project: 'byh_omni', tag: 'h-omni-', notes: null,
    app: 'App partition, both radios. Used for routine updates and OTA in receiver role.' },
];
const parts = [
  ['', null],
  ['.bootloader', 'Chip bootloader. First-time flash only.'],
  ['.partitions', 'Partition table. First-time flash only.'],
  ['.boot_app0', 'OTA "next-app" pointer. Flashed every time.'],
];

function kb(size) {
  return Math.round(size / 1024).toLocaleString('en-US') + ' KB';
}

// feeds: { receiver, dongle, omni } as served at <base>/<product>/latest.json.
// pages: wiki page names (no .md) that exist, for per-version release notes.
// dates: release tag -> YYYY-MM-DD. The feeds carry no date; the tag that
// triggered the release does.
function updatePage(page, feeds, { base, publicKey, pages = new Set(), repo, dates = {} }) {
  const before = page.indexOf(start), after = page.indexOf(end);
  if (before < 0 || after < before || before !== page.lastIndexOf(start) || after !== page.lastIndexOf(end)) {
    throw Error('Expected exactly one firmware downloads block in the wiki');
  }
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw Error('Expected owner/repository');
  const source = 'https://github.com/' + repo;
  const releases = products.map(p => {
    const record = verifyRelease(p.id, feeds[p.id], base, publicKey);
    const v = record.version;
    const payload = record.legacy ? null : JSON.parse(feeds[p.id].payload);
    if (payload && payload.tag !== p.tag + v) throw Error('Unexpected release tag for ' + p.id);
    const app = p.project + '_v' + v;
    // Legacy feeds predate the signed file list; their parts are the pinned layout.
    const files = parts.flatMap(([suffix, purpose]) => {
      const name = app + suffix + '.bin';
      const size = payload ? payload.files[name]?.size : suffix ? undefined : record.size;
      if (payload && size === undefined) return [];
      return [{ name, purpose: purpose || p.app, size, link: base + '/' + p.id + '/' + name }];
    });
    const tag = p.tag + v;
    const history = source + '/blob/' + tag + '/devices/' + p.project + '/' + p.project + '.ino';
    const notes = p.notes && pages.has(p.notes + v) ? '[Release notes](' + p.notes + v + ')'
      : '[Version history](' + history + ')';
    const date = dates[tag];
    if (date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw Error('Invalid release date for ' + tag);
    return { ...p, v, files, tag, notes, date: date || '' };
  });

  const lines = [
    '| Product | Latest | Released | Notes | Built from |',
    '| --- | --- | --- | --- | --- |',
    ...releases.map(r => '| ' + r.name + ' | [v' + r.v + '](' + base + '/' + r.id + '/latest.json) | ' +
      r.date + ' | ' + r.notes + ' | [`' + r.tag + '`](' + source + '/tree/' + r.tag + ') |'),
  ];
  for (const r of releases) {
    lines.push('', '### ' + r.name + ' — v' + r.v + (r.date ? ', released ' + r.date : ''), '', '| File | Purpose | Size | Download |', '| --- | --- | --- | --- |');
    for (const f of r.files) {
      lines.push('| `' + f.name + '` | ' + f.purpose + ' | ' + (f.size ? kb(f.size) : '') + ' | [Download](' + f.link + ') |');
    }
  }
  return {
    page: page.slice(0, before + start.length) + '\n\n' + lines.join('\n') + '\n\n' + page.slice(after),
    summary: releases.map(r => r.id + ' v' + r.v).join(', '),
  };
}

async function main() {
  const file = process.argv[2];
  if (!fs.lstatSync(file).isFile()) throw Error('Expected a regular wiki page');
  const base = (process.env.FIRMWARE_BASE_URL || 'https://backyard-hero.com/download/firmware').replace(/\/$/, '');
  if (new URL(base).protocol !== 'https:') throw Error('Expected HTTPS firmware feeds');
  const feeds = {};
  for (const { id } of products) {
    const response = await fetch(base + '/' + id + '/latest.json', {
      redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw Error('Cannot read the ' + id + ' feed, HTTP ' + response.status);
    feeds[id] = await response.json();
  }
  const pages = new Set(fs.readdirSync(path.dirname(file)).filter(n => n.endsWith('.md')).map(n => n.slice(0, -3)));
  // Run from a checkout that has the release tags (fetch-depth: 0).
  const dates = {};
  for (const { tag } of products) {
    const out = execFileSync('git', ['for-each-ref', '--format=%(refname:short) %(creatordate:short)',
      'refs/tags/' + tag + '*'], { encoding: 'utf8' });
    for (const line of out.split('\n').filter(Boolean)) {
      const [name, date] = line.split(' ');
      dates[name] = date;
    }
  }
  const text = fs.readFileSync(file, 'utf8');
  const { page, summary } = updatePage(text, feeds, {
    base, pages, dates, repo: process.env.GITHUB_REPOSITORY || 'os4-ivmb/backyardhero_pyro',
  });
  if (page !== text) fs.writeFileSync(file, page);
  console.log(summary);
}

module.exports = { updatePage };
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
