import trust from './firmwareTrust.cjs';
import { PRODUCT_BIN_PREFIX, parseAppDesc, radioMismatchError } from './firmwareVersion.js';

// Manual uploads are for local development. Only the exact migration images
// are exempt from the new descriptor format. A filename never confers trust.
export function checkImage(image, product, radio, release = null) {
  if (release) trust.verifyBytes(image, release);
  const desc = parseAppDesc(image);
  if (!desc || image.length > 1310720 || image[23] !== 1 ||
      trust.digest(image.subarray(0, -32)) !== image.subarray(-32).toString('hex'))
    throw new Error('Invalid ESP32 app image or checksum.');
  const sha256 = trust.digest(image);
  const [oldVersion, size, oldHash] = trust.legacy[product];
  const legacy = sha256 === oldHash && size === image.length;
  const version = legacy ? oldVersion : Number(desc.version.split(' ')[1]);
  const label = 'byh-' + product + ' ' + version + (product === 'omni' ? ' nrf24,sx1280' : '');
  if ((!legacy && (desc.project !== PRODUCT_BIN_PREFIX[product] || desc.version !== label)) ||
      !Number.isInteger(version) || version < 1 || version > 255 || (release && release.version !== version))
    throw new Error('App descriptor does not match the required ' + product + ' firmware and version.');
  const error = radioMismatchError(image, radio, product);
  if (error) throw new Error(error);
  return { product, version, sha256, radio };
}

export async function downloadImage(release) {
  const resp = await fetch(release.link, {
    cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(30000),
  });
  if (!resp.ok) throw new Error('Firmware download HTTP ' + resp.status);
  const bytes = Buffer.alloc(release.size);
  let offset = 0;
  for await (const chunk of resp.body) {
    if (offset + chunk.length > release.size) throw new Error('Oversized firmware response.');
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  if (offset !== release.size) throw new Error('Incomplete firmware download.');
  return bytes;
}
