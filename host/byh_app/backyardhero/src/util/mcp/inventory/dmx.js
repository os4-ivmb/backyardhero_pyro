// The client transcribes a matched manual or the user's explicit channel map.
// No file, URL, receiver or live DMX access here.
import { z } from 'zod';
import {
  CHANNEL_ROLES, COLOR_PARTS, DEVICE_KINDS, UNIVERSE, deviceTypeId, groupChannels,
  suggestGroups, validateDeviceType,
} from '../../dmx.js';
import { maxDeviceTypeBytes, publicDeviceType } from '../../dmxLibrary.js';
import {
  MAX_SOURCES, PATTERNS, axisGroups, axisOf, canLink, lightsUp, patternOf, sourcesFit, sourcesOf, sourcesProblem,
} from '../../dmxSources.js';

const text = (max = 160) => z.string().trim().min(1).max(max).regex(/^[^\x00-\x1f\x7f]+$/);
const byte = z.int().min(0).max(255);
const channelNo = z.int().min(1).max(UNIVERSE);
const kind = z.enum(DEVICE_KINDS.map(k => k.value));
const page = z.union([text(80), z.int().positive()]).optional().describe('Actual manual page or table reference. Omit for user-supplied channels.');
const range = z.strictObject({
  from: byte, to: byte, label: text(240),
  step: z.boolean().describe('True for a discrete setting, false for a continuous range.'),
  risky: z.boolean().optional().describe('Mark reset, calibration and service ranges.'),
});
const channel = z.strictObject({
  number: channelNo.optional().describe('1-based channel in this mode. Supply in order, including unused channels.'),
  name: text(), does: z.enum(CHANNEL_ROLES.map(r => r.value)),
  rest: byte.nullish().describe('Resting byte confirmed by the manual or user. Omit if unspecified, even if zero seems likely.'),
  ranges: z.array(range).max(256).optional().describe('Transcribe the documented or user-specified value ranges. Ask about ambiguous functions or boundaries.'),
  page,
  section: text(60).optional().describe('Section name for grouping repeated colors, e.g. Center or Arms.'),
});

const degrees = z.number().min(-3600).max(3600);
const axis = z.strictObject({ channel: channelNo, fine: channelNo.nullish(), min: degrees, max: degrees });
const base = { id: text(40), name: text() };
const group = z.discriminatedUnion('type', [
  z.strictObject({
    ...base, type: z.literal('color'),
    channels: z.strictObject(Object.fromEntries(COLOR_PARTS.map(p => [p.key, channelNo.optional()]))),
    opens: z.array(z.strictObject({ channel: channelNo, value: byte })).max(UNIVERSE).optional(),
  }),
  z.strictObject({ ...base, type: z.literal('position'), pan: axis.optional(), tilt: axis.optional() }),
  z.strictObject({
    ...base, type: z.literal('level'), channel: channelNo, from: byte, to: byte, holdRequired: z.boolean().optional(),
  }),
  z.strictObject({
    ...base, type: z.literal('choice'), channel: channelNo,
    options: z.array(z.strictObject({ label: text(), value: byte })).min(1).max(256),
  }),
  z.strictObject({ ...base, type: z.literal('custom'), channels: z.array(channelNo).min(1).max(UNIVERSE) }),
]);
const link = what => text().nullish().describe(`${what} Name a group in this mode by its ID or exact name.`);
const part = z.strictObject({
  name: text().describe('The physical part, e.g. Left arm, Center or LED ring.'),
  pattern: z.enum(PATTERNS.map(p => p.value)).describe('wash: wide soft light from a par, flood or bar. spot: a crisp-edged cone. ' +
    'beam: a tight parallel shaft, including a laser. glow: visible LEDs that throw no beam, such as a ring or strip.'),
  angle: z.number().min(0.1).max(170).nullish().describe('Full beam angle in degrees from the manual. If it is not given, omit it for the usual ' +
    PATTERNS.filter(p => p.angle).map(p => `${p.angle} (${p.value})`).join(', ') + '. Use about 1 for a laser. Leave it out for glow.'),
  color: link('Color group that lights this part.'),
  level: link('Dimmer or shutter level group that lights this part. Use it when no color group does, such as a white lamp with a color wheel. A color already follows the channels it opens.'),
  pan: link('Group that turns this part. Omit if it cannot pan.'),
  tilt: link('Group that tilts this part. Omit if it cannot tilt.'),
});
const mode = z.strictObject({
  name: text(80), page,
  channelCount: channelNo.optional().describe('Channel count stated by the manual or user for this mode.'),
  channels: z.array(channel).min(1).max(UNIVERSE).optional().describe('Complete map in channel order, including unused positions. Ask the user for missing rows before proposing. ' +
    'Required for a new mode. Omit it to keep the saved channels of an existing mode and change only its groups or preview_parts.'),
  groups: z.array(group).max(UNIVERSE).optional().describe('Omit to suggest BYH control groups, or to keep the saved ones when channels is omitted too. Supply full groups for exact travel limits, shutter values or unusual layouts. ' +
    'Give every pan and tilt motor a position group with its real travel in degrees, because the 3D preview moves with it. Parts that tilt apart need separate groups.'),
  preview_parts: z.array(part).max(MAX_SOURCES).nullish().describe('What this mode looks like in the 3D preview: one entry for each part that gives light, even when several share a color. ' +
    'Preview only, it never changes DMX output. Omit to keep saved parts, or to have BYH work them out from the groups. null returns to working them out. The list replaces all parts.'),
});

