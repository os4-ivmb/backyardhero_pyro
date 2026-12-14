'use strict';

const crypto = require('node:crypto');

// Let electron-updater fetch and hash installer bytes only after its exact
// file list has been authenticated by the independently signed host record.
function checkUpdate(manifest, info, platform, publicKey) {
  if (!manifest?.payload || !manifest.signature || !publicKey ||
      !crypto.verify(null, Buffer.from(manifest.payload), publicKey, Buffer.from(manifest.signature, 'base64')))
    throw Error('Host release signature verification failed.');
  const release = JSON.parse(manifest.payload);
  const signed = release.updates?.[platform];
  const installer = release.platforms?.[platform];
  const version = installer?.version ?? release.version;
  if (!installer?.link || !signed || info.version !== version || info.path !== signed.path || info.sha512 !== signed.sha512 ||
      info.files?.length !== signed.files.length || info.packages || info.files.some((file, i) => {
        const expected = signed.files[i];
        return file.url !== expected.url || file.size !== expected.size || file.sha512 !== expected.sha512;
      })) throw Error('The installer feed does not match the signed host release. Check again later.');
  return installer.link;
}

function installationResult(previous, running, ready) {
  const expected = previous?.pending_version;
  if (!expected) return null;
  const verified = ready && running === expected;
  return { expected, running, verified, error: verified ? null :
    'Update unconfirmed. Expected v' + expected + ', started v' + running + (ready ? '.' : ' without a ready UI.') };
}

module.exports = { checkUpdate, installationResult };
