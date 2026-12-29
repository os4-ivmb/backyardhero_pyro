'use strict';

// Add one published installer to the wiki's release candidate list. The first
// candidate also creates that page and links it from the installer page.
const fs = require('node:fs');
const path = require('node:path');
const { pattern, candidateName } = require('./publish-candidate.cjs');

const start = '<!-- release-candidates:start -->';
const end = '<!-- release-candidates:end -->';
const listPage = 'Release-Candidate-Versions';
const installerPage = 'Host-Installer-Downloads';
const computers = { macos: 'Mac with Apple silicon (M-series)', windows: 'Windows 10 or 11, x64' };

const template = `# Release candidate versions

Release candidates are early builds of the next version, for testing. They can have problems that the [current version](${installerPage}) does not. Use the current version for a real show.

Backyard Hero never offers a release candidate as an update. To try one, back up your library, download it here and [install it](${installerPage}#installing) over your current version. Newer candidates also have to be installed from this page. When the finished version is released, the app offers it as a normal update.

${start}
${end}
`;

// Newest version first, Mac before Windows as on the installer page.
function order(a, b) {
  const parts = v => v.replace('.rc.', '.').split('.').map(Number);
  const x = parts(a.version), y = parts(b.version);
  const i = x.findIndex((n, j) => n !== y[j]);
  return i >= 0 ? y[i] - x[i] : a.platform.localeCompare(b.platform);
}

function updateList(page, { platform, version, sha512 }, base, now = new Date()) {
  const name = candidateName(platform, version);
  if (!/^[a-f0-9]{128}$/.test(sha512)) throw Error('Invalid installer checksum');
  const before = page.indexOf(start), after = page.indexOf(end);
  if (before < 0 || after < before || before !== page.lastIndexOf(start) || after !== page.lastIndexOf(end)) {
    throw Error('Expected exactly one release candidate block in the wiki');
  }
  const block = page.slice(before + start.length, after);
  const checksums = new Map([...block.matchAll(/^([a-f0-9]{128})  (.+)$/gm)].map(m => [m[2], m[1]]));
  const entries = [];
  for (const line of block.split(/\r?\n/)) {
    const m = line.match(/^\| (\S+) \| (.+?) \| \[.+\]\(.+\) \| (\d{4}-\d\d-\d\d \d\d:\d\d) \|$/);
    if (!m) continue;
    const known = Object.keys(computers).find(key => computers[key] === m[2]);
    const hash = known && pattern.test(m[1]) && checksums.get(candidateName(known, m[1]));
    if (!hash) throw Error('Unexpected release candidate row: ' + line);
    entries.push({ platform: known, version: m[1], sha512: hash, added: m[3] });
  }
  const existing = entries.find(e => e.platform === platform && e.version === version);
  if (existing) {
    if (existing.sha512 !== sha512) throw Error('A different ' + name + ' is already listed');
    return page;
  }
  entries.push({ platform, version, sha512, added: now.toISOString().slice(0, 16).replace('T', ' ') });
  entries.sort(order);
  const rows = entries.map(e => {
    const file = candidateName(e.platform, e.version);
    return '| ' + e.version + ' | ' + computers[e.platform] + ' | [' + file + '](' + base + '/' +
      encodeURIComponent(file) + ') | ' + e.added + ' |';
  });
  const text = [
    '| Version | Computer | Download | Added (UTC) |',
    '| --- | --- | --- | --- |',
    ...rows,
    '',
    '<details>',
    '<summary>Verify your download (SHA-512)</summary>',
    '',
    'On a Mac, run `shasum -a 512` in Terminal, followed by a space and the file path in quotes. ' +
      'On Windows, run `Get-FileHash -Algorithm SHA512` in PowerShell the same way. ' +
      'Uppercase and lowercase letters are equivalent.',
    '',
    '```',
    ...entries.map(e => e.sha512 + '  ' + candidateName(e.platform, e.version)),
    '```',
    '',
    '</details>',
  ].join('\n');
  return page.slice(0, before + start.length) + '\n\n' + text + '\n\n' + page.slice(after);
}

function linkList(page) {
  if (page.includes('](' + listPage + ')')) return page;
  return page.trimEnd() + '\n\n[Release candidate versions](' + listPage + ')\n';
}

function main() {
  const { env } = process;
  const wiki = process.argv[2];
  const base = (env.DESKTOP_BASE_URL || 'https://backyard-hero.com/download/desktop').replace(/\/$/, '');
  const list = path.join(wiki, listPage + '.md'), installers = path.join(wiki, installerPage + '.md');
  if (!fs.lstatSync(installers).isFile()) throw Error('Expected a regular wiki page');
  const old = fs.existsSync(list) ? fs.readFileSync(list, 'utf8') : template;
  const entry = { platform: env.DESKTOP_PLATFORM, version: env.VERSION, sha512: env.SHA512 };
  fs.writeFileSync(list, updateList(old, entry, base));
  fs.writeFileSync(installers, linkList(fs.readFileSync(installers, 'utf8')));
}

module.exports = { template, updateList, linkList };
if (require.main === module) {
  try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