export const dmxSearchSchema = z.strictObject({
  query: text().optional(), kind: kind.optional(),
  id: text(400).optional().describe('Exact local device ID returns the complete channel map. Otherwise returns summaries.'),
  limit: z.int().min(1).max(100).optional(), offset: z.int().nonnegative().optional(),
});

export const dmxProposeSchema = z.strictObject({
  expected_revision: z.string().min(1).optional(),
  id: text(400).optional().describe('Omit for new types. An existing ID updates that same model, replacing only the complete named modes supplied here.'),
  manufacturer: text().describe('Confirmed manufacturer or a user-chosen label for a custom map.'),
  model: text().describe('Exact model and variant or a user-chosen custom name. Keep asking for identification while the device is ambiguous.'),
  kind,
  source: z.enum(['manual', 'user']).optional().describe('Use manual for a supplied or researched instruction manual matching this model and mode. Use user when the user supplies every channel directly.'),
  manual: text(400).optional().describe('Title, revision or reference of the actual manual consulted. Omit when using only user-supplied channels. Review only, no fetch.'),
  unknowns: z.array(text(400)).max(64).optional().describe('List unresolved instructions or illegible entries here. They block saving.'),
  modes: z.array(mode).min(1).max(64),
});

// Parts as the proposal takes them, so that a search result can be edited and
// sent back. BYH stores them as a mode's `sources`.
const partView = ({ name, pattern, angle, color, level, pan, tilt }) => ({ name, pattern, angle, color, level, pan, tilt });
const withParts = type => ({ ...type, modes: type.modes.map(m => {
  const { sources, ...rest } = m;
  return { ...rest, preview_parts: sourcesOf(type, m).map(partView), preview_automatic: !sources };
}) });

export function searchDmx(types, input) {
  const { query, kind, id, limit = 25, offset = 0 } = dmxSearchSchema.parse(input);
  const words = query?.toLowerCase().split(/\s+/) || [];
  const hits = types.filter(t => {
    if ((id && id !== t.id) || (kind && kind !== t.kind)) return false;
    const haystack = [t.id, t.manufacturer, t.model, t.kind, ...t.modes.map(m => m.name)].join(' ').toLowerCase();
    return words.every(word => haystack.includes(word));
  }).sort((a, b) => a.id.localeCompare(b.id));
  const items = hits.slice(offset, offset + limit).map(t => id
    ? { id: t.id, ...withParts(publicDeviceType(t)) }
    : { id: t.id, manufacturer: t.manufacturer, model: t.model, kind: t.kind,
      modes: t.modes.map(m => ({ name: m.name, channelCount: m.channels.length })) });
  return { total: hits.length, items };
}

