import assert from 'node:assert/strict';
import test from 'node:test';
import {
  addressProblem, addressRows, channelText, colorName, compareFixtures, defaultValue, deviceTypeId, dmxBoardStatus,
  endings, firstFreeAddress, homeBytes, homeDegrees, identifyLook, lookName, lookOverlaps, lookProblem,
  lookSeconds, newLookGroup, placeLooks, reportsDmx, resolveFixtures, savedFixture, showCopy, showFixture,
  suggestGroups, typeOutdated, validateDeviceType,
} from '../src/util/dmx.js';
import { dmxIndexRow, publicDeviceType, readDmxIndex, searchDmxLibrary } from '../src/util/dmxLibrary.js';
import { fixturesProblem } from '../src/util/dmxFixtures.js';
import {
  availableDevicesFromShowReceivers, buildShowReceiverCueMap, showReceiverScopeIdents, verifyShowReceivers,
} from '../src/util/showReceivers.js';
import { computeShowStats } from '../src/util/showStats.js';
import { computeShowWarnings } from '../src/util/showWarnings.js';

const ch = (does, rest = 0, ranges = []) => ({ name: does, does, rest, ranges });
const channels = [
  ch('pan', 128), ch('panFine'), ch('tilt', 64), ch('tiltFine'), ch('speed'),
  ch('shutter', 0, [
    { from: 0, to: 7, label: 'Closed', step: true }, { from: 8, to: 134, label: 'Light output', step: false },
    { from: 135, to: 239, label: 'Strobe', step: false }, { from: 240, to: 255, label: 'Open', step: true },
  ]),
  ch('r'), ch('g'), ch('b'), ch('w'),
  ch('wheel', 0, [{ from: 0, to: 9, label: 'None', step: true }, { from: 10, to: 99, label: 'Fast', step: true },
    { from: 250, to: 255, label: 'Reset', step: true, risky: true }]),
];
const head = {
  id: 'acme/mini-head', manufacturer: 'Acme', model: 'Mini Head', kind: 'moving-head',
  modes: [{ name: '11-channel', channels, groups: suggestGroups(channels) }],
};
const fog = {
  id: 'acme/fog', manufacturer: 'Acme', model: 'Fog', kind: 'fogger',
  modes: [{ name: '1-channel', channels: [ch('fog')], groups: suggestGroups([ch('fog')]) }],
};
const types = { [head.id]: head, [fog.id]: fog };
const saved = [
  { id: 'f1', name: 'Left', address: 1, type: head.id, mode: '11-channel', uid: null },
  { id: 'f2', name: 'Fog', address: 20, type: fog.id, mode: '1-channel', uid: null },
];
const [left, fogger] = resolveFixtures(saved, types);
const entry = { id: 'RX12', kind: 'dmx', fixtures: [left, fogger].map(showFixture) };

test('groups are suggested from what the channels do', () => {
  assert.equal(validateDeviceType(head), null);
  assert.deepEqual(head.modes[0].groups.map((g) => [g.name, g.type]), [
    ['Color', 'color'], ['Position', 'position'], ['Light output', 'level'], ['Strobe', 'level'], ['wheel', 'choice'],
  ]);
  const [color, position, output, , macro] = head.modes[0].groups;
  assert.deepEqual(color.channels, { r: 7, g: 8, b: 9, w: 10 });
  assert.deepEqual(color.opens, [{ channel: 6, value: 255 }]);
  assert.deepEqual(position.pan, { channel: 1, fine: 2, min: 0, max: 540 });
  assert.deepEqual([output.from, output.to], [8, 134]);
  // A reset is never offered as a choice.
  assert.deepEqual(macro.options.map((o) => o.label), ['None', 'Fast']);
  assert.equal(fog.modes[0].groups[0].holdRequired, true);
});

test('a light bar gets one color group per section', () => {
  const groups = suggestGroups(['r', 'g', 'b', 'r', 'g', 'b'].map((d) => ch(d)));
  assert.deepEqual(groups.map((g) => [g.name, g.channels]), [
    ['Color 1', { r: 1, g: 2, b: 3 }], ['Color 2', { r: 4, g: 5, b: 6 }],
  ]);
});

test('a color opens both the dimmer and the shutter when a light has both', () => {
  const both = ['dimmer', 'shutter', 'r', 'g', 'b'].map((d) => ch(d));
  assert.deepEqual(suggestGroups(both)[0].opens, [{ channel: 1, value: 255 }, { channel: 2, value: 255 }]);
});

