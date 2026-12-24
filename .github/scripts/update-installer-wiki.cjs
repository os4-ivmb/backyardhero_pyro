'use strict';

const fs = require('node:fs');
const { verifyHost } = require('../../host/byh_app/backyardhero/src/util/firmwareTrust.cjs');

const start = '<!-- desktop-installers:start -->';
const end = '<!-- desktop-installers:end -->';

function updatePage(page, record, version, commit, base, publicKey, now = new Date()) {
  verifyHost(record, publicKey);
  if (!record.signature || !/^\d+\.\d+\.\d+$/.test(version) || record.version !== version ||
      !/^[a-f0-9]{40}$/.test(commit) || record.commit !== commit) {
    throw Error('Live installer release does not match this workflow');
  }
  const before = page.indexOf(start), after = page.indexOf(end);
  if (before < 0 || after < before || before !== page.lastIndexOf(start) || after !== page.lastIndexOf(end)) {
    throw Error('Expected exactly one desktop installer block in the wiki');
  }
  const rows = page.slice(before + start.length, after).split(/\r?\n/);
  const timestamp = now.toISOString().slice(0, 16).replace('T', ' ');
  function installer(platform, extension, label) {
    const { file, link, size, version: available = version } = record.platforms[platform];
    if (!/^\d+\.\d+\.\d+$/.test(available) || !file.endsWith(extension) || !file.includes(available) || /[\\/]/.test(file) ||
        link !== base + '/' + encodeURIComponent(file)) throw Error('Unexpected installer URL for ' + platform);

    // Match the linked file because the Mac updater's primary checksum covers the ZIP.
    const entry = record.updates?.[platform]?.files?.find(f => decodeURIComponent(f.url) === file);
    const hash = Buffer.from(entry?.sha512 ?? '', 'base64');
    if (hash.length !== 64 || hash.toString('base64') !== entry.sha512 || entry.size !== size)
      throw Error('Invalid installer checksum for ' + platform);

    // Keep the first sync time across retries and separate Windows/Mac publications.
    const row = rows.find(line => line.includes('](' + link + ') |'));
    const previous = row?.match(/\| (\d{4}-\d\d-\d\d \d\d:\d\d) \|$/);
    const released = previous?.[1] ?? (available === version ? timestamp : '—');
    return { download: '[Backyard Hero ' + label(available) + '](' + link + ')', released, sha512: hash.toString('hex') };
  }
  const mac = installer('mac-arm64', '.dmg', v => v + ' for Mac (.dmg)');
  const win = installer('win-x64', '.exe', v => 'Setup ' + v + ' (.exe)');
  const block = [
    '| Computer | Download | Released (UTC) |',
    '| --- | --- | --- |',
    '| Mac with Apple silicon (M-series) | ' + mac.download + ' | ' + mac.released + ' |',
    '| Windows 10 or 11, x64 | ' + win.download + ' | ' + win.released + ' |',
    '',
    '<details>',
    '<summary>Verify your download (SHA-512)</summary>',
    '',
    'Run the command for your computer, followed by a space and the file path in quotes. ' +
      'Compare the result with the checksum from the [signed release manifest](' + base + '/manifest.json). ' +
      'Uppercase and lowercase letters are equivalent.',
    '',
    '**Mac (.dmg)** — Run `shasum -a 512` in Terminal.',
    '',
    '```', mac.sha512, '```',
    '',
    '**Windows (.exe)** — Run `Get-FileHash -Algorithm SHA512` in PowerShell.',
    '',
    '```', win.sha512, '```',
    '',
    '</details>',
  ].join('\n');
  return page.slice(0, before + start.length) + '\n\n' + block + '\n\n' + page.slice(after);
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
