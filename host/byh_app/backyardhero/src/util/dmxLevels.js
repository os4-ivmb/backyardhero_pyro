// Channel levels over time for the 3D preview.
//
// A copy of compile_show in the daemon's dmx_compile.py, followed by the way a
// receiver plays its events. The daemon's version is the one that reaches a
// light. This one only draws, and never sends anything. Change both together:
// tests/fixtures/dmx-levels.json holds the daemon's answers for the tests
// (regenerate with host/pythings/tests/make_dmx_levels.py).

import { COLOR_PARTS, MAX_TIME_MS, UNIVERSE } from './dmx.js';

const list = (v) => (Array.isArray(v) ? v : []);
const num = (v, fallback = 0) => {
  if (v === null || v === undefined || v === '' || Array.isArray(v)) return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};
// Python rounds halves to the even neighbor.
const round = (v) => {
  const low = Math.floor(v);
  const part = v - low;
  return part > 0.5 || (part === 0.5 && low % 2 !== 0) ? low + 1 : low;
};
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const byte = (v) => clamp(round(num(v)), 0, 255);
const wireTime = (ms) => clamp(round(num(ms) / 10) * 10, 0, MAX_TIME_MS);

function readFixture(entry) {
  const channels = entry?.type?.mode?.channels;
  if (!Array.isArray(channels) || !channels.length) return null;
  const address = Math.trunc(num(entry.address));
  if (address < 1 || address + channels.length - 1 > UNIVERSE) return null;
  const at = (n) => {
    const number = Math.trunc(num(n));
    if (number < 1 || number > channels.length) throw new Error('No such channel');
    return address + number - 1;
  };
  const defOf = (ch) => channels[ch - address] || {};
  return {
    id: String(entry.id ?? ''),
    span: channels.map((_, i) => address + i),
    groups: new Map(list(entry.type.mode.groups).map((g) => [String(g?.id), g])),
    at,
    rest: (ch) => byte(defOf(ch).rest),
    // Fading a shutter from closed to open runs through its strobe values, so
    // anything that crosses a range jumps instead.
    canFade(ch, start, target) {
      const ranges = list(defOf(ch).ranges);
      if (!ranges.length) return true;
      const find = (level) => ranges.findIndex((r) => num(r?.from) <= level && level <= num(r?.to, 255));
      const index = find(target);
      return index >= 0 && !ranges[index].step && find(start) === index;
    },
  };
}

// { channel, value, fine, fineValue, jump }. `fine` holds the low byte when
// the two move as one 16-bit number.
const write = (channel, value, fine = null, fineValue = null, jump = false) => ({ channel, value, fine, fineValue, jump });

function axisWrites(fixture, axis, degrees) {
  const low = num(axis.min), high = num(axis.max, 360);
  if (high <= low) throw new Error('No movement range');
  const share = clamp((num(degrees) - low) / (high - low), 0, 1);
  const coarse = fixture.at(axis.channel);
  if (!axis.fine) return [write(coarse, round(share * 255))];
  const fine = fixture.at(axis.fine);
  const level = round(share * 65535);
  if (fine === coarse + 1) return [write(coarse, level >> 8, fine, level & 255)];
  return [write(coarse, level >> 8), write(fine, level & 255, null, null, true)];
}

function groupWrites(fixture, group, value) {
  switch (group.type) {
    case 'color':
      return COLOR_PARTS.filter((p) => group.channels?.[p.key])
        .map((p) => write(fixture.at(group.channels[p.key]), byte(value[p.key])));
    case 'position':
      return ['pan', 'tilt'].flatMap((name) => (group[name] && value[name] != null
        ? axisWrites(fixture, group[name], value[name]) : []));
    case 'level': {
      const low = byte(group.from), high = byte(group.to ?? 255);
      return [write(fixture.at(group.channel), round(low + (high - low) * (clamp(num(value.level), 0, 100) / 100)))];
    }
    case 'choice': return [write(fixture.at(group.channel), byte(value.value), null, null, true)];
    case 'custom': return list(group.channels).map((n) => write(fixture.at(n), byte(value[String(n)])));
    default: throw new Error('Unknown group type');
  }
}

