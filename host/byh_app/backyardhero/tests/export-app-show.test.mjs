import assert from 'node:assert/strict';
import test from 'node:test';
import { buildAppShow } from '../src/util/exportAppShow.js';

test('phone export includes only compact loadout metadata and keeps the v1 schedule', () => {
  const show = buildAppShow({
    id: 8,
    showReceivers: [{ id: 'RX4', label: 'Garden', cues: 16, image: 'large' }],
    items: [{ zone: 'RX4', target: 6, startTime: 3, delay: 0.25, type: 'CAKE_200G', multiple: 2, image: 'large' }],
  });
  assert.equal(show.version, 1);
  assert.deepEqual(show.showReceivers, [{ id: 'RX4', kind: 'native', label: 'Garden', cues: 16 }]);
  assert.deepEqual(show.cues, [{ zone: 'RX4', kind: 'native', target: 6, timeMs: 2750, type: 'CAKE_200G', multiple: 2 }]);
});

test('phone sequence export retains step order and omits unassigned items', () => {
  const show = buildAppShow({
    showConfig: { showType: 'manual_sequence', steps: [{ id: 'a' }, { id: 'b' }] },
    items: ['b', 'a', null].map((stepId, i) => ({ zone: '7', target: i + 1, stepId })),
  });
  assert.deepEqual(show.cues.map(c => [c.stepId, c.target, c.kind]), [['a', 2, 'bilusocn'], ['b', 1, 'bilusocn']]);
});
