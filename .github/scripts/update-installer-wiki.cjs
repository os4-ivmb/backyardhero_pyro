'use strict';

const fs = require('node:fs');
const { verifyHost } = require('../../host/byh_app/backyardhero/src/util/firmwareTrust.cjs');

const start = '<!-- desktop-installers:start -->';
const end = '<!-- desktop-installers:end -->';

function updatePage(page, record, version, commit, base, publicKey) {
  verifyHost(record, publicKey);
  if (!record.signature || !/^\d+\.\d+\.\d+$/.test(version) || record.version !== version ||
      !/^[a-f0-9]{40}$/.test(commit) || record.commit !== commit) {
    throw Error('Live installer release does not match this workflow');
  }
  function link(platform, extension) {
    const { file, link } = record.platforms[platform];
    if (!file.endsWith(extension) || !file.includes(version) || /[\\/]/.test(file) ||
        link !== base + '/' + encodeURIComponent(file)) throw Error('Unexpected installer URL for ' + platform);
    return link;
  }
  const before = page.indexOf(start), after = page.indexOf(end);
  if (before < 0 || after < before || before !== page.lastIndexOf(start) || after !== page.lastIndexOf(end)) {
    throw Error('Expected exactly one desktop installer block in the wiki');
  }
  const table = [
    '| Computer | Download |',
    '| --- | --- |',
    '| Mac with Apple silicon (M-series) | [Backyard Hero ' + version + ' for Mac (.dmg)](' + link('mac-arm64', '.dmg') + ') |',
    '| Windows 10 or 11, x64 | [Backyard Hero Setup ' + version + ' (.exe)](' + link('win-x64', '.exe') + ') |',
  ].join('\n');
  return page.slice(0, before + start.length) + '\n\n' + table + '\n\n' + page.slice(after);
}

async function main() {
  const file = process.argv[2];
  if (!fs.lstatSync(file).isFile()) throw Error('Expected a regular wiki page');
  const base = (process.env.DESKTOP_BASE_URL || 'https://backyard-hero.com/download/desktop').replace(/\/$/, '');
  if (new URL(base).protocol !== 'https:') throw Error('Expected HTTPS desktop feed');
  const response = await fetch(base + '/manifest.json', {
    redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw Error('Cannot read the live desktop manifest, HTTP ' + response.status);
  const page = fs.readFileSync(file, 'utf8');
  const updated = updatePage(page, await response.json(), process.env.VERSION, process.env.GITHUB_SHA, base);
  if (page !== updated) fs.writeFileSync(file, updated);
}

module.exports = { updatePage };
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
