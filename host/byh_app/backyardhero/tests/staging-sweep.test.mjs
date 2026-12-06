import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('staging sweep removes only old entries and never the new one', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'byh-staging-'));
  const { sweepStaging } = await import('../src/util/stagingSweep.js');
  const old = path.join(dir, '1_dongle');
  const recent = path.join(dir, '2_dongle');
  const keep = path.join(dir, '3_dongle');
  for (const d of [old, recent, keep]) {
    fs.mkdirSync(d);
    fs.writeFileSync(path.join(d, 'app.bin'), 'x');
  }
  const dayAgo = new Date(Date.now() - 25 * 60 * 60 * 1000);
  fs.utimesSync(old, dayAgo, dayAgo);
  fs.utimesSync(keep, dayAgo, dayAgo);
  try {
    assert.equal(sweepStaging({ keep, dir }), 1);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['2_dongle', '3_dongle']);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});
