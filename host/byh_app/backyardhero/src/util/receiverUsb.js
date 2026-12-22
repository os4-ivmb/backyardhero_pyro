import { checkImage, downloadImage } from './firmwareImage.js';
import { getLatest } from './firmwareLatest.js';
import trust from './firmwareTrust.cjs';
import { PRODUCT_BIN_PREFIX } from './firmwareVersion.js';

const offsets = { app: '0x10000', boot_app0: '0xe000', bootloader: '0x1000', partitions: '0x8000' };

function localFile(files, kind) {
  const b64 = files?.[kind];
  if (typeof b64 !== 'string' || !b64) throw new Error('Missing ' + kind + ' image.');
  return Buffer.from(b64, 'base64');
}

// A blank USB board has no fleet record. The operator picks the hardware
// and the bridge checks the selected USB device again just before writing.
export async function prepareReceiverUsb(body, job) {
  const { product, port, token, mode, source, identity, images } = body;
  if (!['omni', 'receiver'].includes(product) || !['app', 'full'].includes(mode) ||
      !['upload', 'latest'].includes(source)) throw new Error('Choose a board, flash mode and firmware source.');
  if (typeof port !== 'string' || !port || port.length > 256 || typeof token !== 'string' ||
      !/^[a-f0-9]{64}$/.test(token)) throw new Error('Select a connected USB port.');
  if (mode === 'full') {
    if (!Number.isInteger(identity?.node) || identity.node < 1 || identity.node > 65535 ||
        !Number.isInteger(identity.board) || identity.board < 1 || identity.board > 255 ||
        typeof identity.ident !== 'string' || !/^[!-~]{1,8}$/.test(identity.ident))
      throw new Error('Enter a node number (1–65535), ident (1–8 printable ASCII characters without spaces) and board revision (1–255).');
  } else if (identity != null) {
    throw new Error('An update cannot change the receiver identity.');
  }

  let release;
  if (source === 'latest') {
    release = await getLatest(product, { force: true });
    if (!release.available || release.stale || release.legacy || (mode === 'full' && !release.full))
      throw new Error('No compatible signed release for this mode. Select a local build instead.');
    if (body.version !== release.version || body.sha256 !== release.sha256)
      throw new Error('Release changed. Check for updates and confirm again.');
  }

  const app = release ? await downloadImage(release) : localFile(images, 'app');
  // An unidentified Omni must get the dual-radio build. No assumption about
  // the radio on the base (which may not even be connected).
  const checked = checkImage(app, product, null, release);
  if (product === 'omni' && identity?.board === 12 && checked.version < 52)
    throw new Error('Omni board v12 requires firmware v52 or later. Earlier builds use the v11 GPIOs.');
  if (checked.sha256 === trust.legacy[product][2]) throw new Error('Select a current receiver build.');
  const stem = PRODUCT_BIN_PREFIX[product] + '_v' + checked.version;
  const expected = { job_id: job, product, version: checked.version, port, token,
    identity: identity ? { node: identity.node, ident: identity.ident, board: identity.board } : undefined,
    role: 'receiver_usb', source, releaseBase: body.releaseBase === true, digests: {}, commit: release?.commit };
  const parts = {};
  function add(kind, bytes) {
    const offset = offsets[kind];
    const name = stem + (kind === 'app' ? '' : '.' + kind) + '.bin';
    parts[offset] = { name, bytes };
    expected.digests[offset] = trust.digest(bytes);
  }
  add('app', app);
  if (mode === 'full') {
    for (const [kind, pinned] of Object.entries(trust.layout)) {
      const bytes = release
        ? await downloadImage({ ...pinned, link: release.link.replace(/\.bin$/, '.' + kind + '.bin') })
        : localFile(images, kind);
      if (bytes.length !== pinned.size || trust.digest(bytes) !== pinned.sha256)
        throw new Error('Invalid ' + kind + ' image. Use the matching default S2 Mini build files.');
      add(kind, bytes);
    }
  } else {
    add('boot_app0', trust.bootApp0());
  }
  return { mode, expected, parts };
}
