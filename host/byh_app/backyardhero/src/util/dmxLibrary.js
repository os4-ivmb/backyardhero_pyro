// The DMX Library's wire format, shared with the gateway through
// scripts/sync-simulation.mjs.
//
//   index  { version: 1, rows: [[id, manufacturer, model, kind, modes, flags]] }
//   entry  { id, receipt, tested, type }
//
// An entry is a fixed snapshot named by a hash of its content. A correction
// is a new entry.
import { CHANNEL_ROLES, DEVICE_KINDS, GROUP_TYPES, validateDeviceType } from './dmx.js';
import { cleanSource, sourcesProblem } from './dmxSources.js';

export const dmxLibraryId = /^d[A-Za-z0-9_-]{43}$/;
export const maxDmxIndexBytes = 4 * 1024 * 1024;
export const maxDeviceTypeBytes = 640 * 1024;
export const OFL = { name: 'Open Fixture Library', url: 'https://open-fixture-library.org/' };

const FLAG_TESTED = 1;
const FLAG_OFL = 2;
const isKind = (kind) => DEVICE_KINDS.some((k) => k.value === kind);

export const modesText = (type) => type.modes.map((m) => m.name).join(', ').slice(0, 400);

export const dmxIndexRow = ({ id, type, tested }) => [
  id, type.manufacturer, type.model, type.kind, modesText(type),
  (tested ? FLAG_TESTED : 0) | (type.source ? FLAG_OFL : 0),
];

export function readDmxIndex(index) {
  if (index?.version !== 1 || !Array.isArray(index.rows)) throw new Error('Unsupported DMX Library index.');
  const ids = new Set();
  return index.rows.map((row) => {
    const [id, manufacturer, model, kind, modes, flags] = Array.isArray(row) && row.length === 6 ? row : [];
    if (typeof id !== 'string' || !dmxLibraryId.test(id) || ids.has(id)
      || [manufacturer, model].some((v) => typeof v !== 'string' || !v.trim() || v.length > 160)
      || typeof modes !== 'string' || modes.length > 400 || !isKind(kind)
      || !Number.isInteger(flags) || flags < 0 || flags > 3) {
      throw new Error('Invalid DMX Library entry.');
    }
    ids.add(id);
    return { id, manufacturer, model, kind, modes, tested: !!(flags & FLAG_TESTED), ofl: !!(flags & FLAG_OFL) };
  });
}

/** Rows matching a search, a manufacturer and a kind. */
export function searchDmxLibrary(rows, { q = '', manufacturer = '', kind = '' } = {}) {
  const words = q.trim().toLowerCase().split(/\s+/);
  return rows.filter((r) => {
    if ((manufacturer && r.manufacturer !== manufacturer) || (kind && r.kind !== kind)) return false;
    const label = DEVICE_KINDS.find((k) => k.value === r.kind)?.label;
    const text = [r.manufacturer, r.model, label, r.modes].join(' ').toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

// --- Snapshots ------------------------------------------------------------

const text = (v, max = 160) => {
  // eslint-disable-next-line no-control-regex
  const s = String(v ?? '').replace(/[\x00-\x1f]+/g, ' ').trim();
  if (s.length > max) throw new Error(`A name is longer than ${max} characters.`);
  return s;
};
const rows = (v, max = 512) => {
  if (v == null) return [];
  if (!Array.isArray(v) || v.length > max) throw new Error('A list is too long.');
  return v;
};
const int = (v, fallback) => (v == null && fallback !== undefined ? fallback : Number(v));
const oneOf = (options, v, fallback) => (options.some((o) => o.value === v) ? v : fallback);
const ref = (v) => (v == null ? null : Number(v));

function cleanGroup(g) {
  const type = oneOf(GROUP_TYPES, g?.type, null);
  const base = { id: text(g?.id, 40), name: text(g?.name), type };
  if (type === 'color') {
    return {
      ...base,
      channels: Object.fromEntries(['r', 'g', 'b', 'w', 'a', 'uv'].filter((k) => g.channels?.[k]).map((k) => [k, Number(g.channels[k])])),
      opens: rows(g.opens).map((o) => ({ channel: Number(o?.channel), value: byte(o?.value) })),
    };
  }
  if (type === 'position') {
    const axis = (a) => {
      const out = { channel: Number(a.channel), fine: ref(a.fine), min: Number(a.min), max: Number(a.max) };
      if (Math.abs(out.min) > 3600 || Math.abs(out.max) > 3600) throw new Error('A movement range is too large.');
      return out;
    };
    return { ...base, ...(g.pan && { pan: axis(g.pan) }), ...(g.tilt && { tilt: axis(g.tilt) }) };
  }
  if (type === 'level') {
    return { ...base, channel: Number(g.channel), from: byte(g.from, 0), to: byte(g.to, 255), ...(g.holdRequired && { holdRequired: true }) };
  }
  if (type === 'choice') {
    return { ...base, channel: Number(g.channel), options: rows(g.options).map((o) => ({ label: text(o?.label), value: byte(o?.value) })) };
  }
  return { ...base, channels: rows(g?.channels).map(Number) };
}

function byte(v, fallback) {
  const n = int(v, fallback);
  if (!Number.isInteger(n) || n < 0 || n > 255) throw new Error('Channel values must be 0 to 255.');
  return n;
}

/** A device type with only its public fields, in a fixed order, or an error
 *  a person can act on. What is shared, stored and hashed. */
export function publicDeviceType(raw) {
  const type = {
    manufacturer: text(raw?.manufacturer),
    model: text(raw?.model),
    kind: oneOf(DEVICE_KINDS, raw?.kind, 'other'),
    rdm: null,
    modes: rows(raw?.modes, 64).map((m) => ({
      name: text(m?.name, 80),
      channels: rows(m?.channels).map((c) => ({
        name: text(c?.name),
        does: oneOf(CHANNEL_ROLES, c?.does, 'other'),
        rest: int(c?.rest, 0),
        ranges: rows(c?.ranges, 256).map((r) => ({
          from: Number(r?.from), to: Number(r?.to), label: text(r?.label, 240), step: !!r?.step, ...(r?.risky && { risky: true }),
        })),
      })),
      groups: rows(m?.groups).map(cleanGroup),
      // Only when someone set them, so older entries keep their hash.
      ...(Array.isArray(m?.sources) && {
        sources: rows(m.sources, 64).map((s) => cleanSource({ ...s, id: text(s?.id, 40), name: text(s?.name) })),
      }),
    })),
  };
  const { manufacturer, model } = raw?.rdm || {};
  if ([manufacturer, model].every((v) => Number.isInteger(v) && v >= 0 && v <= 0xffff)) type.rdm = { manufacturer, model };
  // The license asks for the credit to stay with every copy.
  if (raw?.source?.name === OFL.name && String(raw.source.url).startsWith(OFL.url) && raw.source.url.length <= 300) {
    type.source = { name: OFL.name, url: raw.source.url };
  }
  const problem = validateDeviceType(type) || type.modes.map((m) => sourcesProblem(m.sources)).find(Boolean);
  if (problem) throw new Error(problem);
  if (new TextEncoder().encode(JSON.stringify(type)).length > maxDeviceTypeBytes) {
    throw new Error('This device type is too large to share.');
  }
  return type;
}
