// DMX device types, fixtures and looks, as the app stores and edits them.
//
//   device type    { id, manufacturer, model, kind, rdm, modes: [{ name, channels, groups }] }
//   channel        { name, does, rest, ranges: [{ from, to, label, step, risky }] }
//   saved fixture  { id, name, address, type: "<device type id>", mode: "<mode name>", uid }
//   show fixture   { id, name, address, type: { id, manufacturer, model, kind, mode: { ... } }, place }
//   look           { fixture, groups: [{ group, value, fadeMs, holdMs, then }] }
//
// A receiver's fixtures name a device type in the library. A show carries its
// own copy, cut down to the mode in use, so a later correction never changes a
// finished show. Channel numbers in a device type count from 1 within the mode.
// A mode's `sources` and a show fixture's `place` are for the 3D preview
// (dmxSources.js).
//
// Turning looks into DMX levels happens in the daemon only (dmx_compile.py).

import { controlItems, controlText, cueNumber, isControlItem } from './control.js';

export const ITEM_TYPE_DMX = 'DMX';
export const RECEIVER_KIND_DMX = 'dmx';
export const UNIVERSE = 512;
// Fades and holds: 10 ms steps, up to what the receiver can count.
export const MAX_TIME_MS = 655350;

export const isDmxItem = (item) => item?.type === ITEM_TYPE_DMX;
export const isDmxEntry = (entry) => entry?.kind === RECEIVER_KIND_DMX;
// Items that fire a cue. Anything listing cues must leave looks and control
// actions out.
export const cueItems = (items) => (Array.isArray(items)
  ? items.filter((i) => !isDmxItem(i) && !isControlItem(i)) : []);
export const lookItems = (items) => (Array.isArray(items) ? items.filter(isDmxItem) : []);

export const DEVICE_KINDS = [
  { value: 'par', label: 'Par' },
  { value: 'moving-head', label: 'Moving head' },
  { value: 'bar', label: 'Light bar' },
  { value: 'strobe', label: 'Strobe' },
  { value: 'laser', label: 'Laser' },
  { value: 'fogger', label: 'Fog or haze' },
  { value: 'dimmer', label: 'Dimmer' },
  { value: 'other', label: 'Other' },
];
export const kindLabel = (kind) => DEVICE_KINDS.find((k) => k.value === kind)?.label || 'Other';

export const GROUP_TYPES = [
  { value: 'color', label: 'Color' },
  { value: 'position', label: 'Pan and tilt' },
  { value: 'level', label: 'Level' },
  { value: 'choice', label: 'Choice' },
  { value: 'custom', label: 'Custom' },
];

export const COLOR_PARTS = [
  { key: 'r', label: 'Red', rgb: [255, 0, 0] },
  { key: 'g', label: 'Green', rgb: [0, 255, 0] },
  { key: 'b', label: 'Blue', rgb: [0, 0, 255] },
  { key: 'w', label: 'White', rgb: [255, 255, 255] },
  { key: 'a', label: 'Amber', rgb: [255, 170, 0] },
  { key: 'uv', label: 'UV', rgb: [110, 0, 255] },
];

// What a channel does. Picking these is enough to suggest every group.
export const CHANNEL_ROLES = [
  { value: 'r', label: 'Red' }, { value: 'g', label: 'Green' }, { value: 'b', label: 'Blue' },
  { value: 'w', label: 'White' }, { value: 'a', label: 'Amber' }, { value: 'uv', label: 'UV' },
  { value: 'dimmer', label: 'Dimmer' }, { value: 'shutter', label: 'Dimmer and strobe' },
  { value: 'strobe', label: 'Strobe' },
  { value: 'pan', label: 'Pan' }, { value: 'panFine', label: 'Pan fine' },
  { value: 'tilt', label: 'Tilt' }, { value: 'tiltFine', label: 'Tilt fine' },
  { value: 'speed', label: 'Movement speed' }, { value: 'wheel', label: 'Color wheel, gobo or macro' },
  { value: 'fog', label: 'Fog or haze output' }, { value: 'fan', label: 'Fan' },
  { value: 'other', label: 'Other' },
];
export const roleLabel = (role) => CHANNEL_ROLES.find((r) => r.value === role)?.label || 'Other';