/** Every group of one look, resolved to levels. Throws on anything unusable. */
function lookParts(fixture, look, start) {
  const chosen = list(look?.groups).map((entry) => {
    const group = fixture.groups.get(String(entry?.group));
    if (!group) throw new Error('No such group');
    return { entry, group, writes: groupWrites(fixture, group, entry.value || {}) };
  });
  if (!chosen.length) throw new Error('No channel groups');
  // A channel the look sets itself is never also "opened" by a color.
  const own = new Set(chosen.flatMap((c) => c.writes.flatMap((w) => [w.channel, w.fine])));
  return chosen.map(({ entry, group, writes }) => {
    const fade = wireTime(entry.fadeMs);
    let then = entry.then || 'off';
    if (group.holdRequired) {
      if (entry.holdMs == null || !wireTime(entry.holdMs)) throw new Error('Needs a hold time');
      then = 'off';
    }
    const opens = new Map();
    for (const o of list(group.opens)) {
      const ch = fixture.at(o?.channel);
      if (!own.has(ch)) opens.set(ch, byte(o.value));
    }
    return {
      key: JSON.stringify([fixture.id, String(entry.group)]), start, fade, writes, opens,
      end: then === 'stay' || entry.holdMs == null ? null : start + fade + wireTime(entry.holdMs),
      back: then === 'home' ? fade : 0,
    };
  });
}

const push = (map, key, value) => {
  if (map.has(key)) map.get(key).push(value);
  else map.set(key, [value]);
};

/** What each channel is told to do: [{ time, channel, value, fade, pair }], in
 *  the order the receiver gets it. */
function changesFor(fixtures, looks) {
  const usable = new Map(), resting = new Map(), owner = new Map();
  for (const entry of list(fixtures)) {
    const fixture = readFixture(entry);
    if (!fixture) continue;
    usable.set(fixture.id, fixture);
    for (const ch of fixture.span) if (!resting.has(ch)) resting.set(ch, fixture.rest(ch));
  }

  let parts = [];
  for (const { start, look } of looks) {
    const fixture = usable.get(String(look?.fixture));
    if (!fixture) continue;
    try {
      parts.push(...lookParts(fixture, look, Math.max(0, round(num(start)))));
    } catch {
      continue; // The daemon leaves an unusable look out with a warning.
    }
    for (const ch of fixture.span) owner.set(ch, fixture);
  }
  parts = parts.map((part, i) => ({ ...part, i })).sort((a, b) => a.start - b.start || a.i - b.i);

  // The next look on the same group takes over, so an earlier one is over the
  // moment it starts. That includes the channels it was holding open.
  const following = new Map();
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i], later = following.get(part.key);
    part.until = later !== undefined && (part.end === null || later <= part.end) ? later : part.end;
    following.set(part.key, part.start);
  }

  const claims = new Map(), opened = new Map();
  for (const { start, end, fade, back, writes, opens, until } of parts) {
    for (const w of writes) {
      const claim = { start, end, fade, back, value: w.value, paired: w.fine !== null, jump: w.jump };
      push(claims, w.channel, claim);
      if (w.fine) push(claims, w.fine, { ...claim, value: w.fineValue, paired: false });
    }
    for (const [ch, level] of opens) push(opened, ch, { start, end: until, level });
  }

  const changes = new Map();
  const change = (time, ch, value, fade, paired = false, jump = false) => {
    if (!changes.has(time)) changes.set(time, new Map());
    changes.get(time).set(ch, { value, fade, paired, jump });
  };
  for (const ch of new Set([...claims.keys(), ...opened.keys()])) {
    const holds = opened.get(ch) || [], mine = claims.get(ch) || [], rest = resting.get(ch) ?? 0;
    const heldAt = (t) => holds.findLast((h) => h.start <= t && (h.end === null || t < h.end));
    const spans = mine.map(({ start, end, back, paired, jump }, i) => {
      const later = mine[i + 1]?.start;
      const taken = later !== undefined && (end === null || later <= end);
      if (!taken && end !== null) {
        const still = heldAt(end);
        if (still) change(end, ch, still.level, 0);
        else change(end, ch, rest, back, paired, jump);
      }
      return { start, end: taken ? later : end };
    });
    const busy = (t) => spans.some((s) => s.start <= t && (s.end === null || t < s.end));
    for (const { start, end } of holds) {
      if (end !== null && end > start && !busy(end)) change(end, ch, heldAt(end)?.level ?? rest, 0);
    }
    for (const { start, end, level } of holds) {
      if ((end === null || end > start) && !busy(start)) change(start, ch, level, 0);
    }
    for (const { start, fade, value, paired, jump } of mine) change(start, ch, value, fade, paired, jump);
  }

  const out = [...resting].map(([channel, value]) => ({ time: 0, channel, value, fade: 0, pair: false }));
  // Follows each channel, to tell where a fade would start from.
  const state = new Map([...resting].map(([ch, target]) => [ch, { from: 0, target, since: 0, fade: 0 }]));
  const levelNow = ({ from, target, since, fade }, t) => (!fade || t >= since + fade ? target
    : from + (target - from) * (t - since) / fade);
  for (const time of [...changes.keys()].sort((a, b) => a - b)) {
    const now = changes.get(time);
    const pairs = new Set(), jumped = new Set(), byFade = new Map();
    for (const ch of [...now.keys()].sort((a, b) => a - b)) {
      const { value, paired, jump, fade: asked } = now.get(ch);
      const before = levelNow(state.get(ch) || { from: 0, target: 0, since: 0, fade: 0 }, time);
      let fade = asked;
      // The low byte of a pair follows its coarse channel.
      if (pairs.has(ch - 1) && jumped.has(ch - 1)) fade = 0;
      else if (!pairs.has(ch - 1) && fade && (jump || !owner.get(ch).canFade(ch, before, value))) {
        fade = 0;
        jumped.add(ch);
      }
      if (paired && now.get(ch + 1)?.fade === asked) pairs.add(ch);
      state.set(ch, { from: before, target: value, since: time, fade });
      if (!byFade.has(fade)) byFade.set(fade, new Map());
      byFade.get(fade).set(ch, value);
    }
    for (const fade of [...byFade.keys()].sort((a, b) => a - b)) {
      const levels = byFade.get(fade);
      const isPair = (ch) => fade > 0 && pairs.has(ch) && levels.has(ch) && levels.has(ch + 1);
      const rows = [...levels].map(([channel, value]) => ({ time, channel, value, fade, pair: isPair(channel) }));
      const inPair = (r) => r.pair || isPair(r.channel - 1);
      out.push(...rows.filter(inPair), ...rows.filter((r) => !inPair(r)));
    }
  }
  return out;
}

