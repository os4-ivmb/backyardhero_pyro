import { lifetimes } from "./catalog.js";
import { computeShots } from "../timelineShots.js";
import { isSingleShot } from "../singleShot.js";
import { cueItems } from "../dmx.js";
import { cueLaunch, tubeLaunch, launchDirection } from "./launch.js";
import { applySegmentToCue, findCueSegment, getSegments, segmentTiming } from "../segments.js";
import {
  generateEffect, generateSectionEffect, savedEffect, isBreak, isColor, shellEntries, firePeriod, fanAngles,
  BREAK_HEIGHTS, MAX_TIMELINE_SECONDS, TAIL_EFFECTS, validateEntry, withSectionStarts,
} from "./effects.js";
import { buildLights, lightReceivers } from "./lights.js";
import { AUDIENCE_KEY, offsetFrom, validPoint, yawToward } from "./audience.js";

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
    const { x, z } = offsetFrom(reference, locations[id]);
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
  // Aim every receiver at the audience's spot, so a wide layout toes in
  // rather than sharing one direction. Needs a mapped pin for reference.
  let audience = null;
  if (reference && validPoint(locations[AUDIENCE_KEY])) {
    const spot = offsetFrom(reference, locations[AUDIENCE_KEY]);
    audience = { x: spot.x - (minX + maxX) / 2, z: spot.z - (minZ + maxZ) / 2 };
    audience.yaw = yawToward({ x: 0, z: 0 }, audience);
    for (const pin of origins.values()) pin.yaw = yawToward(pin, audience);
  }
  return { pins: [...origins.values()], missing: missing.length, audience, originOf: (cue) => origins.get(key(cue)) };
}

const crossetteBranchLife = 1.8;
const cometAfterglow = 0.5;

// Only breaks have a decay rate. The lift and spacing between launches
// stay on the timeline clock, even when a burst lingers into the next one.
const lifetime = ({ style, decay = 1 }) => (lifetimes[style] ?? 2.3) / decay;

// Pause on the characteristic motion when inspecting a visual in isolation.
export function previewOffset(visual, period = 0) {
  const { style, life, duration, fountainType, liftDelay, liftDuration, endBreak, decay = 1 } = visual;
  const seconds = life ?? duration ?? lifetime(visual);
  // A pause between salutes in a slow sweep would show an empty sky.
  if (style === "salute" || style === "titanium salute") return 0.035 / decay;
  if (style === "multi salute") return seconds * 0.36;
  if (style === "fountain" && ["ground strobe", "ground flash"].includes(fountainType)) return Math.min(seconds * 0.1, 0.01);
  const sweep = Math.min(0.65 / decay, period / 2);
  if (style === "comet" && liftDuration != null) {
    if (endBreak) return liftDuration + previewOffset(endBreak, period);
    return Math.min(sweep, liftDuration * 0.25) + liftDuration * 0.65;
  }
  if (style === "crossette") return sweep + (liftDelay == null ? seconds * 0.69 : liftDelay + crossetteBranchLife * 0.4);
  if (["crossette shell", "popcorn crackle", "lace", "scattering", "shell of shells", "triple break", "double break"].includes(style)) return sweep + seconds * 0.56;
  if (["horsetail", "fish", "time rain", "ghost", "ghost ring", "girandola", "pearl"].includes(style)) return sweep + seconds * 0.47;
  return sweep + Math.min(1 / decay, seconds * 0.32);
}

export function effectFor(cue, inventory) {
  const item = inventory[cue.itemId] || cue;
  const segment = findCueSegment(cue, item)?.seg;
  const shells = shellEntries(item);
  const shell = shells.find((part) => String(part.number) === String(cue.shellNumber));
  // A segment never replays the entire parent sequence. Preserve the palette
  // of an imported section even when its timeline label has a single color.
  const custom = cue.segmentId != null && !segment ? null : savedEffect(item, segment || shell);
  if (custom?.timeline) return { ...custom, rise: 0 };
  // A partial timeline may have fewer blocks than sections. Leave the
  // unused sections empty until the user adds more blocks.
  if (!custom && segment && savedEffect(item)?.timeline) return { version: 2, timeline: [], rise: 0 };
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
      isSingleShot(item.type) && lift != null && lift !== "" ? seconds(lift) :
      item.type === "AERIAL_SHELL" || item.type === "SINGLE_SHOT_ARTILLERY" ?
        (lift == null || lift === "" ? 1.6 : seconds(lift)) : 1.2,
  });
  return { ...decorate(effect), stages: effect.stages?.map(decorate) };
}