const service = /\b(?:reset|reboot|restart|calibrat(?:e|ion)|service|factory defaults?|lamp (?:on|off))\b/i;
const serviceAction = label => service.test(label.replace(/\bno (?:reset|reboot|restart)\b/ig, ''));
const touches = (c, from, to = from) => (c.ranges || []).some(r => r.risky && from <= r.to && to >= r.from);

function readChannel(c, i, modeName, { warnings, blockers }) {
  const where = `${modeName}, channel ${i + 1} (${c.name})`;
  if (c.number != null && c.number !== i + 1) throw new Error(`${where} is numbered ${c.number}. Include each channel in order.`);
  if (c.page) warnings.push(`${where} is from page ${c.page}.`);
  if (c.rest == null) blockers.push(`${where} needs a confirmed resting value.`);
  const ranges = [...(c.ranges || [])].sort((a, b) => a.from - b.from).map((r, index, sorted) => {
    if (r.to < r.from) throw new Error(`${where} has a reversed range.`);
    if (index && sorted[index - 1].to >= r.from) throw new Error(`${where} has overlapping ranges.`);
    if (!r.risky && !serviceAction(r.label)) return r;
    warnings.push(`${where} reserves ${r.from}–${r.to} (${r.label}) for service.`);
    return { ...r, step: true, risky: true };
  });
  if (serviceAction(c.name) && !ranges.some(r => r.risky)) blockers.push(`${where} needs its service ranges identified.`);
  if (ranges.length && ranges.reduce((n, r) => n + r.to - r.from + 1, 0) < 256) {
    warnings.push(`${where} has undocumented values. Check the gaps against the manual or confirm them with the user.`);
  }
  const row = { name: c.name, does: c.does, rest: c.rest ?? null, ranges };
  if (c.rest != null && touches(row, c.rest)) blockers.push(`${where} rests in a service range.`);
  return row;
}

// BYH's general validator checks channel references. Proposals must also
// exclude any path to a service setting, including automatic shutter opens.
function checkGroups({ name, channels, groups }, blockers) {
  for (const g of groups) {
    const where = `${name}, group ${g.name}`;
    const refs = groupChannels(g);
    if (new Set(refs).size !== refs.length) throw new Error(`${where} repeats a channel.`);
    const check = (n, from, to) => {
      const c = channels[n - 1];
      if (touches(c, from, to)) blockers.push(`${where} reaches a service range on channel ${n}.`);
      if (c.does === 'fog' && !g.holdRequired) blockers.push(`${where} needs a timed level for fog output.`);
    };
    for (const o of g.opens || []) check(o.channel, o.value);
    if (g.type === 'choice') {
      for (const o of g.options) {
        check(g.channel, o.value);
        if (serviceAction(o.label)) blockers.push(`${where} offers a service command as a choice.`);
      }
    } else if (g.type === 'level') {
      check(g.channel, g.from, g.to);
    } else {
      for (const n of refs) check(n, 0, 255);
    }
  }
}

const linkable = (mode, key) => (key === 'pan' || key === 'tilt' ? axisGroups(mode, key)
  : mode.groups.filter(g => lightsUp(mode, g) && (g.type === 'color') === (key === 'color')));

const partText = (mode, s) => {
  const named = id => mode.groups.find(g => g.id === id)?.name;
  const moves = ['pan', 'tilt'].filter(key => s[key]).map(key => `${key} ${named(s[key])}`);
  return `${s.name} (${[s.pattern + (s.angle ? ` ${s.angle}°` : ''), `lit by ${named(s.color || s.level)}`, ...moves].join(', ')})`;
};