const num = (v, fallback = 0) => (Number.isFinite(Number(v)) && v !== '' && v !== null ? Number(v) : fallback);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
export const toByte = (v) => clamp(Math.round(num(v)), 0, 255);
export const toTimeMs = (v) => clamp(Math.round(num(v) / 10) * 10, 0, MAX_TIME_MS);
const list = (v) => (Array.isArray(v) ? v : []);

export function newId(prefix, taken = []) {
  const used = new Set(taken);
  let n = 1;
  while (used.has(`${prefix}${n}`)) n += 1;
  return `${prefix}${n}`;
}

export const slug = (text) =>
  String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
export const deviceTypeId = ({ manufacturer, model }) => `${slug(manufacturer)}/${slug(model)}`;
export const typeName = (type) =>
  [type?.manufacturer, type?.model].filter(Boolean).join(' ') || type?.id || 'Unknown light';

// --- Device types ---------------------------------------------------------

/** Groups worked out from what each channel does. The person confirms them.
 *  `sections` names the pixel each channel belongs to, for a light whose
 *  channel order alone does not tell (all reds, then all greens). */
export function suggestGroups(channels, sections = []) {
  const rows = list(channels).map((c, i) => ({ ...c, n: i + 1 }));
  const find = (role) => rows.filter((c) => c.does === role);
  const groups = [];
  const add = (group) => groups.push({ id: newId('g', groups.map((g) => g.id)), ...group });

  // What has to be open before a color shows anything. A light with both a
  // dimmer and a shutter stays dark if either is closed.
  const openAt = (c) => {
    const range = [/\bopen\b|\bon$/i, /light output|dimm|intensity/i]
      .map((name) => list(c.ranges).find((r) => name.test(r.label || ''))).find(Boolean);
    return num(range?.to, 255);
  };
  const pixelOf = (c) => sections[c.n - 1] ?? null;
  const opensFor = (pixel) => ['dimmer', 'shutter'].flatMap((role) => [
    find(role).find((c) => pixelOf(c) === null), pixel !== null && find(role).find((c) => pixelOf(c) === pixel),
  ]).filter(Boolean).map((c) => ({ channel: c.n, value: openAt(c) }));

  // Every repeat of a color starts another section of the same light.
  const colors = [];
  for (const c of rows) {
    if (!COLOR_PARTS.some((p) => p.key === c.does)) continue;
    const pixel = pixelOf(c);
    let section = colors.findLast((s) => s.pixel === pixel);
    if (!section || section.parts[c.does]) colors.push((section = { pixel, parts: {} }));
    section.parts[c.does] = c.n;
  }
  colors.forEach(({ pixel, parts }, i) => add({
    name: colors.length > 1 ? `Color ${pixel ?? i + 1}` : 'Color', type: 'color', channels: parts, opens: opensFor(pixel),
  }));

  const axis = (coarse, fine, max) => {
    const c = find(coarse)[0];
    return c && { channel: c.n, fine: find(fine)[0]?.n ?? null, min: 0, max };
  };
  const pan = axis('pan', 'panFine', 540);
  const tilt = axis('tilt', 'tiltFine', 180);
  if (pan || tilt) add({ name: 'Position', type: 'position', ...(pan && { pan }), ...(tilt && { tilt }) });

  const level = (c, name, extra = {}) => add({ name, type: 'level', channel: c.n, from: 0, to: 255, ...extra });
  for (const c of find('dimmer')) level(c, pixelOf(c) === null ? 'Light output' : `Light output ${pixelOf(c)}`);
  for (const c of find('shutter')) {
    const smooth = list(c.ranges).filter((r) => !r.step && !r.risky);
    if (!smooth.length) level(c, 'Light output');
    for (const r of smooth) level(c, r.label || 'Light output', { from: toByte(r.from), to: toByte(r.to) });
  }
  for (const c of find('strobe')) {
    const [slow] = list(c.ranges).filter((r) => !r.step && !r.risky);
    level(c, 'Strobe', slow && { from: toByte(slow.from), to: toByte(slow.to) });
  }
  for (const c of find('fog')) level(c, c.name || 'Output', { holdRequired: true });
  for (const c of find('fan')) level(c, 'Fan');
  for (const c of find('wheel')) {
    const options = list(c.ranges).filter((r) => !r.risky)
      .map((r) => ({ label: r.label || `${r.from}`, value: toByte(r.from) }));
    if (options.length) add({ name: c.name || 'Macro', type: 'choice', channel: c.n, options });
  }
  return groups;
}