// Display legacy stages as editable launches. Nothing is converted in
// inventory until the user actually changes a block or adds another one.
export function timelineEntries(item, effect, hasSections) {
  if (effect.timeline) return effect.timeline;
  const cue = {
    type: item.type, duration: Number(item.duration) || effect.previewSeconds || 0,
    lift_delay: item.lift_delay, metadata: { simulation3d: effect },
  };
  const scene = buildScene({ items: [{ ...cue, startTime: effectFor(cue, {}).rise }] });
  const round = n => Math.round(n * 1000) / 1000;
  // Keep individual shots addressable when linking a generated cake.
  const repeated = !hasSections && !effect.stages && !effect.fanSize && scene.events.length > 1;
  const events = repeated ? scene.events.slice(0, 1) : scene.events;
  return events.map(event => {
    const tailTexture = event.tail !== "none" && TAIL_EFFECTS.includes(event.tail);
    const diameter = Object.keys(BREAK_HEIGHTS).find(key => BREAK_HEIGHTS[key] === event.height);
    const entry = {
      at: Math.min(MAX_TIMELINE_SECONDS, Math.max(0, round(event.time - event.rise))),
      style: event.style, colors: event.colors, fadeTo: event.fadeTo,
      height: event.height, fountainType: event.fountainType, decay: event.decay,
      duration: Math.min(MAX_TIMELINE_SECONDS, Math.max(0.01, event.life)),
      liftDelay: event.style === "crossette" ? event.liftDelay : Math.min(60, event.rise),
      diameter: diameter ? Number(diameter) : "original",
      tail: tailTexture ? "gold" : event.tail, tailColor: event.tailColor, tailFadeTo: event.tailFadeTo,
      scrambler: event.scrambler, tailEffect: tailTexture ? event.tail : "none", finish: event.finish,
      angle: round(90 - Math.asin(event.spread / 1.56) * 180 / Math.PI),
    };
    if (repeated) {
      entry.angle = 90;
      entry.multiFire = { count: scene.events.length, startAngle: 90, endAngle: 90,
        firePeriod: Math.min(MAX_TIMELINE_SECONDS, round(scene.events.at(-1).time - event.time)) };
    }
    return validateEntry(entry);
  }).sort((a, b) => a.at - b.at);
}

// Older section sets contain separate visuals. Import them once as
// consecutive blocks on the whole item, recording just the section cuts.
export function combineSectionEffects(item, source = item) {
  const entries = [], chunks = [];
  let offset = 0;
  for (const segment of getSegments(source)) {
    const effect = savedEffect(source, segment) || generateSectionEffect(source, segment);
    const { seconds: length } = segmentTiming(source, segment);
    const blocks = timelineEntries({ ...source, duration: length }, effect, true);
    chunks.push({ segment, start: entries.length });
    for (const block of blocks) entries.push({ ...block, id: undefined, at: offset + block.at });
    offset += Math.max(length, blocks.at(-1).at);
  }
  return withSectionStarts(item, entries, chunks);
}

function eventPalette({ colors, fadeTo }, index) {
  return { colors, fadeTo, color: colors[index % colors.length], accent: colors[(index + 1) % colors.length] };
}

