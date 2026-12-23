import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { validateDeviceType } from '../src/util/dmx.js';
import { dmxProposeSchema, dmxSearchSchema, movementGaps, proposeDmx, searchDmx } from '../src/util/mcp/inventory/dmx.js';

const channel = (does, extra = {}) => ({ name: does, does, rest: 0, ...extra });
const basic = { name: '1CH', channels: [channel('dimmer')] };
const fixture = { manufacturer: 'Arc', model: 'Spot 6', kind: 'moving-head', modes: [basic] };
const preview = (channels, groups) => proposeDmx([], { ...fixture, modes: [{ name: 'Main', channels, groups }] });
const wheel = channel('wheel', { ranges: [
  { from: 0, to: 19, label: 'Off', step: true },
  { from: 20, to: 249, label: 'Prism', step: true },
  { from: 250, to: 255, label: 'Motor reset', step: false, risky: false },
] });

test('DMX tool inputs are strict JSON schemas, with no address, receiver, private metadata or command fields', () => {
  for (const schema of [dmxSearchSchema, dmxProposeSchema]) {
    const json = z.toJSONSchema(schema, { io: 'input' });
    assert.equal(json.type, 'object');
    assert.equal(json.additionalProperties, false);
  }
  assert.equal(dmxSearchSchema.safeParse({ receiver: 12 }).success, false);
  assert.equal(dmxProposeSchema.safeParse({ ...fixture, library: {} }).success, false);
  assert.throws(() => preview([channel('r', { address: 1 })]), /address/);
  assert.throws(() => preview([channel('r', { rest: 256 })]));
  assert.throws(() => preview([channel('r', { rest: '0' })]));
});

test('transcribing manual tables proposes reviewed groups and keeps the source evidence out of BYH storage', () => {
  const channels = [
    channel('dimmer', { number: 1 }), channel('r', { section: 'Center', page: 5 }),
    channel('r', { section: 'Arms' }), channel('g', { section: 'Center' }), channel('g', { section: 'Arms' }),
    channel('pan', { rest: 128 }), channel('panFine'),
  ];
  const review = proposeDmx([], { ...fixture, manual: 'Arc Rev B', modes: [basic, { name: '7CH', page: '4–5', channels }] });
  assert.equal(review.before, null);
  assert.equal(review.after.id, 'arc/spot-6');
  assert.deepEqual(review.blockers, []);
  assert.equal(validateDeviceType(review.after), null);
  const [center, arms, position] = review.after.modes[1].groups;
  assert.deepEqual(center.channels, { r: 2, g: 4 });
  assert.deepEqual(arms.channels, { r: 3, g: 5 });
  assert.deepEqual(arms.opens, [{ channel: 1, value: 255 }]);
  assert.deepEqual([position.pan.channel, position.pan.fine], [6, 7]);
  assert.match(review.warnings.join(' '), /Arc Rev B.*page 4–5.*page 5.*default travel/);
  assert.doesNotMatch(JSON.stringify(review.after), /Arc Rev B|"page"|"section"|"number"/);
});

test('a user-specified map needs no manual or page and retains the usual review checks', () => {
  const custom = { ...fixture, source: 'user', manufacturer: 'Custom', model: 'My lamp', kind: 'dimmer' };
  const review = proposeDmx([], custom);
  assert.deepEqual(review.blockers, []);
  assert.match(review.warnings.join(' '), /user supplied the channel map/i);
  assert.doesNotMatch(review.warnings.join(' '), /manual|page/i);
  assert.equal(validateDeviceType(review.after), null);
  assert.equal(Object.hasOwn(review.after, 'source'), false);

  const incomplete = proposeDmx([], { ...custom, modes: [{ name: 'Main', channelCount: 2,
    channels: [channel('dimmer', { rest: undefined })] }] });
  assert.match(incomplete.blockers.join(' '), /2 channels.*confirmed resting value/);
  assert.equal(incomplete.after.modes[0].channels[0].rest, null);
  const unsafe = proposeDmx([], { ...custom, modes: [{ name: '1CH', channels: [{ ...wheel, rest: 255 }] }] });
  assert.match(unsafe.blockers.join(' '), /rests in a service range/);
});

