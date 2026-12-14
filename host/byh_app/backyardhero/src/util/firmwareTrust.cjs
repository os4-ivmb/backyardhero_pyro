// Server only. A feed cannot nominate its own verification key or arbitrary URL.
const crypto = require('node:crypto');
const trust = require('./firmwareTrust.json');
const projects = { receiver: 'os4_receiver', dongle: 'os4_dongle', omni: 'byh_omni' };

function digest(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

// Both receiver builds use the same pinned LOLIN S2 Mini / Arduino-ESP32
// 3.1.1 default layout. Never accept a user-supplied flash map or offsets.
const layout = {
  bootloader: { size: 21072, sha256: '47ad8fae38138fbe3159623400c86fac6c6ce8a6211e0fa732b935c2933975f2' },
  partitions: { size: 3072, sha256: '148b959cbff1c38aa8e1d5c0ba9d612c54997b945e56a63f41223eef650653a1' },
  boot_app0: { size: 8192, sha256: trust.bootApp0 },
};

function verifyRelease(product, data, base, publicKey = trust.publicKey) {
  const project = projects[product];
  if (!project || !data || !/^[1-9]\d{0,2}$/.test(String(data.version)) || Number(data.version) > 255)
    throw new Error('Invalid firmware version');
  const version = Number(data.version);
  const name = project + '_v' + version + '.bin';
  const link = base + '/' + product + '/' + name;
  if (data.link !== link || !link.startsWith('https://')) throw new Error('Unexpected firmware URL');
  // The three files advertised before signing was introduced have fixed digests.
  const [legacy, size, sha256] = trust.legacy[product];
  if (version === legacy && !data.signature && !data.payload) {
    return { version, link, size, sha256, radios: ['nrf24'], legacy: true };
  }
  if (!publicKey || !data.signature || typeof data.payload !== 'string' ||
      !crypto.verify(null, Buffer.from(data.payload), publicKey, Buffer.from(data.signature, 'base64')))
    throw new Error('Firmware signature verification failed');
  const release = JSON.parse(data.payload);
  const file = release.files?.[name];
  const radios = product === 'omni' ? ['nrf24', 'sx1280'] : ['nrf24'];
  if (release.product !== product || release.project !== project || release.link !== link ||
      release.version !== String(version) || JSON.stringify(release.radios) !== JSON.stringify(radios) ||
      (product === 'omni' && release.files?.[name.replace('.bin', '.boot_app0.bin')]?.sha256 !== trust.bootApp0) ||
      !file || !Number.isInteger(file.size) || file.size < 112 || file.size > 1310720 ||
      !/^[a-f0-9]{64}$/.test(file.sha256)) throw new Error('Invalid signed firmware record');
  // Older feeds can still supply an app without authorizing a full install.
  const full = Object.entries(layout).every(([kind, pinned]) => {
    const part = release.files[name.replace('.bin', '.' + kind + '.bin')];
    return part?.size === pinned.size && part.sha256 === pinned.sha256;
  });
  return { version, link, radios, size: file.size, sha256: file.sha256, commit: release.commit, full };
}

function verifyHost(record, pub = trust.publicKey) {
  const { payload, signature, ...fields } = record;
  if (!fields.platforms?.['win-x64']?.link || !fields.platforms?.['mac-arm64']?.link)
    throw Error('Incomplete host release');
  if (!payload && !signature && fields.version === '0.40.8') return;
  if (!pub || payload !== JSON.stringify(fields) ||
      !crypto.verify(null, Buffer.from(payload), pub, Buffer.from(signature, 'base64')))
    throw Error('Invalid host signature');
}

function verifyBytes(bytes, release) {
  if (bytes.length !== release.size || digest(bytes) !== release.sha256)
    throw new Error('Firmware does not match the release digest');
}

// arduino-esp32 3.1.1 tools/partitions/boot_app0.bin, gzip -cn | base64.
// Keep this offline too. A former OTA receiver may still select the other slot.
function bootApp0() {
  const bytes = require('node:zlib').gunzipSync(Buffer.from(
    'H4sIAAAAAAAAA+3XsREAEBQFwac2gRaNZqngy5nd9Cq4lmQX1uyjagAAAMA7cvl/AAAA4A8HLVvZgwAgAAA=', 'base64'));
  verifyBytes(bytes, { size: 8192, sha256: trust.bootApp0 });
  return bytes;
}

module.exports = { verifyHost, layout, digest, verifyRelease, verifyBytes, bootApp0, legacy: trust.legacy };