test('groups that set the same channel cannot be chosen together', () => {
  const twice = structuredClone(left);
  const [, , output] = twice.type.mode.groups;
  twice.type.mode.groups.push({ ...output, id: 'g9', name: 'Half' });
  const pick = (...ids) => ({ groups: ids.map((id) => newLookGroup(twice, twice.type.mode.groups.find((g) => g.id === id))) });
  assert.match(lookProblem(pick(output.id, 'g9'), twice), /same channel/);
  // A color only opens the dimmer, so setting both is fine.
  assert.equal(lookProblem(pick('g1', output.id), twice), null);
});

test('bad device types are refused with a reason', () => {
  const broken = (change) => { const t = structuredClone(head); change(t); return validateDeviceType(t); };
  assert.match(broken((t) => { t.model = ' '; }), /model/);
  assert.match(broken((t) => { t.modes = []; }), /mode/);
  assert.match(broken((t) => { t.modes[0].channels[2].rest = 300; }), /channel 3/);
  assert.match(broken((t) => { t.modes[0].groups[0].channels.r = 40; }), /outside 1 to 11/);
  assert.match(broken((t) => { t.modes[0].groups[2].to = 2; }), /upward/);
  assert.match(broken((t) => { t.modes.push(t.modes[0]); }), /two modes/);
  assert.equal(deviceTypeId({ manufacturer: 'U`King', model: 'Mini 25W!' }), 'u-king/mini-25w');
});

test('addresses: free rows, overlaps and the end of the line', () => {
  assert.deepEqual(addressRows([left, fogger]).map((r) => [r.from, r.to, !!r.free]), [
    [1, 11, false], [12, 19, true], [20, 20, false], [21, 512, true],
  ]);
  assert.equal(firstFreeAddress(8, [left, fogger]), 12);
  assert.equal(firstFreeAddress(9, [left, fogger]), 21);
  assert.equal(firstFreeAddress(512, [left]), null);
  assert.match(addressProblem(11, 4, [left, fogger]), /Left already uses 1 to 11/);
  assert.equal(addressProblem(5, 11, [left], 'f1'), null);
  assert.match(addressProblem(505, 11, []), /highest address is 502/);
  assert.match(addressProblem(NaN, 1, []), /1 to 512/);
  assert.equal(channelText([10, 7, 8, 9, 12]), '7 to 10, 12');
});

test('home is read from and written to the resting values', () => {
  const axis = head.modes[0].groups[1].pan;
  const degrees = homeDegrees(left, axis);
  assert.equal(degrees, 270);
  const bytes = homeBytes(axis, degrees);
  assert.ok(Math.abs((bytes[1] * 256 + bytes[2]) / 65535 * 540 - 270) < 0.01);
  assert.deepEqual(homeBytes({ channel: 3, fine: null, min: 0, max: 180 }, 180), { 3: 255 });
});

test('a look is as long as its longest group, with the trip home', () => {
  const [color, position] = head.modes[0].groups;
  const look = { fixture: 'f1', groups: [
    { ...newLookGroup(left, color), fadeMs: 1000, holdMs: 5000 },
    { ...newLookGroup(left, position), fadeMs: 2000, holdMs: 3000, then: 'home' },
  ] };
  assert.equal(lookSeconds(look), 7);
  assert.equal(lookProblem(look, left), null);
  assert.match(lookProblem({ groups: [] }, left), /at least one/);
  look.groups[0].holdMs = null;
  assert.match(lookProblem(look, left), /hold time/);
  assert.equal(lookProblem(look, left, { manual: true }), null);
  assert.equal(lookName(look, left), 'Red, pan 270°, tilt 45°');
  assert.deepEqual(endings(position), ['stay', 'home']);
});

test('fog always has an end, even by hand', () => {
  const group = fog.modes[0].groups[0];
  assert.deepEqual(endings(group), ['off']);
  const look = { fixture: 'f2', groups: [{ ...newLookGroup(fogger, group), holdMs: null }] };
  assert.match(lookProblem(look, fogger, { manual: true }), /hold time/);
  assert.equal(identifyLook(fogger), null);
});

test('identify gives light and nothing else', () => {
  const look = identifyLook(left);
  assert.deepEqual(look.groups.map((g) => g.group), ['g1']);
  assert.deepEqual(look.groups[0].value, { r: 255, g: 255, b: 255, w: 255 });
});