test('DMX schema distinguishes matched manuals and explicit channel maps and asks for clarification', () => {
  const { properties } = z.toJSONSchema(dmxProposeSchema, { io: 'input' });
  assert.deepEqual(properties.source.enum, ['manual', 'user']);
  assert.match(properties.source.description, /instruction manual.*every channel/);
  assert.match(properties.model.description, /asking.*ambiguous/);
  const { channels } = properties.modes.items.properties;
  assert.match(channels.description, /Ask.*missing rows/);
  assert.match(channels.items.properties.page.description, /Omit for user/);
  assert.equal(dmxProposeSchema.safeParse({ ...fixture, source: 'guess' }).success, false);
});

test('unknowns and missing bytes require review. An explicit zero is valid', () => {
  const review = proposeDmx([], { ...fixture, unknowns: ['Check model suffix'],
    modes: [{ name: 'Main', channelCount: 3, channels: [channel('r', { rest: null }), { name: 'White', does: 'w' }] }] });
  assert.match(review.blockers.join(' '), /Check model suffix.*3 channels.*channel 1.*channel 2/);
  assert.equal(review.after.modes[0].channels[0].rest, null);
  assert.deepEqual(preview([channel('dimmer')]).blockers, []);
  assert.throws(() => preview([channel('r', { number: 2 })]), /in order/);
  assert.throws(() => proposeDmx([], { ...fixture, modes: [basic, { ...basic, name: '1ch' }] }), /Duplicate/);
});

test('service settings are excluded from suggestions and block unsafe rest, choice, levels and automatic opens', () => {
  const review = preview([wheel]);
  const mode = review.after.modes[0];
  assert.deepEqual(review.blockers, []);
  assert.deepEqual(mode.groups[0].options.map(o => o.value), [0, 20]);
  assert.deepEqual(mode.channels[0].ranges[2], { ...wheel.ranges[2], risky: true, step: true });
  assert.match(preview([{ ...wheel, rest: 250 }]).blockers.join(' '), /rests in a service range/);
  const choice = { ...mode.groups[0], options: [{ label: 'Hidden reset', value: 255 }] };
  assert.match(preview([wheel], [choice]).blockers.join(' '), /service range/);
  const service = channel('wheel', { name: 'Reset', ranges: [
    { from: 0, to: 229, label: 'No reset', step: true },
    { from: 230, to: 255, label: 'Reset', step: true },
  ] });
  assert.deepEqual(preview([service]).blockers, []);
  assert.match(preview([channel('wheel')], [choice]).blockers.join(' '), /service command/);
  const dimmer = { ...wheel, does: 'dimmer' };
  const blocked = preview([dimmer, channel('r')]).blockers.join(' ');
  assert.match(blocked, /Color reaches a service range/);
  assert.match(blocked, /Light output reaches a service range/);
  assert.throws(() => preview([wheel], [{ ...choice, channel: 2 }]), /outside/);
  assert.throws(() => preview([{ ...wheel, ranges: [wheel.ranges[0], wheel.ranges[0]] }]), /overlapping/);
  assert.throws(() => preview([{ ...wheel, ranges: [{ ...wheel.ranges[0], from: 21 }] }]), /reversed/);
});

test('a manual can override suggested movement limits and typed group settings', () => {
  const groups = [{ id: 'p', name: 'Movement', type: 'position', tilt: { channel: 1, fine: 2, min: -90, max: 90 } }];
  const review = preview([channel('tilt'), channel('tiltFine')], groups);
  assert.deepEqual(review.after.modes[0].groups, groups);
  assert.deepEqual(review.warnings, []);
  assert.deepEqual(review.blockers, []);
});

