import assert from 'node:assert/strict';
import test from 'node:test';
import { cueHasContinuity, cueModules } from '../src/util/receiverCues.js';

const cues = (count) => Array.from({ length: count }, (_, i) => i + 1);
const targets = (modules) => modules.map(rows => rows.map(row => row.map(pin => pin.target)));

test('each physical module has outputs 5–8 above 1–4', () => {
  assert.deepEqual(targets(cueModules(cues(16))), [
    [[5, 6, 7, 8], [1, 2, 3, 4]],
    [[13, 14, 15, 16], [9, 10, 11, 12]],
  ]);
});

test('a card shows at most six modules per page and keeps the extra outputs', () => {
  const all = cues(64);
  const first = cueModules(all);
  const next = cueModules(all, 1);
  assert.equal(first.length, 6);
  assert.deepEqual(targets(first)[3], [[29, 30, 31, 32], [25, 26, 27, 28]]);
  assert.equal(next.length, 2);
  assert.deepEqual(next[1][0][3], { target: 64, index: 63 });
  assert.deepEqual([...first, ...next].flat(2).map(pin => pin.target).sort((a, b) => a - b), all);
});

test('partial modules and four-channel ranges show only existing outputs', () => {
  assert.deepEqual(cueModules([]), []);
  assert.deepEqual(targets(cueModules([9, 10, 11, 12])), [[[9, 10, 11, 12]]]);
  assert.deepEqual(targets(cueModules(cues(14)))[1], [[13, 14], [9, 10, 11, 12]]);
});

test('continuity follows the original output even with custom targets and page changes', () => {
  const pins = cueModules([11, 12, 13, 14, 15, 16, 17, 18]).flat(2);
  const connected = pins.filter(pin => cueHasContinuity([0b00010010, 0], pin.index));
  assert.deepEqual(connected.map(pin => pin.target), [15, 12]);

  const next = cueModules(cues(72), 1).flat(2);
  const blocks = [String(1n << 63n), '1'];
  assert.deepEqual(next.filter(pin => cueHasContinuity(blocks, pin.index)).map(pin => pin.target), [64, 65]);
  assert.equal(cueHasContinuity(blocks, 66), false);
  assert.equal(cueHasContinuity(undefined, 0), null);
  assert.equal(cueHasContinuity(['invalid', 0], 0), null);
});