test('color names', () => {
  assert.equal(colorName({ r: 255 }), 'Red');
  assert.equal(colorName({ b: 255 }), 'Blue');
  assert.equal(colorName({ w: 255 }), 'White');
  assert.equal(colorName({ r: 255, g: 100 }), 'Orange');
  assert.equal(colorName({}), 'Black');
  assert.deepEqual(defaultValue(left, head.modes[0].groups[0]), { r: 255, g: 0, b: 0, w: 0 });
});

test('a show keeps its own copy of the device type', () => {
  assert.equal(entry.fixtures[0].type.mode.name, '11-channel');
  assert.equal(entry.fixtures[0].type.modes, undefined);
  assert.deepEqual(savedFixture(left), saved[0]);
  const changed = structuredClone(types);
  assert.equal(typeOutdated(entry.fixtures[0], changed), false);
  changed[head.id].modes[0].channels[0].rest = 1;
  assert.equal(typeOutdated(entry.fixtures[0], changed), true);
  assert.equal(typeOutdated(entry.fixtures[0], {}), false);
  assert.equal(showCopy(head, 'gone'), null);
});

test('the pre-load check compares the show with the receiver', () => {
  const rx = (fixtures) => ({ RX12: { enabled: true, cues: {}, fixtures } });
  assert.equal(verifyShowReceivers([entry], rx(saved)).hasWarning, false);

  const moved = verifyShowReceivers([entry], rx([{ ...saved[0], address: 31 }, saved[1]]));
  assert.equal(moved.hasError, false);
  assert.deepEqual(moved.results[0].fixtureIssues.map((i) => [i.kind, i.saved.address]), [['address', 31]]);

  const fewer = verifyShowReceivers([entry], rx([saved[0]]));
  assert.deepEqual(fewer.results[0].fixtureIssues.map((i) => i.kind), ['missing']);

  const more = verifyShowReceivers([entry], rx([...saved, { ...saved[1], id: 'f9', address: 40 }]));
  assert.equal(more.hasWarning, false);
  assert.deepEqual(more.results[0].extraFixtures.map((f) => f.id), ['f9']);

  assert.equal(verifyShowReceivers([entry], rx(null)).results[0].fixtureIssues[0].kind, 'role');
  assert.equal(verifyShowReceivers([entry], {}).hasError, true);
  // A light added by hand on each side is still the same light.
  assert.deepEqual(compareFixtures(entry, [{ ...saved[0], id: 'x' }, saved[1]]), { issues: [], extra: [] });
});

const item = (id, startTime, holdMs, group = 'g1') => ({
  id, type: 'DMX', zone: 'RX12', name: `Look ${id}`, startTime, duration: holdMs / 1000,
  dmx: { fixture: 'f1', groups: [{ group, value: {}, fadeMs: 0, holdMs, then: 'off' }] },
});

test('overlapping looks on one group are reported once, others are not', () => {
  assert.deepEqual(lookOverlaps([item('a', 0, 5000), item('b', 5, 5000)]), []);
  assert.deepEqual(lookOverlaps([item('a', 0, 5000), item('b', 2, 5000, 'g2')]), []);
  const [hit, ...rest] = lookOverlaps([item('b', 2, 1000), item('a', 0, 5000)]);
  assert.equal(rest.length, 0);
  assert.deepEqual([hit.first.id, hit.second.id], ['a', 'b']);
  const lost = { ...item('c', 20, 1000), dmx: { fixture: 'gone', groups: [] } };
  const warnings = computeShowWarnings([item('a', 0, 5000), item('b', 2, 5000), lost], {}, { showReceivers: [entry] });
  assert.deepEqual(warnings.map((w) => w.kind), ['dmx-overlap', 'dmx-lost']);
  assert.match(warnings[0].title, /Left at 0:02/);
});

test('looks are not cues', () => {
  const list = [entry, { id: 'RX1', kind: 'native', cues: 8 }];
  assert.deepEqual(Object.keys(availableDevicesFromShowReceivers(list)), ['RX1']);
  assert.deepEqual(Object.keys(buildShowReceiverCueMap({}, list)), ['RX1']);
  assert.deepEqual(showReceiverScopeIdents({ showReceivers: list }), ['RX12', 'RX1']);
  const stats = computeShowStats({ display_payload: JSON.stringify([item('a', 0, 1), { type: 'CAKE_200G' }]) });
  assert.deepEqual([stats.cues, stats.looks, stats.nonShellItems], [1, 1, 1]);
});