/** Channels a group sets, not counting the ones it only opens. */
export function groupChannels(group) {
  if (!group) return [];
  if (group.type === 'color') return Object.values(group.channels || {}).filter(Boolean);
  if (group.type === 'position') {
    return [group.pan, group.tilt].filter(Boolean).flatMap((a) => [a.channel, a.fine]).filter(Boolean);
  }
  if (group.type === 'custom') return list(group.channels);
  return group.channel ? [group.channel] : [];
}

/** "1 to 4", "6", "7 to 10, 12" */
export function channelText(numbers) {
  const sorted = [...new Set(numbers)].sort((a, b) => a - b);
  const runs = [];
  for (const n of sorted) {
    if (runs.length && runs.at(-1)[1] === n - 1) runs.at(-1)[1] = n;
    else runs.push([n, n]);
  }
  return runs.map(([a, b]) => (a === b ? `${a}` : `${a} to ${b}`)).join(', ');
}

/** The first thing wrong with a device type, or null. */
export function validateDeviceType(type) {
  if (!type || typeof type !== 'object') return 'A device type is required.';
  if (!String(type.manufacturer || '').trim()) return 'Enter the manufacturer.';
  if (!String(type.model || '').trim()) return 'Enter the model.';
  if (!slug(type.manufacturer) || !slug(type.model)) return 'The manufacturer and model need letters or numbers.';
  if (!list(type.modes).length) return 'Add at least one mode.';
  const names = new Set();
  for (const mode of type.modes) {
    const name = String(mode?.name || '').trim();
    if (!name) return 'Every mode needs a name.';
    if (names.has(name)) return `There are two modes called ${name}.`;
    names.add(name);
    const count = list(mode.channels).length;
    if (!count) return `${name} has no channels.`;
    if (count > UNIVERSE) return `${name} has more than ${UNIVERSE} channels.`;
    for (const [i, c] of mode.channels.entries()) {
      const where = `${name}, channel ${i + 1}`;
      if (!Number.isInteger(c?.rest) || c.rest < 0 || c.rest > 255) return `${where}: the resting value must be 0 to 255.`;
      for (const r of list(c.ranges)) {
        if (![r?.from, r?.to].every((v) => Number.isInteger(v) && v >= 0 && v <= 255) || r.from > r.to) {
          return `${where}: a range must run upward between 0 and 255.`;
        }
      }
    }
    const ids = new Set();
    for (const group of list(mode.groups)) {
      const where = `${name}, ${group?.name || 'unnamed group'}`;
      if (!group?.id || ids.has(group.id)) return `${where}: the group needs its own ID.`;
      ids.add(group.id);
      if (!String(group.name || '').trim()) return `${name}: every group needs a name.`;
      if (!GROUP_TYPES.some((t) => t.value === group.type)) return `${where}: choose a type.`;
      const channels = groupChannels(group);
      if (!channels.length) return `${where}: choose its channels.`;
      const opened = list(group.opens).map((o) => o?.channel);
      if (![...channels, ...opened].every((n) => Number.isInteger(n) && n >= 1 && n <= count)) {
        return `${where}: a channel is outside 1 to ${count}.`;
      }
      if (group.type === 'position') {
        for (const a of [group.pan, group.tilt]) {
          if (a && !(num(a.max) > num(a.min))) return `${where}: the movement range must run upward.`;
        }
      }
      if (group.type === 'level' && !(num(group.to, 255) > num(group.from))) return `${where}: the range must run upward.`;
      if (group.type === 'choice' && !list(group.options).length) return `${where}: add at least one choice.`;
    }
  }
  return null;
}

export const findMode = (type, name) => list(type?.modes).find((m) => m.name === name) || null;

/** A device type cut down to one mode, as a show carries it. */
export function showCopy(type, modeName) {
  const mode = findMode(type, modeName);
  if (!mode) return null;
  const { id, manufacturer, model, kind } = type;
  return JSON.parse(JSON.stringify({ id, manufacturer, model, kind, mode }));
}

