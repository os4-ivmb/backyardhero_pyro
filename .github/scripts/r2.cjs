// The object key is the public path without its leading slash. Keep spaces in
// the key itself. The SDK and the public URL each encode them once.
const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
const { S3Client, GetObjectCommand, PutObjectCommand } = require('@aws-sdk/client-s3');

const types = {
  '.exe': 'application/octet-stream',
  '.dmg': 'application/octet-stream',
  '.zip': 'application/zip',
  '.blockmap': 'application/octet-stream',
  '.bin': 'application/octet-stream',
};
const firmware = { receiver: 'os4_receiver', dongle: 'os4_dongle', omni: 'byh_omni' };

function isAsset(key) {
  if (/[\\\x00-\x1f?#]/.test(key)) return false;
  if (/^download\/desktop\/[^./][^/]*\.(exe|dmg|zip|blockmap)$/.test(key)) return true;
  // Leave mutable aliases (e.g. latest.bin) out of the immutable bucket.
  return Object.entries(firmware).some(([device, project]) =>
    key.startsWith('download/firmware/' + device + '/' + project + '_v') &&
    /^download\/firmware\/[^/]+\/[^/]+\.bin$/.test(key));
}

function openBucket(env) {
  for (const name of ['R2_ACCOUNT_ID', 'R2_BUCKET', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY']) {
    if (!env[name]?.trim()) throw Error('Missing ' + name + ' for release uploads');
  }
  if (!/^[a-f0-9]{32}$/.test(env.R2_ACCOUNT_ID)) throw Error('Invalid R2_ACCOUNT_ID');
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(env.R2_BUCKET)) throw Error('Invalid R2_BUCKET');
  const client = new S3Client({
    region: 'auto',
    endpoint: 'https://' + env.R2_ACCOUNT_ID + '.r2.cloudflarestorage.com',
    forcePathStyle: true,
    credentials: { accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY },
    requestChecksumCalculation: 'WHEN_REQUIRED',
  });
  return { client, bucket: env.R2_BUCKET };
}

async function sha256(stream) {
  const hash = crypto.createHash('sha256');
  for await (const bytes of stream) hash.update(bytes);
  return hash.digest('hex');
}

// Check R2 itself even if a CDN still holds the old bytes. Never replace a
// version on retry. A concurrent creator must also have written the same bytes.
async function syncAsset({ client, bucket }, key, file, verifyOnly = false) {
  if (!isAsset(key)) throw Error('Unexpected R2 release path ' + key);
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || !stat.size) throw Error('Missing or empty release file ' + key);
  const expected = await sha256(fs.createReadStream(file));
  const object = { Bucket: bucket, Key: key };
  const read = () => client.send(new GetObjectCommand(object));
  let remote;
  try {
    remote = await read();
  } catch (error) {
    if (verifyOnly || error.name !== 'NoSuchKey') throw error;
    const body = fs.createReadStream(file);
    try {
      await client.send(new PutObjectCommand({
        ...object, Body: body, ContentLength: stat.size, IfNoneMatch: '*',
        ContentType: types[path.extname(key)],
        CacheControl: 'public, max-age=31536000, immutable',
      }));
    } catch (writeError) {
      if (writeError.$metadata?.httpStatusCode !== 412) throw writeError;
    } finally {
      body.destroy();
    }
    remote = await read();
  }
  if (await sha256(remote.Body) !== expected) throw Error('R2 bytes differ for ' + key);
  console.log('Verified R2 object', key);
}

module.exports = { isAsset, openBucket, syncAsset };