test('saved fixtures are checked for shape', () => {
  assert.equal(fixturesProblem(saved), null);
  assert.equal(fixturesProblem([]), null);
  assert.match(fixturesProblem([saved[0], saved[0]]), /own id/);
  assert.match(fixturesProblem([{ ...saved[0], address: 513 }]), /1 to 512/);
  assert.match(fixturesProblem({}), /array/);
});

test('a live receiver only counts as DMX while it says so', () => {
  assert.equal(reportsDmx({}), null);
  assert.equal(reportsDmx({ status: { lmt: 90000 } }), false);
  assert.equal(reportsDmx({ status: { lmt: 90000 }, dmx: { at: 89000 } }), true);
  assert.equal(reportsDmx({ status: { lmt: 90000 }, dmx: { at: 60000 } }), false);
});

test('a pre-DMX base can forward the DMX role without frame or fault reports', () => {
  const live = { status: { lmt: 90000, stateFlags: 0x20, cuesAvailable: 0 } };
  assert.deepEqual(dmxBoardStatus(live, false), { detected: true, telemetry: null });
  assert.equal(reportsDmx({ ...live, fixtures: null }), true);
  assert.equal(reportsDmx({ status: { stateFlags: 0x20 } }), null);
  assert.equal(reportsDmx({ fixtures: [], status: { lmt: 90000, cuesAvailable: 0, stateFlags: 0x41 } }), false);
});

test('DMX presence and usable telemetry change independently', () => {
  const status = { lmt: 90000, stateFlags: 0x21 };
  const dmx = { at: 89500, fps: 40, state: 3, fault: 0 };
  assert.deepEqual(dmxBoardStatus({ status, dmx }, true), { detected: true, telemetry: dmx });
  assert.deepEqual(dmxBoardStatus({ status, dmx }, false), { detected: true, telemetry: null });
  assert.deepEqual(dmxBoardStatus({ status, dmx: { ...dmx, at: 85000 } }, true), { detected: true, telemetry: null });
  assert.deepEqual(dmxBoardStatus({ status: { ...status, stateFlags: 0 }, dmx }, true), { detected: false, telemetry: null });
});

test('looks changed outside the builder keep the rest of the show as saved', () => {
  const cue = { id: 4, type: 'CAKE_200G', zone: 'RX1', target: 2, startTime: 1, duration: 3, itemId: 9 };
  const look = { id: 7, type: 'DMX', zone: 'RX2', startTime: 2, duration: 1, delay: 0, name: 'Red', stepId: 's1', dmx: { fixture: 'f1', groups: [] } };
  const made = { type: 'DMX', zone: 'RX2', startTime: 5, duration: 2, name: 'Blue', dmx: { fixture: 'f2', groups: [] } };
  // The dialog hands back the item with its inventory fields filled in.
  const edited = { ...look, name: 'Green', startTime: 3, image: 'from inventory' };
  assert.deepEqual(placeLooks([cue, look], [made], edited), [cue, { ...look, name: 'Green', startTime: 3 }, { ...made, id: 8 }]);
  assert.deepEqual(placeLooks([], [made]), [{ ...made, id: 0 }]);
});

test('the library lists, finds and strips a device type', () => {
  const type = { manufacturer: 'Garden', model: 'Par 7', kind: 'par', id: 'garden/par-7', library: { id: 'x', receipt: 'private' }, modes: [{
    name: '3-channel', channels: ['r', 'g', 'b'].map((does) => ({ name: does, does, rest: 0, ranges: [], note: 'private' })), groups: [] }] };
  const shared = publicDeviceType(type);
  assert.doesNotMatch(JSON.stringify(shared), /private|garden\/par/);
  assert.deepEqual(publicDeviceType(shared), shared);
  const id = 'd' + 'A'.repeat(43);
  const rows = readDmxIndex({ version: 1, rows: [dmxIndexRow({ id, type: shared, tested: true })] });
  assert.equal(searchDmxLibrary(rows, { q: 'par garden', kind: 'par' })[0].tested, true);
  assert.equal(searchDmxLibrary(rows, { q: 'garden', manufacturer: 'Other' }).length, 0);
  assert.throws(() => publicDeviceType({ ...type, modes: [] }), /Add at least one mode/);
  assert.throws(() => readDmxIndex({ version: 1, rows: [['bad']] }));
});
