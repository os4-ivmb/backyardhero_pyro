// What a light looks like, for the 3D preview only. None of this reaches a
// light: the daemon reads channels and groups and ignores the rest.
//
//   mode.sources   [{ id, name, pattern, angle, color, level, pan, tilt }]
//   fixture.place  { rightFt, forwardFt, heightFt, mount, turn, lean, axes }
//
// A source is one part that gives light. `color`, `level`, `pan` and `tilt`
// name channel groups or are null, and `angle` is the full beam angle in
// degrees. One group can light several sources, such as two arms that share a
// color and tilt apart. A mode without `sources` has them worked out from its
// groups.
//
// `place` says how one light stands in a show. `axes` holds the zero of each
// movement, by "<group>.<pan|tilt>": { zero, flip }. A pan zero faces the
// audience and a tilt zero points straight up, or straight down from a hanging
// light, both in the light's own degrees.

import { findMode, groupChannels, homeDegrees } from './dmx.js';

export const PATTERNS = [
  { value: 'wash', label: 'Wash or flood', angle: 35 },
  { value: 'spot', label: 'Spot', angle: 18 },
  { value: 'beam', label: 'Beam', angle: 4 },
  { value: 'glow', label: 'Glow, no beam', angle: null },
];
export const patternOf = (value) => PATTERNS.find((p) => p.value === value) || PATTERNS[0];
export const MAX_SOURCES = 64;

const list = (v) => (Array.isArray(v) ? v : []);
const finite = (v, fallback) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

const groupOf = (mode, id) => list(mode?.groups).find((g) => g.id === id) || null;
const doesOf = (mode, channel) => mode?.channels?.[channel - 1]?.does;
const isDim = (does) => does === 'dimmer' || does === 'shutter';

/** The movement a group gives, or null. A tilt or pan channel saved as a plain
 *  level has no degrees, so it gets the usual travel. */
export function axisOf(mode, groupId, name) {
  const group = groupOf(mode, groupId);
  if (group?.type === 'position') return group[name] || null;
  if (group?.type === 'level' && doesOf(mode, group.channel) === name) {
    return { channel: group.channel, fine: null, min: 0, max: name === 'pan' ? 540 : 180, assumed: true };
  }
  return null;
}
export const axisGroups = (mode, name) => list(mode?.groups).filter((g) => axisOf(mode, g.id, name));

/** Whether a group is one that sources can hang off. */
export const lightsUp = (mode, group) => group?.type === 'color'
  || (group?.type === 'level' && isDim(doesOf(mode, group.channel)));

// "Arm 1 Tilt" belongs with "Arms Color", and "Unit Position" with everything.
const plain = new Set(['color', 'colour', 'tilt', 'pan', 'position', 'light', 'output', 'unit', 'and', 'the']);
const words = (name) => String(name || '').toLowerCase().split(/[^a-z]+/)
  .map((w) => w.replace(/s$/, '')).filter((w) => w.length > 1 && !plain.has(w));

function guessPattern(type, name) {
  const text = `${name} ${type?.model || ''}`;
  if (/laser/i.test(name) || type?.kind === 'laser') return { pattern: 'beam', angle: 1 };
  if (/\b(ring|strip|halo|pixels?|backlight)\b/i.test(name)) return { pattern: 'glow', angle: null };
  if (type?.kind === 'moving-head') {
    const pattern = /wash/i.test(text) ? 'wash' : /spot|gobo/i.test(text) ? 'spot' : 'beam';
    return { pattern, angle: patternOf(pattern).angle };
  }
  const angle = { strobe: 90, dimmer: 45, bar: 45 }[type?.kind] ?? patternOf('wash').angle;
  return { pattern: 'wash', angle };
}

/** Sources worked out from a mode's groups. */
export function suggestSources(type, mode) {
  if (type?.kind === 'fogger') return [];
  const groups = list(mode?.groups);
  const colors = groups.filter((g) => g.type === 'color');
  const lit = colors.map((g) => ({ name: g.name, color: g.id, level: null }));
  // A dimmer that no color opens has a lamp of its own behind it.
  const opened = new Set(colors.flatMap((g) => list(g.opens).map((o) => o.channel)));
  const own = groups.find((g) => g.type === 'level' && isDim(doesOf(mode, g.channel)) && !opened.has(g.channel));
  if (own && !colors.some((g) => !/\b(ring|strip|halo)\b/i.test(g.name))) {
    lit.unshift({ name: own.name, color: null, level: own.id });
  }

  const names = lit.flatMap((s) => words(s.name));
  const movesWith = (source, axis) => {
    const all = axisGroups(mode, axis);
    const mine = all.filter((g) => words(g.name).some((w) => words(source.name).includes(w)));
    return mine.length ? mine : all.filter((g) => !words(g.name).some((w) => names.includes(w))).slice(0, 1);
  };
  const sources = lit.flatMap((source) => {
    const pan = movesWith(source, 'pan')[0]?.id ?? null;
    const tilts = movesWith(source, 'tilt');
    return (tilts.length ? tilts : [null]).map((tilt) => ({
      name: tilts.length > 1 ? tilt.name.replace(/\s*tilt\s*/i, ' ').trim() || source.name : source.name,
      ...guessPattern(type, source.name), color: source.color, level: source.level, pan, tilt: tilt?.id ?? null,
    }));
  });
  return sources.slice(0, MAX_SOURCES).map((s, i) => ({ id: `s${i + 1}`, ...s }));
}