/** Pan and tilt channels that the 3D preview cannot follow properly. */
export function movementGaps(after, request) {
  return request.modes.flatMap(m => {
    const mode = after.modes.find(x => x.name.toLowerCase() === m.name.toLowerCase());
    return (mode?.channels || []).flatMap(({ name, does }, i) => {
      if (does !== 'pan' && does !== 'tilt') return [];
      const where = `${mode.name}, channel ${i + 1} (${name})`;
      const axis = axisGroups(mode, does).map(g => axisOf(mode, g.id, does)).find(a => a.channel === i + 1);
      if (!axis) return [`${where} is in no ${does} group, so the 3D preview cannot move with it. Supply groups with a position group for it.`];
      return axis.assumed ? [`${where} is a level group, so the 3D preview assumes ${axis.min} to ${axis.max}°. Use a position group with its real travel.`] : [];
    });
  });
}

/** What BYH worked out for the submitted modes that name no parts, for the
 *  agent to check against the manual. */
export function guessedParts(after, request) {
  return request.modes.flatMap(m => {
    const mode = after.modes.find(x => x.name.toLowerCase() === m.name.toLowerCase());
    if (!mode || mode.sources || after.kind === 'fogger') return [];
    const parts = sourcesOf(after, mode).map(s => partText(mode, s));
    return [`${mode.name} will show in the 3D preview as ${parts.join('; ') || 'nothing, because no group lights it'}.`];
  });
}

function readParts(mode, parts) {
  const sources = parts.map((p, i) => {
    const where = `${mode.name}, 3D preview part ${p.name}`;
    const find = key => {
      if (p[key] == null) return null;
      const fits = linkable(mode, key);
      const named = fits.filter(g => g.name.toLowerCase() === p[key].toLowerCase());
      const group = fits.find(g => g.id === p[key]) || (named.length === 1 ? named[0] : null);
      if (group && canLink(mode, group.id, key)) return group.id;
      throw new Error(`${where} cannot use ${p[key]} for ${key}. ` + (named.length > 1 ? 'Several groups have that name, so use an ID.'
        : fits.length ? `Choose from ${fits.map(g => `${g.id} (${g.name})`).join(', ')}.` : `No group in this mode gives a ${key}.`));
    };
    const source = { id: `s${i + 1}`, name: p.name, pattern: p.pattern,
      angle: p.pattern === 'glow' ? null : p.angle ?? patternOf(p.pattern).angle,
      color: find('color'), level: find('level'), pan: find('pan'), tilt: find('tilt') };
    if (!source.color && !source.level) throw new Error(`${where} needs a color or level group that lights it.`);
    return source;
  });
  const problem = sourcesProblem(sources);
  if (problem) throw new Error(`${mode.name}, ${problem}`);
  return sources;
}

// Omitted parts stay as saved while they still describe the same channels.
function previewOf(m, next, old, warnings) {
  if (m.preview_parts) return readParts(next, m.preview_parts);
  if (m.preview_parts === null || !old?.sources) return undefined;
  if (sourcesFit(old.sources, old, next)) return old.sources;
  warnings.push(`${old.name} loses its 3D preview parts because their groups changed. They are worked out again from the new groups.`);
  return undefined;
}

// A change to a saved mode that keeps its channel map.
function amend(m, old, { warnings }) {
  if (!old) throw new Error(`${m.name} is a new mode, so it needs its complete channel list.`);
  if (!m.groups && m.preview_parts === undefined) throw new Error(`${m.name} has nothing to change. Supply channels, groups or preview_parts.`);
  if (m.channelCount && m.channelCount !== old.channels.length) throw new Error(`${old.name} is saved with ${old.channels.length} channels. Supply the complete list to change that.`);
  if (m.page) warnings.push(`${old.name} is from page ${m.page}.`);
  const { sources, ...saved } = old;
  return { ...saved, groups: m.groups ?? old.groups ?? [] };
}