// --- Fixtures -------------------------------------------------------------

export const fixtureChannels = (fixture) => list(fixture?.type?.mode?.channels);
export const fixtureGroups = (fixture) => list(fixture?.type?.mode?.groups);
export const fixtureEnd = (fixture) => fixture.address + Math.max(1, fixtureChannels(fixture).length) - 1;
export const spanText = (from, to) => (from === to ? `${from}` : `${from} to ${to}`);
export const fixtureSpanText = (fixture) => spanText(fixture.address, fixtureEnd(fixture));

/** Saved fixtures with their device types filled in from the library. Those
 *  whose type or mode is gone keep `type: null` and are not usable. */
export function resolveFixtures(saved, typesById) {
  return list(saved).map((f) => ({
    ...f, typeId: f.type, modeName: f.mode, type: showCopy(typesById?.[f.type], f.mode),
  }));
}

/** The form a receiver stores. */
export const savedFixture = (fixture) => ({
  id: fixture.id,
  name: fixture.name,
  address: fixture.address,
  type: fixture.type?.id ?? fixture.typeId,
  mode: fixture.type?.mode?.name ?? fixture.modeName,
  uid: fixture.uid ?? null,
});

/** The form a show stores. */
export const showFixture = ({ id, name, address, type, place }) => (
  { id, name, address, type, ...(place && { place }) });

const byAddress = (a, b) => a.address - b.address;
export const sortedFixtures = (fixtures) => [...list(fixtures)].sort(byAddress);

/** Fixtures and the gaps between them, in address order. */
export function addressRows(fixtures) {
  const rows = [];
  let next = 1;
  for (const fixture of sortedFixtures(fixtures)) {
    if (fixture.address > next) rows.push({ free: true, from: next, to: fixture.address - 1 });
    rows.push({ fixture, from: fixture.address, to: fixtureEnd(fixture) });
    next = Math.max(next, fixtureEnd(fixture) + 1);
  }
  if (next <= UNIVERSE) rows.push({ free: true, from: next, to: UNIVERSE });
  return rows;
}

/** Why a light cannot go at an address, or null. */
export function addressProblem(address, count, fixtures, exceptId = null) {
  if (!Number.isInteger(address) || address < 1 || address > UNIVERSE) return `The address must be 1 to ${UNIVERSE}.`;
  const end = address + count - 1;
  if (end > UNIVERSE) return `This light needs ${count} channels, so the highest address is ${UNIVERSE - count + 1}.`;
  const hit = list(fixtures).find((f) => f.id !== exceptId && f.address <= end && fixtureEnd(f) >= address);
  return hit ? `${hit.name} already uses ${fixtureSpanText(hit)}.` : null;
}

export function firstFreeAddress(count, fixtures) {
  const gap = addressRows(fixtures).find((r) => r.free && r.to - r.from + 1 >= count);
  return gap ? gap.from : null;
}

/** Differences between a show's fixtures and the receiver's saved ones. */
export function compareFixtures(entry, savedFixtures) {
  const saved = list(savedFixtures);
  const issues = [];
  const matched = new Set();
  for (const fixture of list(entry?.fixtures)) {
    const other = saved.find((f) => f.id === fixture.id)
      || saved.find((f) => !matched.has(f.id) && f.address === fixture.address
        && f.type === fixture.type?.id && f.mode === fixture.type?.mode?.name);
    if (!other) {
      issues.push({ kind: 'missing', fixture });
      continue;
    }
    matched.add(other.id);
    if (other.address !== fixture.address) issues.push({ kind: 'address', fixture, saved: other });
    if (other.type !== fixture.type?.id || other.mode !== fixture.type?.mode?.name) {
      issues.push({ kind: 'type', fixture, saved: other });
    }
  }
  const extra = saved.filter((f) => !matched.has(f.id));
  return { issues, extra };
}

/** True when the library's copy of a fixture's type has changed since. */
export function typeOutdated(fixture, typesById) {
  const current = showCopy(typesById?.[fixture?.type?.id], fixture?.type?.mode?.name);
  return !!current && canonical(withoutLooks(current)) !== canonical(withoutLooks(fixture.type));
}