export const sourcesOf = (type, mode) => (Array.isArray(mode?.sources) ? mode.sources : suggestSources(type, mode));

/** The first thing wrong with a mode's sources, or null. */
export function sourcesProblem(sources) {
  if (sources === undefined) return null;
  if (!Array.isArray(sources) || sources.length > MAX_SOURCES) return `a light can have up to ${MAX_SOURCES} parts in the 3D preview.`;
  const ids = new Set();
  for (const s of sources) {
    if (!s?.id || typeof s.id !== 'string' || ids.has(s.id)) return 'every part in the 3D preview needs its own ID.';
    ids.add(s.id);
    if (!String(s.name || '').trim()) return 'every part in the 3D preview needs a name.';
    if (!PATTERNS.some((p) => p.value === s.pattern)) return `${s.name}: choose what it looks like.`;
    if (s.pattern !== 'glow' && !(finite(s.angle, 0) >= 0.1 && s.angle <= 170)) return `${s.name}: the beam angle must be 0.1 to 170.`;
  }
  return null;
}

/** Only the known fields, for sharing. */
export const cleanSource = (s) => ({
  id: s.id, name: s.name, pattern: s.pattern, angle: s.pattern === 'glow' ? null : s.angle,
  color: s.color ?? null, level: s.level ?? null, pan: s.pan ?? null, tilt: s.tilt ?? null,
});

const LINKS = ['color', 'level', 'pan', 'tilt'];
/** Whether a source can use a group as its color, level, pan or tilt. */
export const canLink = (mode, id, link) => {
  if (link === 'pan' || link === 'tilt') return !!axisOf(mode, id, link);
  const group = groupOf(mode, id);
  return !!group && lightsUp(mode, group) && (group.type === 'color') === (link === 'color');
};

/** Whether sources made for one map of a mode still mean the same in another.
 *  A regrouped mode can reuse an ID for something else. */
export const sourcesFit = (sources, from, to) => sources.every((s) => LINKS.every((link) => s[link] == null
  || (canLink(to, s[link], link)
    && String(groupChannels(groupOf(from, s[link]))) === String(groupChannels(groupOf(to, s[link]))))));

/** How a show's light looks. The library's description wins over the show's
 *  copy, so describing a light better improves shows already made with it. */
export function fixtureSources(fixture, typesById) {
  const { type } = fixture;
  const listed = findMode(typesById?.[type?.id], type?.mode?.name);
  return Array.isArray(listed?.sources) && sourcesFit(listed.sources, listed, type.mode)
    ? listed.sources : sourcesOf(type, type?.mode);
}

// --- Placement --------------------------------------------------------------

export const MOUNTS = [{ value: 'floor', label: 'Standing' }, { value: 'hanging', label: 'Hanging' }];
export const HANGING_FT = 12;

/** Where a light's zero is until someone sets it: pan faces the audience at
 *  home, and tilt is straight up in the middle of its travel. */
export const defaultZero = (fixture, axis, name) => (name === 'pan'
  ? homeDegrees(fixture, axis) : Math.round((axis.min + axis.max) * 5) / 10);

export function axisPlace(fixture, groupId, name) {
  const axis = axisOf(fixture?.type?.mode, groupId, name);
  if (!axis) return null;
  const saved = fixture.place?.axes?.[`${groupId}.${name}`];
  return { ...axis, zero: finite(saved?.zero, defaultZero(fixture, axis, name)), flip: saved?.flip === true };
}

/** A fixture's place with everything filled in. `index` of `count` spreads the
 *  lights on one receiver apart until they are placed. */
export function placeOf(fixture, index = 0, count = 1) {
  const place = fixture?.place || {};
  const mount = place.mount === 'hanging' ? 'hanging' : 'floor';
  return {
    rightFt: clamp(finite(place.rightFt, (index - (count - 1) / 2) * 6), -2000, 2000),
    forwardFt: clamp(finite(place.forwardFt, 0), -2000, 2000),
    heightFt: clamp(finite(place.heightFt, mount === 'hanging' ? HANGING_FT : 0), 0, 1000),
    mount, turn: finite(place.turn, 0), lean: finite(place.lean, 0),
  };
}
