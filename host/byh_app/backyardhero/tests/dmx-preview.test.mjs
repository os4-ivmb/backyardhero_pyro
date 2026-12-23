import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { showFixture, typeOutdated } from '../src/util/dmx.js';
import { compileLevels } from '../src/util/dmxLevels.js';
import { publicDeviceType } from '../src/util/dmxLibrary.js';
import { fixtureSources, sourcesProblem, suggestSources } from '../src/util/dmxSources.js';
import { groundPool, visibleSpan } from '../src/components/simulation/drawLights.js';
import { openness, sourceAt } from '../src/util/simulation/lights.js';
import { buildScene } from '../src/util/simulation/scene.js';

const daemon = JSON.parse(readFileSync(new URL('./fixtures/dmx-levels.json', import.meta.url)));

test('preview levels match what the daemon sends', () => {
  const channels = daemon.fixtures.flatMap((f) => f.type.mode.channels.map((_, i) => f.address + i));
  let checked = 0;
  for (const [n, { looks, times, levels }] of daemon.cases.entries()) {
    const { levelAt } = compileLevels(daemon.fixtures, looks.map(([start, look]) => ({ start, look })));
    // Backward, since scrubbing asks in any order.
    for (let i = times.length - 1; i >= 0; i--) {
      const got = channels.map((ch) => levelAt(ch, times[i]));
      assert.deepEqual(got, [...Buffer.from(levels[i], 'hex')], `show ${n} at ${times[i]} ms`);
      checked += got.length;
    }
  }
  assert.ok(checked > 40000);
});

const ch = (does, name = does, rest = 0, ranges = []) => ({ name, does, rest, ranges });
// The KTV in the wiki's setup guide: a pan that turns everything, two arms that tilt apart and
// share a color, and one of those tilts saved as a plain level.
const ktv = {
  id: 'ktv/laser-light-rgbw', manufacturer: 'KTV', model: 'Laser Light RGBW', kind: 'moving-head', modes: [{
    name: 'Main',
    channels: [ch('pan'), ch('speed'), ch('tilt', 'Arm 1 Tilt'), ch('tilt', 'Arm 2 Tilt'), ch('dimmer'), ch('strobe'),
      ...['r', 'g', 'b', 'w', 'r', 'g', 'b', 'w', 'r', 'g'].map((c) => ch(c)), ch('other'), ch('speed'), ch('other')],
    groups: [
      { id: 'g1', name: 'Center Ball Color', type: 'color', channels: { r: 7, g: 8, b: 9, w: 10 }, opens: [{ channel: 5, value: 255 }] },
      { id: 'g2', name: 'Arms Color', type: 'color', channels: { r: 11, g: 12, b: 13, w: 14 }, opens: [{ channel: 5, value: 255 }] },
      { id: 'g3', name: 'Laser Color', type: 'color', channels: { r: 15, g: 16 }, opens: [{ channel: 5, value: 255 }] },
      { id: 'g5', name: 'Light output', type: 'level', channel: 5, from: 0, to: 255 },
      { id: 'g4', name: 'Unit Position', type: 'position', pan: { channel: 1, fine: null, min: 0, max: 360 } },
      { id: 'g7', name: 'Arm 2 Tilt', type: 'position', tilt: { channel: 4, fine: null, min: 0, max: 180 } },
      { id: 'g8', name: 'Arm 1 Tilt', type: 'level', channel: 3, from: 0, to: 255 },
    ],
  }],
};
const [mode] = ktv.modes;
const light = (extra = {}) => ({ id: 'f1', name: 'KTV', address: 1, type: { ...ktv, modes: undefined, mode }, ...extra });
const use = (group, value, holdMs = 2000, fadeMs = 0, then = 'off') => ({ group, value, fadeMs, holdMs, then });
const item = (startTime, ...groups) => ({ type: 'DMX', zone: 'RX303', startTime, duration: 2, dmx: { fixture: 'f1', groups } });
const sceneOf = (items, fixtures = [light()], more = {}) => buildScene({
  items, showReceivers: [{ id: 'RX303', kind: 'dmx', fixtures }], ...more,
});
const partAt = (scene, name, time) => {
  const [l] = scene.lights;
  return sourceAt(l, l.sources.find((s) => s.name === name), time);
};
const near = (got, want) => Object.entries(want).forEach(([k, v]) => assert.ok(Math.abs(got[k] - v) < 0.02, `${k}: ${got[k]} is not ${v}`));