// Compile once per edit, never per frame. Event time is the visible effect
// on the timeline. The rising spark is a short visual lead-in only.
export function buildScene({
  items: all, receivers, locations, inventory = [], profiles = {}, racks = [], showReceivers, dmxTypes,
}) {
  const items = cueItems(all);
  // A receiver with lights stands on the map like one with cues.
  const lit = lightReceivers(showReceivers).map(({ id }) => ({ zone: String(id) }));
  const { pins, missing, audience, originOf } = layoutOrigins([...items, ...lit], receivers, locations);
  const byId = Object.fromEntries(inventory.map((item) => [item.id, item]));
  const rackById = new Map(racks.map(rack => [String(rack.id), rack]));
  let missingRack = false;
  const events = [];
  let duration = 0, height = 1, floor = 0, maxRise = 0, reach = 0, depthReach = 0;

  function fitLaunch(visual, direction, burst) {
    const { vertical, spread, depthSpread, elevation } = direction;
    const { style, height: size } = visual;
    const margin = isBreak(style) || style === "crossette" ? size * 0.48 : (burst?.height ?? 0) * 0.48;
    const scatter = style === "mine" ? 0.68 : visual.scrambler ? 0.08 : 0;
    const top = elevation + size * vertical;
    height = Math.max(height, elevation, top + Math.max(margin, size * 0.08));
    floor = Math.min(floor, elevation, top < 0 ? top - margin : 0);
    reach = Math.max(reach, size * Math.abs(spread) + Math.max(margin, size * scatter));
    if (depthSpread) depthReach = Math.max(depthReach, size * Math.abs(depthSpread) + margin);
  }

  function addTimeline(timeline, pin, start, copies, base) {
    function emit(visual, launch, direction, index, seed) {
      const { style, liftDuration, endBreak } = visual;
      // The crossette event starts with its comet. Changing the split time
      // must not move the launch or stretch the four branches' animation.
      const crossette = style === "crossette";
      const rise = crossette ? 0 : visual.liftDelay ?? 0;
      const time = launch + rise;
      const cometLife = style === "comet" ? liftDuration + cometAfterglow : undefined;
      // The break is a second phase of the same shot, drawn around the tip
      // of the comet. Diameter sets only the size of this local burst.
      const burst = endBreak && {
        ...endBreak, ...eventPalette(endBreak, index), seed, angle: direction.angle, spread: 0, vertical: 0,
        height: BREAK_HEIGHTS[endBreak.diameter], time: time + liftDuration, life: lifetime(endBreak),
      };
      let life = cometLife ?? visual.duration ?? lifetime(visual);
      if (crossette) life = visual.liftDelay + crossetteBranchLife;
      if (burst) life = Math.max(life, liftDuration + burst.life);
      fitLaunch(visual, direction, burst);
      duration = Math.max(duration, time + life);
      maxRise = Math.max(maxRise, rise);
      events.push({
        pin, time, rise, life, style, decay: visual.decay, ...direction, seed,
        height: visual.height, fountainType: visual.fountainType, finish: visual.finish, liftDelay: visual.liftDelay,
        tail: visual.tail, tailColor: visual.tailColor, tailFadeTo: visual.tailFadeTo, tailEffect: visual.tailEffect,
        ...eventPalette(visual, index),
        ...(style === "comet" && { liftDuration, cometLife, scrambler: visual.scrambler, endBreak: burst }),
      });
    }

    for (const entry of timeline) {
      // Section previews omit earlier launches. Anchor a scrambler's
      // random path to its block so those cuts don't change its motion.
      let seed = events.length + 1;
      if (entry.scrambler && entry.id) {
        seed = 0;
        for (const ch of entry.id) seed = (seed * 31 + ch.charCodeAt(0)) % 1000003;
      }
      const multi = entry.multiFire;
      const count = multi?.count ?? 1;
      const [first, last] = multi ? fanAngles(multi) : [entry.angle ?? 90, entry.angle ?? 90];
      for (let i = 0; i < count; i++) {
        const fraction = count === 1 ? 0 : i / (count - 1);
        const angle = first + fraction * (last - first);
        const direction = launchDirection(base, angle, entry.elevation);
        const launch = start + entry.at + fraction * firePeriod(entry);
        for (let j = 0; j < copies; j++) {
          if (entry.liftMine) emit({ ...entry.liftMine, style: "mine" }, launch, direction, i + j, seed++);
          emit(entry, launch, direction, i + j, seed++);
        }
      }
    }
  }
  function add(cue, pin, start, copies = 1, stage = null, base = cueLaunch(cue)) {
    // Only the outer visual uses the full section length. Recursive stages
    // already have their own relative durations.
    if (!stage && cue.segmentId != null) cue = applySegmentToCue(cue, byId[cue.itemId] || cue);
    const multiple = Math.min(12, copies * Math.max(1, Math.floor(Number(cue.multiple) || 1)));
    const span = seconds(cue.duration);
    duration = Math.max(duration, start + span);
    if (cue.type === "FUSED_LINE" && cue.steps?.length) {
      const { fusedLineStepBoundariesSec } = computeShots(cue, profiles, inventory);
      const offsets = [0, ...fusedLineStepBoundariesSec];
      cue.steps.forEach((step, i) => add(step.fusedShellLine || step, pin, start + seconds(offsets[i]), multiple, null, base));
      return;
    }
    const isRack = cue.type === "RACK_SHELLS";
    const rack = isRack && rackById.get(String(cue.rackId));
    if (isRack && !rack) missingRack = true;
    const line = ["FUSED_AERIAL_LINE", "FUSED_SHELL_LINE"].includes(cue.type);
    // The single-shell picker saves an object. Fuses and some older single
    // shells use arrays. Pair each shell with its key before filtering.
    const cells = cue.fireableItem?.cellData;
    const keys = cue.fireableItem?.cells ?? cue.rackCells;
    const parts = isRack ? (Array.isArray(cells) ? cells : [cells])
      .map((cell, i) => cell?.shellId ? { ...cell, cellKey: keys?.[i] } : null).filter(Boolean) :
      line ? cue.shells?.filter(Boolean) : null;
    const effect = stage || effectFor(cue, byId);
    // Authored offsets already define every visual launch. Applying a shot
    // profile as well would repeat the entire sequence for each timestamp.
    if (effect.timeline && !parts?.length) return addTimeline(effect.timeline, pin, start, multiple, base);
    const { shots } = stage ? { shots: [] } : computeShots(cue, profiles, inventory);
    const visualSpan = span || seconds(byId[cue.itemId]?.duration) || effect.previewSeconds || 2;
    const stages = !stage && !parts?.length && effect.stages;
    if (stages && !shots.length) {
      let pos = 0;
      for (const visual of [effect, ...stages]) {
        const from = visual.at || 0;
        const until = stages[pos++]?.at ?? 100;
        add({ ...cue, duration: visualSpan * (until - from) / 100, multiple: 1 },
          pin, start + visualSpan * from / 100, multiple, visual, base);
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
      const launch = rack ? tubeLaunch(base, rack, part?.cellKey) : base;
      if (visual.timeline) {
        addTimeline(visual.timeline, pin, start + offset, multiple, launch);
        continue;
      }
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
      const life = fountain ? visualSpan : sweeping && style === "crossette" ? 2.95 : lifetime(visual);
      maxRise = Math.max(maxRise, rise);
      // Unpositioned automatic effects retain their original variation.
      // A specified tube direction replaces random aim, preserving the
      // artwork's fan and the spacing between simultaneous copies.
      const aimed = isRack || launch.angle !== 90 || launch.depthAngle !== 90;
      if (!aimed) height = Math.max(height, launch.elevation + visual.height * (isBreak(style) || style === "crossette" ? 1.48 : 1.08));
      floor = Math.min(floor, launch.elevation);
      duration = Math.max(duration, time + life);
      for (let j = 0; j < multiple; j++) {
        const seed = events.length + 1;
        const spread = fan + (multiple > 1 ? (j / (multiple - 1) - 0.5) * 0.68 :
          !aimed && lanes === 1 && count > 1 ? Math.sin(seed * 32.17) * 0.14 : 0);
        const direction = aimed
          ? launchDirection(launch, 90 - Math.asin(spread / 1.56) * 180 / Math.PI)
          : { spread, elevation: launch.elevation };
        if (aimed) fitLaunch(visual, direction);
        events.push({
          pin, time, life, style, seed, ...direction, sweeping, rise, tail, finish, height: visual.height, decay: visual.decay,
          ...(style === "comet" && { tailEffect: visual.tail, scrambler: visual.scrambler }),
          fountainType: visual.fountainType, tailColor: visual.tailColor, tailFadeTo: visual.tailFadeTo,
          colors: palette, fadeTo: visual.fadeTo,
          color: palette[(i + j) % palette.length],
          accent: palette[(i + j + 1) % palette.length],
        });
      }
    }
  }
  for (const cue of items) add(cue, originOf(cue), seconds(cue.startTime));
  const lighting = buildLights({ items: all, showReceivers, dmxTypes, originOf });
  const { lights } = lighting;
  if (lights.length) {
    duration = Math.max(duration, lighting.duration);
    // Leave some sky for the beams in a show without fireworks.
    height = Math.max(height, lighting.height + 24);
    reach = Math.max(reach, lighting.reach + 4);
    depthReach = Math.max(depthReach, lighting.depthReach);
  }
  events.sort((a, b) => a.time - b.time);
  // Keep long fountains in separate time windows. A minute-long fountain
  // should never force every frame to search a minute of shell breaks.
  const windows = new Map();
  for (const event of events) {
    const width = event.life <= maxLife ? maxLife : 2 ** Math.ceil(Math.log2(event.life));
    if (!windows.has(width)) windows.set(width, []);
    windows.get(width).push(event);
  }
  return { events, lights, pins, missing, audience, missingRack, duration, height, floor, reach, depthReach, maxRise, windows };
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