// How a light is drawn changes nothing about how it runs.
const withoutLooks = ({ mode: { sources: _drawn, ...mode }, ...type }) => ({ ...type, mode });

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join()}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().filter((k) => value[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join()}}`;
  }
  return JSON.stringify(value);
}

/** The DMX receivers of a show, and a lookup for the light a look runs on. */
export const dmxEntries = (showReceivers) => list(showReceivers).filter(isDmxEntry);
/** IDs of the receivers a show needs for its lights. They have no cues, so
 *  anything that finds a show's receivers through its cues misses them. */
export const lightReceiverIds = (show) => dmxEntries(show?.showReceivers)
  .filter((e) => list(e.fixtures).length).map((e) => String(e.id));
export const fixtureKey = (zone, fixtureId) => `${zone}/${fixtureId}`;
export const fixtureIndex = (showReceivers) => Object.fromEntries(
  dmxEntries(showReceivers).flatMap((e) => list(e.fixtures).map((f) => [fixtureKey(e.id, f.id), f])),
);
export const lightOf = (item, index) => (isDmxItem(item) && index?.[fixtureKey(item.zone, item.dmx?.fixture)]) || null;

/** Where an item goes, for lists that mix cues and looks. */
export function itemPlace(item, receiverLabels, index) {
  if (isControlItem(item)) return `${receiverLabels?.[item.zone] || item.zone}:${cueNumber(item)} · ${controlText(item.control)}`;
  if (!isDmxItem(item)) return `${receiverLabels?.[item.zone] || item.zone}:${item.target}`;
  const n = list(item.dmx?.groups).length;
  return `${lightOf(item, index)?.name || 'Missing light'} · ${n} group${n === 1 ? '' : 's'}`;
}

/** "1 cue, 2 looks, 1 control action" */
export function stepContents(items) {
  const cues = cueItems(items).length;
  const looks = lookItems(items).length;
  const controls = controlItems(items).length;
  const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  return [(cues || !(looks || controls)) && count(cues, 'cue'), looks && count(looks, 'look'),
    controls && count(controls, 'control action')].filter(Boolean).join(', ');
}

// --- Looks ----------------------------------------------------------------

export const findGroup = (fixture, id) => fixtureGroups(fixture).find((g) => g.id === id) || null;

const restOf = (fixture, n) => toByte(fixtureChannels(fixture)[n - 1]?.rest);

/** Degrees an axis rests at, to one decimal place. */
export function homeDegrees(fixture, axis) {
  if (!axis) return 0;
  const share = axis.fine
    ? (restOf(fixture, axis.channel) * 256 + restOf(fixture, axis.fine)) / 65535
    : restOf(fixture, axis.channel) / 255;
  return Math.round((axis.min + share * (axis.max - axis.min)) * 10) / 10;
}

/** Resting bytes for a home angle: { [channel]: value }. */
export function homeBytes(axis, degrees) {
  const share = clamp((num(degrees) - axis.min) / (axis.max - axis.min), 0, 1);
  if (!axis.fine) return { [axis.channel]: Math.round(share * 255) };
  const level = Math.round(share * 65535);
  return { [axis.channel]: level >> 8, [axis.fine]: level & 255 };
}

export function defaultValue(fixture, group) {
  switch (group.type) {
    case 'color': {
      const parts = Object.keys(group.channels || {}).filter((k) => group.channels[k]);
      const start = parts.includes('r') ? 'r' : parts[0];
      return Object.fromEntries(parts.map((k) => [k, k === start ? 255 : 0]));
    }
    case 'position':
      return {
        ...(group.pan && { pan: homeDegrees(fixture, group.pan) }),
        ...(group.tilt && { tilt: homeDegrees(fixture, group.tilt) }),
      };
    case 'level': return { level: 100 };
    case 'choice': return { value: list(group.options)[0]?.value ?? 0 };
    default: return Object.fromEntries(list(group.channels).map((n) => [n, restOf(fixture, n)]));
  }
}

/** What a group can do when its hold ends, most usual first. */
export function endings(group) {
  if (group?.holdRequired) return ['off'];
  if (group?.type === 'position') return ['stay', 'home'];
  return group?.type === 'choice' || group?.type === 'custom' ? ['off', 'stay'] : ['off'];
}
export const ENDING_LABELS = { off: 'Off', stay: 'Stay', home: 'Go home' };

export function newLookGroup(fixture, group) {
  return {
    group: group.id,
    value: defaultValue(fixture, group),
    fadeMs: group.type === 'position' ? 2000 : 0,
    holdMs: group.holdRequired ? 1000 : 2000,
    then: endings(group)[0],
  };
}

export const groupLengthMs = (g) =>
  num(g.fadeMs) + num(g.holdMs) + (g.then === 'home' ? num(g.fadeMs) : 0);

/** A look is as long as its longest group. */
export const lookSeconds = (look) => Math.max(0, ...list(look?.groups).map(groupLengthMs)) / 1000;

/** Another chosen group that sets one of this group's own channels, such as a
 *  dimmer and a strobe on the same channel. Only one of them could win. */
export function groupClash(fixture, group, chosenIds) {
  const mine = new Set(groupChannels(group));
  return fixtureGroups(fixture).find((g) => g.id !== group.id && chosenIds.includes(g.id)
    && groupChannels(g).some((n) => mine.has(n))) || null;
}

/** Why a look cannot be used, or null. `manual` allows "until changed". */
export function lookProblem(look, fixture, { manual = false } = {}) {
  if (!fixture?.type) return 'Choose a fixture.';
  if (!list(look?.groups).length) return 'Choose at least one channel group.';
  for (const entry of look.groups) {
    const group = findGroup(fixture, entry.group);
    if (!group) return `${fixture.name} no longer has one of these groups.`;
    if (entry.holdMs === null && (!manual || group.holdRequired)) return `${group.name} needs a hold time.`;
    if (group.holdRequired && !(entry.holdMs > 0)) return `${group.name} needs a hold time.`;
    const clash = groupClash(fixture, group, look.groups.map((g) => g.group));
    if (clash) return `${group.name} and ${clash.name} use the same channel. Choose one of them.`;
  }
  return null;
}

/** CSS color for a color group's value, as the light would mix it. */
export function mixColor(value) {
  const sum = [0, 0, 0];
  for (const part of COLOR_PARTS) {
    const level = toByte(value?.[part.key]) / 255;
    part.rgb.forEach((v, i) => { sum[i] += v * level; });
  }
  return `rgb(${sum.map((v) => Math.min(255, Math.round(v))).join(', ')})`;
}

export const toHex = (value) =>
  `#${['r', 'g', 'b'].map((k) => toByte(value?.[k]).toString(16).padStart(2, '0')).join('')}`;
