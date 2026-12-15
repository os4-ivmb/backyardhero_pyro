import { computeShots } from "../timelineShots.js";
import { applySegmentToCue, findCueSegment } from "../segments.js";
import { generateEffect, generateSectionEffect, savedEffect, isBreak, isColor, shellEntries } from "./effects.js";

const metersPerDegree = 6371000 * Math.PI / 180;
const validPoint = (p) => Number.isFinite(p?.lat) && Math.abs(p.lat) <= 90 &&
  Number.isFinite(p?.lng) && Math.abs(p.lng) <= 180;
const seconds = (n) => Number.isFinite(Number(n)) ? Math.max(0, Number(n)) : 0;

// Resolve old multi-zone hardware maps as well as show-owned, id-as-zone
// maps. Use only assigned pins. Panning the map or leaving a stale pin behind
// must not move the camera. +X is east and +Z points south (toward the viewer).
export function layoutOrigins(items, receivers, locations) {
  const lookup = new Map();
  for (const [id, receiver] of Object.entries(receivers || {})) {
    for (const [zone, targets] of Object.entries(receiver?.cues || {})) {
      if (Array.isArray(targets)) {
        for (const target of targets) lookup.set(`${zone}:${target}`, id);
      }
    }
  }
  const key = (cue) => lookup.get(`${cue.zone}:${cue.target}`) ?? String(cue.zone ?? "Unassigned");
  const ids = [...new Set(items.map(key))].sort();
  const mapped = ids.filter((id) => validPoint(locations?.[id]));
  const reference = locations?.[mapped[0]];
  const origins = new Map();
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const id of mapped) {
    const pin = locations[id];
    const delta = ((pin.lng - reference.lng + 540) % 360) - 180;
    const x = delta * metersPerDegree * Math.cos(reference.lat * Math.PI / 180);
    const z = (reference.lat - pin.lat) * metersPerDegree;
    minX = Math.min(x, minX);
    maxX = Math.max(x, maxX);
    minZ = Math.min(z, minZ);
    maxZ = Math.max(z, maxZ);
    origins.set(id, { id, x, z, mapped: true });
  }
  for (const pin of origins.values()) {
    pin.x -= (minX + maxX) / 2;
    pin.z -= (minZ + maxZ) / 2;
  }
  const missing = ids.filter((id) => !origins.has(id));
  missing.forEach((id, i) => {
    origins.set(id, { id, mapped: false, x: (i - (missing.length - 1) / 2) * 22, z: mapped.length ? (maxZ - minZ) / 2 + 18 : 0 });
  });
  return { pins: [...origins.values()], missing: missing.length, originOf: (cue) => origins.get(key(cue)) };
}

const lifetimes = {
  willow: 3.6, "nishiki willow": 4.6, brocade: 3.3, fish: 3.3,
  fountain: 1.4, comet: 1.9, crossette: 3.65, horsetail: 2.6, mine: 1.65, crackle: 1.85,
};

// Pause on the characteristic motion when inspecting a visual in isolation.
export function previewOffset(event) {
  if (event.style === "crossette") return event.life * 0.69;
  if (event.style === "horsetail" || event.style === "fish") return event.life * 0.47;
  return Math.min(1, event.life * 0.32);
}

export function effectFor(cue, inventory) {
  const item = inventory[cue.itemId] || cue;
  const segment = findCueSegment(cue, item)?.seg;
  const shells = shellEntries(item);
  const shell = shells.find((part) => String(part.number) === String(cue.shellNumber));
  // A segment never replays the entire parent sequence. Preserve the palette
  // of an imported section even when its timeline label has a single color.
  const custom = cue.segmentId != null && !segment ? null : savedEffect(item, segment || shell);
  const effect = custom || (segment ? generateSectionEffect(item, segment) :
    generateEffect({ ...item, duration: cue.duration ?? item.duration }, undefined, shell));
  const orphanColor = !segment && cue.segmentId != null && isColor(cue.color) ? cue.color : null;
  const lift = item.lift_delay ?? cue.lift_delay;
  // Shell cues mark the break. Honor an explicit zero. Mines, fountains
  // comets and crossettes start on the cue itself.
  const decorate = (visual) => ({
    ...visual,
    colors: orphanColor ? [orphanColor] : visual.colors,
    rise: !isBreak(visual.style) ? 0 :
      item.type === "AERIAL_SHELL" ? (lift == null || lift === "" ? 1.6 : seconds(lift)) : 1.2,
  });
  return { ...decorate(effect), stages: effect.stages?.map(decorate) };
}

