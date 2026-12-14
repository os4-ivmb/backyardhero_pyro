import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getLatest } from '../src/util/firmwareLatest.js';
import { downloadImage } from '../src/util/firmwareImage.js';

test('legacy Omni is never offered for SX1280, and an invalid refresh leaves display-only data', async (t) => {
  const feed = { version: '36', link: 'https://backyard-hero.com/download/firmware/omni/byh_omni_v36.bin' };
  const stub = t.mock.method(globalThis, 'fetch', async () => Response.json(feed));
  const nrf = await getLatest('omni', { radio: 'nrf24' });
  assert.equal(nrf.version, 36);
  assert.equal(nrf.sha256.length, 64);
  assert.equal((await getLatest('omni', { radio: 'sx1280' })).available, false);
  stub.mock.mockImplementation(async () => Response.json({ ...feed, link: 'https://example.invalid/other.bin' }));
  assert.equal((await getLatest('omni', { force: true })).stale, true);
  assert.equal((await getLatest('omni')).stale, true);
});

test('firmware response length is bounded before staging', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(Buffer.alloc(3)));
  await assert.rejects(downloadImage({ size: 2 }), /Oversized/);
  await assert.rejects(downloadImage({ size: 4 }), /Incomplete/);
  assert.equal((await downloadImage({ size: 3 })).length, 3);
});