export const fromHex = (hex) => ({
  r: parseInt(hex.slice(1, 3), 16), g: parseInt(hex.slice(3, 5), 16), b: parseInt(hex.slice(5, 7), 16),
});

const COLOR_NAMES = [
  ['Red', 0], ['Orange', 28], ['Yellow', 58], ['Green', 120], ['Cyan', 180], ['Blue', 235], ['Purple', 280], ['Pink', 320],
];

/** A plain name for a color, for a look's default label. */
export function colorName(value) {
  const [r, g, b] = mixColor(value).match(/\d+/g).map(Number);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max < 8) return 'Black';
  if (max - min < max * 0.2) return 'White';
  const d = max - min;
  const hue = (max === r ? ((g - b) / d) * 60 : max === g ? 120 + ((b - r) / d) * 60 : 240 + ((r - g) / d) * 60);
  const h = (hue + 360) % 360;
  return COLOR_NAMES.reduce((best, c) => {
    const gap = Math.min(Math.abs(c[1] - h), 360 - Math.abs(c[1] - h));
    return gap < best[1] ? [c[0], gap] : best;
  }, ['Red', 361])[0];
}

export function valueText(group, value) {
  if (!group) return '';
  if (group.type === 'color') return colorName(value);
  if (group.type === 'position') {
    return [group.pan && `pan ${num(value?.pan)}°`, group.tilt && `tilt ${num(value?.tilt)}°`].filter(Boolean).join(', ');
  }
  if (group.type === 'level') return `${group.name} ${num(value?.level)}%`;
  if (group.type === 'choice') return list(group.options).find((o) => o.value === value?.value)?.label || group.name;
  return group.name;
}

