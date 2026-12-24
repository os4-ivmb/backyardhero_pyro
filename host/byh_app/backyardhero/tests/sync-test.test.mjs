import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import test from 'node:test';

import { CLICK_TRACKS, SYNC_TEST, formatOffset, syncTestClock } from '../src/util/syncTest.js';

const at = (path) => new URL(path, import.meta.url);

test('the console, the daemon and the click track use the same beat', () => {
  const daemon = readFileSync(at('../../../pythings/pc_daemon/protocol_handler/sync_test.py'), 'utf8');
  const num = (name) => Number(daemon.match(new RegExp(`^${name} = (\\d+)`, 'm'))[1]);
  assert.equal(num('BPM'), SYNC_TEST.bpm);
  assert.equal(num('INTERVAL_MS'), 60000 / SYNC_TEST.bpm);
  assert.equal(num('FIRST_BEAT_MS'), SYNC_TEST.firstBeatMs);
  assert.equal(num('MAX_DURATION_S'), SYNC_TEST.maxSec);
  const [track] = CLICK_TRACKS;
  assert.ok(track.durationSec >= SYNC_TEST.maxSec + SYNC_TEST.firstBeatMs / 1000);
  // 128 kbit/s: the file really is as long as it says.
  assert.ok(Math.abs(statSync(at(`../public${track.url}`)).size / 16000 - track.durationSec) < 0.2);
});

test('counts down to the first beat, then to the end', () => {
  const run = { sst: 100_000, first_ms: 750, interval_ms: 750, count: 40 };
  assert.deepEqual(syncTestClock(run, 96_000), { startsIn: 5, left: 30 });
  assert.deepEqual(syncTestClock(run, 110_750), { startsIn: 0, left: 20 });
  assert.deepEqual(syncTestClock(run, 200_000), { startsIn: 0, left: 0 });
});

test('formats an offset', () => {
  assert.deepEqual([50, 0, -150].map(formatOffset), ['+50 ms', '0 ms', '−150 ms']);
});