/** Levels for one receiver. `looks` is [{ start: ms, look }]. Returns
 *  `levelAt(channel, ms)`, 0 to 255, or 0 to 65535 through `wideAt` for a
 *  coarse and fine pair. Any time can be asked for in any order. */
export function compileLevels(fixtures, looks) {
  // Each channel's history: { time, from, target, fade, half }. `half` names
  // the coarse channel that a fine one is moving with.
  const history = new Map();
  const find = (ch, time) => {
    const rows = history.get(ch);
    if (!rows) return null;
    let lo = 0, hi = rows.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (rows[mid].time <= time) lo = mid + 1;
      else hi = mid;
    }
    return rows[lo - 1] || null;
  };
  const value = (row, time) => (time >= row.time + row.fade ? row.target
    : row.from + Math.floor((row.target - row.from) * (time - row.time) / row.fade));
  const levelAt = (ch, time) => {
    const row = find(ch, time);
    if (!row) return 0;
    if (row.half) return value(find(row.half, time), time) & 255;
    return row.wide ? value(row, time) >> 8 : value(row, time);
  };

  const rows = changesFor(fixtures, looks);
  for (let i = 0; i < rows.length; i++) {
    const { time, channel, fade, pair } = rows[i];
    // A pair that is only half replaced stops where it is.
    const current = find(channel, time);
    const now = levelAt(channel, time);
    const partner = current?.half || (current?.wide ? channel + 1 : null);
    const stops = partner && !(pair && partner === channel + 1) ? [partner, levelAt(partner, time)] : null;
    if (stops) push(history, stops[0], { time, from: stops[1], target: stops[1], fade: 0 });
    if (pair) {
      const fine = rows[i + 1];
      const low = levelAt(fine.channel, time);
      const other = find(fine.channel, time);
      if (other?.wide) {
        const next = levelAt(fine.channel + 1, time);
        push(history, fine.channel + 1, { time, from: next, target: next, fade: 0 });
      }
      push(history, channel, { time, from: now * 256 + low, target: rows[i].value * 256 + fine.value, fade, wide: true });
      push(history, fine.channel, { time, half: channel });
      i += 1;
    } else {
      push(history, channel, { time, from: now, target: rows[i].value, fade });
    }
  }
  return { levelAt, wideAt: (coarse, fine, time) => levelAt(coarse, time) * 256 + levelAt(fine, time) };
}