export function lookName(look, fixture) {
  const text = list(look?.groups).map((g) => valueText(findGroup(fixture, g.group), g.value)).filter(Boolean).join(', ');
  return text ? text[0].toUpperCase() + text.slice(1) : 'Look';
}

/** What Identify runs: everything that gives light, at full, for two seconds. */
export function identifyLook(fixture) {
  const groups = fixtureGroups(fixture).filter((g) => !g.holdRequired);
  let use = groups.filter((g) => g.type === 'color');
  if (!use.length) use = groups.filter((g) => g.type === 'level').slice(0, 1);
  if (!use.length) return null;
  return {
    fixture: fixture.id,
    groups: use.map((g) => ({
      group: g.id,
      value: g.type === 'color'
        ? Object.fromEntries(Object.keys(g.channels).map((k) => [k, 255])) : { level: 100 },
      fadeMs: 0, holdMs: 2000, then: 'off',
    })),
  };
}

export const sameTypeAndMode = (a, b) =>
  !!a?.type && !!b?.type && a.type.id === b.type.id && a.type.mode?.name === b.type.mode?.name;

/** A show's saved items after a look dialog closes: `edited` replaces its item
 *  and each of `made` is new. */
export function placeLooks(items, made, edited = null) {
  const next = Math.max(-1, ...items.map((i) => num(i.id, -1))) + 1;
  return [
    ...items.map((i) => (edited && i.id === edited.id
      // Only what the dialog sets, so nothing else about the item is touched.
      ? { ...i, zone: edited.zone, startTime: edited.startTime, duration: edited.duration, name: edited.name, dmx: edited.dmx } : i)),
    ...made.map((look, i) => ({ ...look, id: next + i })),
  ];
}

/** Looks that take over a group another look is still using. */
export function lookOverlaps(items) {
  const uses = new Map();
  for (const item of lookItems(items)) {
    for (const g of list(item.dmx?.groups)) {
      const key = JSON.stringify([String(item.zone), item.dmx.fixture, g.group]);
      const start = num(item.startTime) * 1000;
      if (!uses.has(key)) uses.set(key, []);
      // "Stay" has no end to cut short, so it only counts for its hold.
      uses.get(key).push({ item, group: g.group, start, end: start + groupLengthMs(g) });
    }
  }
  const out = [];
  for (const rows of uses.values()) {
    rows.sort((a, b) => a.start - b.start);
    rows.forEach((row, i) => {
      const next = rows[i + 1];
      if (next && next.start < row.end - 1) out.push({ first: row.item, second: next.item, group: row.group });
    });
  }
  return out;
}

// --- Live state -----------------------------------------------------------

export const DMX_STATES = ['No show', 'Loading', 'Loaded', 'Playing', 'Paused', 'Ended', 'Load failed'];
export const DMX_FAULTS = [
  [0x01, 'The DMX line does not match what is sent. Check for a short on the cable.'],
  [0x02, 'The DMX driver does not read back. Check that the board is seated.'],
  [0x04, 'The DMX output did not start. Restart the receiver.'],
];
export const faultTexts = (fault) => DMX_FAULTS.filter(([bit]) => fault & bit).map(([, text]) => text);

// Older bases (including Omni v54) forward the receiver's role in pf, but
// only DMX-capable bases send the separate dmxupd with frame rate and faults.
const STATE_FLAG_DMX = 0x20;
export const DMX_BASE_UPDATE = 'Update the base firmware in Settings → Flash to control DMX lights.';

export function dmxBoardStatus(live, baseSupported) {
  const seen = live?.status?.lmt;
  if (!seen) return { detected: null, telemetry: null };
  const flags = live.status.stateFlags;
  const recent = seen - live.dmx?.at < 5000 ? live.dmx : null;
  // A cleared role bit supersedes cached telemetry after a receiver reboot.
  const detected = flags == null ? !!recent : !!(flags & STATE_FLAG_DMX);
  return { detected, telemetry: detected && baseSupported !== false ? recent : null };
}

/** True, false, or null if the receiver has not been heard. */
export function reportsDmx(live) {
  return dmxBoardStatus(live).detected;
}