test('an explicit update preserves unrelated modes, provenance and receiver-facing names without mutating the source', () => {
  const old = { ...proposeDmx([], { ...fixture, modes: [basic, { name: 'Other', channels: [channel('fan')] }] }).after,
    library: { receipt: 'private' }, rdm: { manufacturer: 7, model: 9 } };
  const snapshot = structuredClone(old);
  assert.throws(() => proposeDmx([old], { ...fixture, model: 'SPOT-6' }), /already exists/);
  assert.throws(() => proposeDmx([old], { ...fixture, id: 'gone' }), /no longer exists/);
  assert.throws(() => proposeDmx([old], { ...fixture, id: old.id, model: 'Different' }), /must match/);
  const result = proposeDmx([old], { ...fixture, id: old.id, modes: [
    { name: '1ch', channels: [channel('dimmer', { name: 'LED' })] }, { ...basic, name: 'New' },
  ] });
  assert.deepEqual(result.before, snapshot);
  assert.deepEqual(old, snapshot);
  assert.deepEqual(result.after.modes.map(m => m.name), ['1CH', 'Other', 'New']);
  assert.equal(result.after.modes[0].channels[0].name, 'LED');
  assert.deepEqual(result.after.modes[1], old.modes[1]);
  assert.deepEqual(result.after.rdm, old.rdm);
  assert.deepEqual(result.after.library, old.library);
  assert.match(result.warnings.join(' '), /receivers/);
  assert.doesNotMatch(result.warnings.join(' '), /3D preview/);
});

test('search is paginated, scoped to public device fields and only expands the requested channel map', () => {
  const first = { ...proposeDmx([], fixture).after, library: { receipt: 'private' }, extra: 'secret' };
  const second = proposeDmx([], { ...fixture, model: 'Bar', kind: 'bar' }).after;
  const types = [first, second];
  const result = searchDmx(types, { query: '1CH arc', limit: 1, offset: 1 });
  assert.equal(result.total, 2);
  assert.deepEqual(result.items[0].modes, [{ name: '1CH', channelCount: 1 }]);
  assert.equal(searchDmx(types, { kind: 'bar' }).total, 1);
  const detail = searchDmx(types, { id: first.id });
  assert.equal(detail.items[0].modes[0].channels[0].does, 'dimmer');
  assert.doesNotMatch(JSON.stringify([result, detail]), /private|secret/);
});

// A mover with two arms on one color, and a white lamp behind its own dimmer.
const arms = { name: 'Main', channels: ['pan', 'tilt', 'tilt', 'dimmer', 'r', 'g', 'dimmer'].map(does => channel(does)), groups: [
  { id: 'c', name: 'Arms', type: 'color', channels: { r: 5, g: 6 }, opens: [{ channel: 4, value: 255 }] },
  { id: 'p', name: 'Turn', type: 'position', pan: { channel: 1, min: 0, max: 360 } },
  { id: 't1', name: 'Arm 1', type: 'position', tilt: { channel: 2, min: 0, max: 180 } },
  { id: 't2', name: 'Arm 2', type: 'position', tilt: { channel: 3, min: 0, max: 180 } },
  { id: 'l', name: 'Lamp', type: 'level', channel: 7, from: 0, to: 255 },
] };
const parts = [
  { name: 'Left arm', pattern: 'beam', angle: 2.5, color: 'Arms', pan: 'turn', tilt: 't1' },
  { name: 'Right arm', pattern: 'beam', color: 'c', pan: 'p', tilt: 'Arm 2' },
  { name: 'Lamp', pattern: 'glow', level: 'Lamp' },
];
const make = (extra = {}, types = []) => proposeDmx(types, { ...fixture, modes: [{ ...arms, ...extra }] });
const change = (type, mode) => proposeDmx([type], { ...fixture, id: type.id, modes: [{ name: 'main', ...mode }] });