test('parts are worked out from the groups, two arms from one color', () => {
  const parts = suggestSources(ktv, mode);
  assert.deepEqual(parts.map(({ name, pattern, color, pan, tilt }) => [name, pattern, color, pan, tilt]), [
    ['Center Ball Color', 'beam', 'g1', 'g4', null],
    ['Arm 2', 'beam', 'g2', 'g4', 'g7'], ['Arm 1', 'beam', 'g2', 'g4', 'g8'],
    ['Laser Color', 'beam', 'g3', 'g4', null],
  ]);
  assert.equal(sourcesProblem(parts), null);
});

test('a lamp behind a dimmer is found next to an LED strip', () => {
  const head = { kind: 'moving-head', model: 'BSW200' };
  const parts = suggestSources(head, {
    channels: [ch('pan'), ch('tilt'), ch('dimmer'), ch('r'), ch('g'), ch('b')],
    groups: [
      { id: 'p', name: 'Position', type: 'position', pan: { channel: 1, min: 0, max: 540 }, tilt: { channel: 2, min: 0, max: 270 } },
      { id: 'd', name: 'Light output', type: 'level', channel: 3, from: 0, to: 255 },
      { id: 'c', name: 'LED Strip Color', type: 'color', channels: { r: 4, g: 5, b: 6 } },
    ],
  });
  assert.deepEqual(parts.map(({ pattern, color, level, tilt }) => [pattern, color, level, tilt]),
    [['beam', null, 'd', 'p'], ['glow', 'c', null, 'p']]);
});

test('a look lights only its part, for as long as it runs', () => {
  const scene = sceneOf([item(5, use('g1', { b: 255 }))]);
  assert.equal(scene.duration, 7);
  assert.equal(partAt(scene, 'Center Ball Color', 4.9), null);
  const on = partAt(scene, 'Center Ball Color', 6);
  assert.deepEqual([on.rgb, on.level], [[0, 0, 255], 1]);
  near(on.direction, { x: 0, y: 1, z: 0 });
  assert.equal(partAt(scene, 'Arm 1', 6), null);
  assert.equal(partAt(scene, 'Center Ball Color', 7), null);
});

test('a color stays dark when its dimmer is held closed', () => {
  const scene = sceneOf([item(0, use('g1', { r: 255 }), use('g5', { level: 0 }))]);
  assert.equal(partAt(scene, 'Center Ball Color', 1), null);
  const half = sceneOf([item(0, use('g1', { r: 255 }), use('g5', { level: 50 }))]);
  assert.ok(Math.abs(partAt(half, 'Center Ball Color', 1).level - 0.5) < 0.01);
});

test('arms tilt apart and pan turns them, from a straight up zero', () => {
  const scene = sceneOf([
    item(0, use('g2', { w: 255 }, 9000), use('g7', { tilt: 180 }, 1000, 2000, 'stay'), use('g8', { level: 50 }, 9000)),
    item(4, use('g4', { pan: 90 }, 1000, 0, 'stay')),
  ]);
  near(partAt(scene, 'Arm 2', 0).direction, { y: 0, z: -1 });
  near(partAt(scene, 'Arm 2', 1).direction, { y: 1 });
  near(partAt(scene, 'Arm 2', 3).direction, { x: 0, y: 0, z: 1 });
  near(partAt(scene, 'Arm 1', 3).direction, { y: 1 });
  near(partAt(scene, 'Arm 2', 5).direction, { x: 1, y: 0, z: 0 });
});

test('a set zero, a flip and hanging change where a light points', () => {
  const looks = [item(0, use('g2', { w: 255 }), use('g7', { tilt: 60 }, 1000, 0, 'stay'))];
  const at = (place) => partAt(sceneOf(looks, [light({ place })]), 'Arm 2', 0.5).direction;
  near(at({ axes: { 'g7.tilt': { zero: 60 } } }), { x: 0, y: 1, z: 0 });
  near(at({ axes: { 'g7.tilt': { zero: 30, flip: true } } }), { y: Math.cos(Math.PI / 6), z: -0.5 });
  near(at({ mount: 'hanging', axes: { 'g7.tilt': { zero: 30 } } }), { y: -Math.cos(Math.PI / 6), z: 0.5 });
});