function transcribe(m, review) {
  const { warnings, blockers } = review;
  if (m.page) warnings.push(`${m.name} is from page ${m.page}.`);
  const countInName = m.name.match(/^(\d+)\s*-?\s*(?:ch|channels?)$/i);
  for (const expected of new Set([m.channelCount, Number(countInName?.[1])])) {
    if (expected && expected !== m.channels.length) blockers.push(`${m.name} lists ${expected} channels but has ${m.channels.length} rows.`);
  }
  const channels = m.channels.map((c, i) => readChannel(c, i, m.name, review));
  const groups = m.groups ?? suggestGroups(channels, m.channels.map(c => c.section));
  if (!m.groups) {
    warnings.push(`Review the suggested groups for ${m.name}, including any dimmer and shutter values.`);
    if (groups.some(g => g.type === 'position')) warnings.push(`${m.name} uses default travel limits. Verify the degrees in the manual or with the user.`);
  }
  if (!groups.length) warnings.push(`${m.name} has no control groups for the show editor.`);
  return { name: m.name, channels, groups };
}

export function proposeDmx(types, input) {
  const proposal = dmxProposeSchema.parse(input);
  const { manufacturer, model, kind, id, manual, unknowns = [] } = proposal;
  const key = deviceTypeId(proposal);
  const before = id ? types.find(t => t.id === id) : null;
  if (id && !before) throw new Error('The DMX device type no longer exists.');
  if (before && deviceTypeId(before) !== key) throw new Error('The manufacturer and model must match the selected device type.');
  if (types.some(t => t !== before && (t.id === key || deviceTypeId(t) === key))) {
    throw new Error('This model already exists. Search for its ID to propose an update.');
  }
  const warnings = [];
  if (proposal.source === 'user') warnings.push('The user supplied the channel map directly.');
  if (manual) warnings.push(`Manual for review — ${manual}`);
  else if (proposal.source === 'manual') warnings.push('The channel map comes from a manual without a source reference.');
  const blockers = unknowns.map(u => `Resolve before saving — ${u}`);
  const modes = [...(before?.modes || [])];
  const submitted = new Map();
  const mapped = []; // modes whose controls changed
  for (const m of proposal.modes) {
    const name = m.name.toLowerCase();
    if (submitted.has(name)) throw new Error(`Duplicate mode ${m.name}.`);
    const index = modes.findIndex(old => old.name.toLowerCase() === name);
    const old = modes[index];
    const next = m.channels ? transcribe(m, { warnings, blockers }) : amend(m, old, { warnings });
    const sources = previewOf(m, next, old, warnings);
    if (sources) next.sources = sources;
    if (!old) modes.push(next);
    else {
      if (m.channels) warnings.push(`Replacing ${old.name} changes the map for receivers using this mode. Existing shows keep their own copies.`);
      else if (m.groups) warnings.push(`New groups for ${old.name} apply to receivers using this mode. Existing shows keep their own copies.`);
      next.name = old.name;
      modes[index] = next;
    }
    submitted.set(name, next);
    if (m.channels || m.groups) mapped.push(next);
  }
  const after = { rdm: null, ...before, id: id || key, manufacturer, model, kind, modes };
  if (modes.length > 64 || new TextEncoder().encode(JSON.stringify(after)).length > maxDeviceTypeBytes) {
    throw new Error('The proposed DMX type exceeds the library size limit.');
  }
  // BYH's structural validator expects a byte in every row. Keep unresolved
  // rest values null in the actual preview and validate the rest of the draft.
  const checked = modes.map(m => submitted.get(m.name.toLowerCase()) === m ? {
    ...m, channels: m.channels.map(c => c.rest == null ? { ...c, rest: 0 } : c),
  } : m);
  const problem = validateDeviceType({ ...after, modes: checked });
  if (problem) throw new Error(problem);
  for (const m of mapped) checkGroups(m, blockers);
  return { before, after, warnings, blockers: [...new Set(blockers)] };
}