test('preview parts are set by group ID or name and saved the way the 3D preview reads them', () => {
  const { after, blockers } = make({ preview_parts: parts });
  assert.deepEqual(blockers, []);
  assert.deepEqual(after.modes[0].sources, [
    { id: 's1', name: 'Left arm', pattern: 'beam', angle: 2.5, color: 'c', level: null, pan: 'p', tilt: 't1' },
    { id: 's2', name: 'Right arm', pattern: 'beam', angle: 4, color: 'c', level: null, pan: 'p', tilt: 't2' },
    { id: 's3', name: 'Lamp', pattern: 'glow', angle: null, color: null, level: 'l', pan: null, tilt: null },
  ]);
  const wrong = part => () => make({ preview_parts: [{ ...parts[0], ...part }] });
  assert.throws(wrong({ tilt: 'p' }), /cannot use p for tilt\. Choose from t1 \(Arm 1\), t2 \(Arm 2\)/);
  assert.throws(wrong({ color: 'Lamp' }), /cannot use Lamp for color/);
  assert.throws(wrong({ color: null }), /needs a color or level group/);
  assert.throws(wrong({ pattern: 'gobo' }));
  assert.throws(wrong({ angle: 400 }));
});

test('a search result can be edited and sent back, without the channels', () => {
  const saved = make().after;
  const [found] = searchDmx([saved], { id: saved.id }).items;
  assert.equal(found.modes[0].preview_automatic, true);
  assert.equal(Object.hasOwn(found.modes[0], 'sources'), false);
  const edited = found.modes[0].preview_parts.map(p => ({ ...p, pattern: 'spot', angle: 12 }));
  const review = change(saved, { preview_parts: edited });
  assert.deepEqual([review.warnings, review.blockers], [[], []]);
  const { sources, ...rest } = review.after.modes[0];
  assert.deepEqual(rest, saved.modes[0]);
  assert.ok(sources.length && sources.every(s => s.pattern === 'spot' && s.angle === 12));
  const [again] = searchDmx([review.after], { id: saved.id }).items;
  assert.equal(again.modes[0].preview_automatic, false);
  assert.deepEqual(again.modes[0].preview_parts, edited);
  assert.equal(Object.hasOwn(change(review.after, { preview_parts: null }).after.modes[0], 'sources'), false);
});

test('saved preview parts outlive a new channel map only while their groups still fit', () => {
  const saved = make({ preview_parts: parts }).after;
  assert.deepEqual(make({}, []).after.modes[0].sources, undefined);
  const same = change(saved, { channels: arms.channels, groups: arms.groups });
  assert.deepEqual(same.after.modes[0].sources, saved.modes[0].sources);
  // Correcting the travel keeps them too, and needs no channels.
  const groups = arms.groups.map(g => g.tilt ? { ...g, tilt: { ...g.tilt, max: 200 } } : g);
  const travel = change(saved, { groups });
  assert.deepEqual(travel.after.modes[0].sources, saved.modes[0].sources);
  assert.equal(travel.after.modes[0].groups[2].tilt.max, 200);
  // The same ID on another channel is another part of the light.
  const moved = change(saved, { groups: arms.groups.map(g => g.id === 't1' ? { ...g, tilt: { ...g.tilt, channel: 1 } } : g) });
  assert.equal(moved.after.modes[0].sources, undefined);
  assert.match(moved.warnings.join(' '), /Main loses its 3D preview parts/);
  assert.throws(() => change(saved, {}), /nothing to change/);
  assert.throws(() => change(saved, { name: 'Other', preview_parts: parts }), /complete channel list/);
  assert.throws(() => make({ channels: undefined }), /complete channel list/);
});

test('the agent hears about movements the preview cannot follow', () => {
  const gaps = extra => movementGaps(make(extra).after, { modes: [arms] });
  assert.deepEqual(gaps(), []);
  // Suggested groups cover one tilt only.
  assert.match(gaps({ groups: undefined }).join(), /^Main, channel 3 \(tilt\) is in no tilt group/);
  const level = { id: 't2', name: 'Arm 2', type: 'level', channel: 3, from: 0, to: 255 };
  assert.match(gaps({ groups: arms.groups.map(g => g.id === 't2' ? level : g) }).join(), /channel 3 .*assumes 0 to 180°/);
});