test('shutter ranges say when a light is open', () => {
  const shutter = ch('shutter', 'Shutter', 0, [
    { from: 0, to: 7, label: 'Closed', step: true }, { from: 8, to: 134, label: 'Light output' },
    { from: 135, to: 239, label: 'Strobe' }, { from: 240, to: 255, label: 'Open', step: true }]);
  assert.deepEqual([0, 8, 71, 134, 200, 255].map((v) => openness(shutter, v)), [0, 0, 0.5, 1, 1, 1]);
});

test('lights stand at their receiver on the map and leave cue scenes alone', () => {
  const locations = { RX303: { lat: 40, lng: -100 }, RX1: { lat: 40, lng: -100.001 }, _audience: { lat: 39.999, lng: -100 } };
  const scene = sceneOf([item(0, use('g1', { r: 9 }))], undefined, { locations });
  assert.deepEqual(scene.pins.map((p) => [p.id, p.mapped]), [['RX303', true]]);
  assert.equal(scene.lights[0].pin, scene.pins[0]);
  assert.equal(scene.missing, 0);
  const bare = buildScene({ items: [item(0, use('g1', { r: 9 }))] });
  assert.deepEqual([bare.pins, bare.lights, bare.duration, bare.height], [[], [], 0, 1]);
});

test('how a light is drawn is shared, but never makes a show out of date', () => {
  const sources = suggestSources(ktv, mode);
  const drawn = { ...ktv, modes: [{ ...mode, sources }] };
  assert.equal(typeOutdated(light(), { [ktv.id]: drawn }), false);
  assert.equal(typeOutdated(light(), { [ktv.id]: { ...drawn, modes: [{ ...mode, groups: [] }] } }), true);
  assert.deepEqual(publicDeviceType(drawn).modes[0].sources, sources);
  assert.equal('sources' in publicDeviceType(ktv).modes[0], false);
  const wide = [{ ...sources[0], pattern: 'wash', angle: 60 }];
  assert.deepEqual(fixtureSources(light(), { [ktv.id]: { ...ktv, modes: [{ ...mode, sources: wide }] } }), wide);
  // A regrouped library entry no longer describes the copy in this show.
  const regrouped = { ...mode, sources: wide, groups: mode.groups.map((g) => (g.type === 'color'
    ? { ...g, channels: { r: 1 } } : g)) };
  assert.deepEqual(fixtureSources(light(), { [ktv.id]: { ...ktv, modes: [regrouped] } }), fixtureSources(light(), {}));
  const place = { heightFt: 3 };
  assert.deepEqual(showFixture(light({ place })).place, place);
  assert.equal('place' in showFixture(light()), false);
});

test('a beam is cut where it passes the viewer', () => {
  // In view up to 0.4 of the way along, or from there on.
  const [start, end] = visibleSpan((s) => ({ scale: s < 0.4 ? 1 : 0 }));
  assert.equal(start, 0);
  assert.ok(Math.abs(end - 0.4) < 0.001);
  assert.ok(Math.abs(visibleSpan((s) => ({ scale: s > 0.4 ? 1 : 0 }))[0] - 0.4) < 0.001);
  assert.deepEqual(visibleSpan(() => ({ scale: 1 })), [0, 1]);
  assert.equal(visibleSpan(() => ({ scale: 0 })), null);
});

test('a beam pointing down lights a patch of ground', () => {
  const at = { x: 2, y: 4, z: 1 };
  const pool = groundPool({ at, direction: { x: 0, y: -1, z: 0 }, half: Math.PI / 4 });
  for (const p of pool) assert.ok(Math.abs(Math.hypot(p.x - 2, p.z - 1) - 4) < 1e-9);
  assert.equal(groundPool({ at, direction: { x: 0, y: 1, z: 0 }, half: 0.2 }), null);
  // A flat, wide beam has an edge that never lands. It still has a finite pool.
  const flat = groundPool({ at, direction: { x: 0, y: -0.1, z: 0.995 }, half: 0.4 });
  assert.ok(flat.every((p) => Math.hypot(p.x - 2, p.z - 1) < 80));
});
