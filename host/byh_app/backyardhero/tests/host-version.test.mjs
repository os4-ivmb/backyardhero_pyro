import test from 'node:test';
import assert from 'node:assert/strict';
import { hostOutOfDate } from '../src/util/hostVersion.js';

test('host update check', () => {
  assert.ok(hostOutOfDate('0.44.3', '0.44.4'));
  assert.ok(!hostOutOfDate('0.44.4', '0.44.4'));
  assert.ok(!hostOutOfDate('0.45.0', '0.44.4'));
  assert.ok(!hostOutOfDate(null, '0.44.4'));
  assert.ok(!hostOutOfDate('dev', '0.44.4'));
});

test('a release candidate waits for its finished version', () => {
  assert.ok(!hostOutOfDate('0.44.4.rc.1', '0.44.3'));
  assert.ok(hostOutOfDate('0.44.4.rc.1', '0.44.4'));
  assert.ok(hostOutOfDate('0.44.4-rc.1', '0.44.5'));
  assert.ok(!hostOutOfDate('0.44.3', '0.44.4.rc.1'));
});