// Compile once per edit, never per frame. Event time is the visible effect
// on the timeline. The rising spark is a short visual lead-in only.
export function buildScene({ items, receivers, locations, inventory = [], profiles = {} }) {
  const { pins, missing, originOf } = layoutOrigins(items, receivers, locations);
  const byId = Object.fromEntries(inventory.map((item) => [item.id, item]));
  const events = [];
  let duration = 0, height = 1, maxRise = 0;
  function add(cue, pin, start, copies = 1, stage = null) {
    // Only the outer visual uses the full section length. Recursive stages
    // already have their own relative durations.
    if (!stage && cue.segmentId != null) cue = applySegmentToCue(cue, byId[cue.itemId] || cue);
    const multiple = Math.min(12, copies * Math.max(1, Math.floor(Number(cue.multiple) || 1)));
    const span = seconds(cue.duration);
    duration = Math.max(duration, start + span);
    if (cue.type === "FUSED_LINE" && cue.steps?.length) {
      const { fusedLineStepBoundariesSec } = computeShots(cue, profiles, inventory);
      const offsets = [0, ...fusedLineStepBoundariesSec];
      cue.steps.forEach((step, i) => add(step.fusedShellLine || step, pin, start + seconds(offsets[i]), multiple));
      return;
    }
    const { shots } = stage ? { shots: [] } : computeShots(cue, profiles, inventory);
    const rack = cue.type === "RACK_SHELLS";
    const line = ["FUSED_AERIAL_LINE", "FUSED_SHELL_LINE"].includes(cue.type);
    const parts = rack ? cue.fireableItem?.cellData?.filter((cell) => cell?.shellId) :
      line ? cue.shells?.filter(Boolean) : null;
    const effect = stage || effectFor(cue, byId);
    const visualSpan = span || seconds(byId[cue.itemId]?.duration) || effect.previewSeconds || 2;
    const stages = !stage && !parts?.length && effect.stages;
    if (stages && !shots.length) {
      let pos = 0;
      for (const visual of [effect, ...stages]) {
        const from = visual.at || 0;
        const until = stages[pos++]?.at ?? 100;
        add({ ...cue, duration: visualSpan * (until - from) / 100, multiple: 1 },
          pin, start + visualSpan * from / 100, multiple, visual);
      }
      return;
    }
    const fountain = effect.style === "fountain" && !parts?.length && !stages;
    const count = fountain ? 1 : parts?.length || shots.length || (cue.type === "AERIAL_SHELL" ? 1 : effect.shots);
    // A visual fan groups existing stars without multiplying their count.
    // Profile timestamps and composite entries stay independent.
    const group = parts?.length || shots.length ? 1 : effect.fanSize || 1;
    const groups = Math.ceil(count / group);
    // Spread the visual starts across one pass. Keep the last light inside
    // its own group, including when a short section compresses a long sweep.
    const groupSpan = (span || effect.previewSeconds || 0) / groups;
    const mirrored = effect.fanDirection === "inward" || effect.fanDirection === "outward";
    const steps = mirrored ? Math.ceil(group / 2) : group;
    const stagger = steps > 1 && effect.fanSweep
      ? Math.min(effect.fanSweep / (steps - 1), groupSpan / steps) : 0;
    for (let i = 0; i < count; i++) {
      const part = parts?.[i];
      const shot = fountain ? null : shots[i];
      let step = i % group;
      if (mirrored && stagger) {
        const width = Math.min(group, count - i + step);
        const pair = Math.min(step, width - 1 - step);
        step = effect.fanDirection === "inward" ? pair : Math.ceil(width / 2) - 1 - pair;
      }
      const offset = shot ? seconds(shot[0]) / 1000 : Math.floor(i / group) * groupSpan + step * stagger;
      // Existing profiles retain all original timestamps. Select only the
      // artwork for the phase containing this shot.
      const phase = stages && stages.findLast((s) => s.at * visualSpan <= offset * 100);
      const visual = part ? effectFor({ ...part, itemId: part.shellId ?? part.id, type: "AERIAL_SHELL" }, byId) : phase || effect;
      const { style, colors, rise, tail, finish } = visual;
      const palette = isColor(shot?.[2]) ? [shot[2]] : colors;
      const lanes = part ? 1 : visual.fanSize || 1;
      const width = Math.min(lanes, count - (i - i % lanes));
      const direction = visual.fanDirection || "ltr";
      const returnPass = direction.startsWith("alternate-") && Math.floor(i / lanes) % 2 === 1;
      const reverse = direction.endsWith("rtl") !== returnPass;
      const lane = reverse ? width - 1 - (i % lanes) : i % lanes;
      const fan = width > 1 ? (lane / (width - 1) - 0.5) * 1.1 : 0;
      const time = start + offset;
      const sweeping = width > 1 && !!visual.fanSweep;
      const life = fountain ? visualSpan : sweeping && style === "crossette" ? 2.95 : lifetimes[style] ?? 2.3;
      maxRise = Math.max(maxRise, rise);
      height = Math.max(height, visual.height * (isBreak(style) || style === "crossette" ? 1.48 : 1.08));
      duration = Math.max(duration, time + life);
      for (let j = 0; j < multiple; j++) {
        const seed = events.length + 1;
        const spread = fan + (multiple > 1 ? (j / (multiple - 1) - 0.5) * 0.68 :
          lanes === 1 && count > 1 ? Math.sin(seed * 32.17) * 0.14 : 0);
        events.push({
          pin, time, life, style, seed, spread, sweeping, rise, tail, finish, height: visual.height,
          fountainType: visual.fountainType, tailColor: visual.tailColor,
          colors: palette,
          color: palette[(i + j) % palette.length],
          accent: palette[(i + j + 1) % palette.length],
        });
      }
    }
  }
  for (const cue of items) add(cue, originOf(cue), seconds(cue.startTime));
  events.sort((a, b) => a.time - b.time);
  // Keep long fountains in separate time windows. A minute-long fountain
  // should never force every frame to search a minute of shell breaks.
  const windows = new Map();
  for (const event of events) {
    const width = event.life <= maxLife ? maxLife : 2 ** Math.ceil(Math.log2(event.life));
    if (!windows.has(width)) windows.set(width, []);
    windows.get(width).push(event);
  }
  return { events, pins, missing, duration, height, maxRise, windows };
}

// Binary search handles scrubbing, replay and out-of-order cues equally.
// Limit both the time window and simultaneous effects in dense finales.
function lowerBound(events, time) {
  let lo = 0, hi = events.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (events[mid].time < time) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

const maxLife = Math.max(...Object.values(lifetimes));
export function visibleEvents({ windows, maxRise }, time) {
  const active = [];
  for (const [width, events] of windows) {
    const first = lowerBound(events, time - width);
    const end = lowerBound(events, time + maxRise + 0.000001);
    const stride = Math.max(1, Math.ceil((end - first) / 512));
    for (let i = first; i < end; i += stride) {
      const event = events[i];
      if (time < event.time + event.life && time >= event.time - event.rise) active.push(event);
    }
  }
  if (active.length <= 60) return active;
  return Array.from({ length: 60 }, (_, i) => active[Math.floor(i * active.length / 60)]);
}
