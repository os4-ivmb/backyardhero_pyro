import { applySegmentToCue, findCueSegment, segmentTiming } from "./segments.js";
import { rackFuseDistances } from "./timelineShots.js";
import { inventoryDelay, inventoryDelayParts, isSingleShot } from "./singleShot.js";

const hasNumber = (value) => Number.isFinite(value) ||
  (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value)));
const seconds = (value) => hasNumber(value) ? Number(value) : 0;
const differs = (a, b) => Math.abs(seconds(a) - seconds(b)) > 1e-9;
export const hasRecordedExtraDelay = (cue) => hasNumber(cue.metaDelaySec);

// Keep pre-show times signed, but don't warn on floating point noise at zero.
export function cueFireTime(cue) {
  const time = seconds(cue.startTime) - seconds(cue.delay);
  return Math.abs(time) < 1e-9 ? 0 : time;
}

// Round before splitting minutes so 59.999 can't become 0:60.00.
export function formatShowClock(value, precision = 2) {
  if (!Number.isFinite(Number(value))) return "—";
  const scale = 10 ** precision;
  const ticks = Math.round(Math.abs(value) * scale);
  const minutes = Math.floor(ticks / (60 * scale));
  const rest = ((ticks % (60 * scale)) / scale).toFixed(precision).padStart(3 + precision, "0");
  return `${value < 0 && ticks ? "-" : ""}${minutes}:${rest}`;
}

// Imported timings and fuse runs can carry a third decimal place.
export const formatFireClock = time => formatShowClock(time, Math.round(time * 1000) % 10 ? 3 : 2);

export function withDefaultShellDuration(cue) {
  return (cue.type === "AERIAL_SHELL" || isSingleShot(cue.type)) && !(Number(cue.duration) > 0)
    ? { ...cue, duration: 1 }
    : cue;
}

// Loading a show (including a recovered draft) can fill in colours, labels
// and other inventory metadata. Keep the saved bar until the user reloads.
export function hydrateShowCue(cue, inventoryById) {
  const inv = inventoryById[cue.itemId];
  if (!inv) return cue;
  const { id, ...fields } = inv;
  const merged = applySegmentToCue({ ...fields, ...cue }, inv);
  return withDefaultShellDuration({ ...merged, duration: seconds(cue.duration) });
}

// The edit form rebuilds a cue from live inventory. Renaming or moving
// that cue shouldn't accept a pending reload as a side effect.
export function keepPlacedTiming(before, edited) {
  const sameItem = before.itemId != null && before.itemId === edited.itemId &&
    before.segmentId === edited.segmentId;
  const sameRack = before.fireableItem && before.fireableItem === edited.fireableItem;
  if (!sameItem && !sameRack) return edited;
  const next = { ...edited, duration: before.duration };
  if (!!before.noFuseDelay !== !!edited.noFuseDelay) return next;
  const delta = seconds(edited.metaDelaySec) - seconds(before.metaDelaySec);
  if (hasRecordedExtraDelay(before)) next.delay = seconds(before.delay) + delta;
  else if (!delta) {
    next.delay = before.delay;
    delete next.metaDelaySec;
  }
  return next;
}

const leadInSeconds = (inches, fuse) => seconds(inches) / 12 * seconds(fuse?.burn_rate);

// Shared by placement and reload. The lead-in precedes the bar, so only
// the length between shells contributes to its width.
export function shellLineTiming({ fuse, spacing, leadInInches, shells }) {
  const rate = seconds(fuse?.burn_rate);
  const shellDelay = (shell) => seconds(shell?.fuse_delay) + seconds(shell?.lift_delay);
  return {
    duration: seconds(spacing) * (shells.length - 1) / 12 * rate + shellDelay(shells.at(-1)),
    delay: leadInSeconds(leadInInches, fuse) + shellDelay(shells[0]),
  };
}

export function fusedLineDuration(steps) {
  return steps.reduce((total, step, i) =>
    total + (i ? Math.max(0, seconds(step.fuseDelay)) : 0) + seconds(step.duration), 0);
}

export function rackTiming({ fireableItem, rackSpacing }, inventoryById) {
  if (!fireableItem) return null;
  const { type, cellData, cells, fuse } = fireableItem;
  const first = Array.isArray(cellData) ? cellData[0] : cellData;
  const shell = inventoryById[first?.shellId];
  if (!shell) return null;
  if (type === "single") {
    return {
      duration: seconds(shell.duration) || 2,
      delay: inventoryDelay(shell, { noFuseDelay: first.direct }),
    };
  }
  const wire = inventoryById[fuse?.type];
  if (type !== "fused" || wire?.type !== "FUSE" || !Array.isArray(cells) || cells.length < 2) return null;
  const inches = rackFuseDistances(cells, rackSpacing ?? undefined).at(-1);
  if (!Number.isFinite(inches)) return null;
  const rate = seconds(wire.burn_rate);
  return {
    duration: inches / 12 * rate + 0.5,
    delay: leadInSeconds(fuse.leadIn, wire) + inventoryDelay(shell),
  };
}

// Only the first ignition contributes to pre-fire. Subsequent gaps and
// launches are part of the effect bar itself.
function intrinsicDelayParts(cue, inventoryById) {
  if (cue.type === "FUSED_LINE") {
    return { fuse: seconds(cue.firstStepFuseDelay ?? cue.steps?.[0]?.fuseDelay), lift: 0 };
  }
  if (cue.type === "FUSED_AERIAL_LINE" || cue.type === "FUSED_SHELL_LINE") {
    const first = cue.shells?.[0];
    return {
      fuse: leadInSeconds(cue.leadInInches, cue.fuse) + seconds(first?.fuse_delay),
      lift: seconds(first?.lift_delay),
    };
  }
  if (cue.type === "RACK_SHELLS") {
    const { type, cellData, fuse } = cue.fireableItem || {};
    const first = Array.isArray(cellData) ? cellData[0] : cellData;
    const shell = inventoryById[first?.shellId];
    const parts = inventoryDelayParts(shell, { noFuseDelay: type === "single" && first?.direct });
    if (type === "fused") parts.fuse += leadInSeconds(fuse?.leadIn, inventoryById[fuse?.type]);
    return parts;
  }
  // Prefer the placed copy, including edits that haven't been reloaded.
  const item = cue.fuse_delay != null || cue.lift_delay != null || cue.fuseDelay != null
    ? cue : inventoryById[cue.itemId] ?? cue;
  return inventoryDelayParts(item, cue);
}

// The saved total determines the firing position even when an inventory
// reference is missing, has changed, or the show was imported with fixed times.
export function preFireTiming(cue, inventoryById = {}) {
  const delay = seconds(cue.delay);
  if (delay <= 0) return null;
  const generic = cue.type === "GENERIC" && cue.itemId == null && !cue.importSource;
  const added = generic ? delay : seconds(cue.metaDelaySec);
  const parts = [];
  const extra = added > 0 && added <= delay ? added : 0;
  if (extra) parts.push({ kind: "extra", seconds: extra });
  if (delay > extra) {
    const { fuse, lift } = intrinsicDelayParts(cue, inventoryById);
    // Some authoring paths round the total to the nearest millisecond.
    if (fuse >= 0 && lift >= 0 && fuse + lift > 0 && Math.abs(extra + fuse + lift - delay) <= 0.0005) {
      if (fuse) parts.push({ kind: "fuse", seconds: fuse });
      if (lift) parts.push({ kind: "lift", seconds: lift });
    } else {
      parts.push({ kind: "unknown", seconds: delay - extra });
    }
  }
  return { delay, parts };
}

// Legacy cues only stored the total. Never guess how much of that was the
// operator's extra delay. Zero is an explicit, known offset.
function retime(cue, { duration, delay }) {
  const total = hasRecordedExtraDelay(cue) ? Number(cue.metaDelaySec) + delay : cue.delay;
  if (!differs(cue.duration, duration) && !differs(cue.delay, total)) return cue;
  return { ...cue, duration, delay: total };
}

function updatedShellLine(line, inventoryById) {
  if (!line?.fuse || !Array.isArray(line.shells) || !line.shells.length || !line.shells.every(Boolean)) return line;
  const wire = inventoryById[line.fuse.id];
  const fuse = wire?.type === "FUSE" && differs(wire.burn_rate, line.fuse.burn_rate)
    ? { ...line.fuse, burn_rate: wire.burn_rate } : line.fuse;
  const shells = line.shells.map((shell) => {
    const inv = inventoryById[shell.id];
    return inv && (differs(shell.fuse_delay, inv.fuse_delay) || differs(shell.lift_delay, inv.lift_delay))
      ? { ...shell, fuse_delay: inv.fuse_delay, lift_delay: inv.lift_delay } : shell;
  });
  if (fuse === line.fuse && shells.every((shell, i) => shell === line.shells[i])) return line;
  const next = retime(line, shellLineTiming({ ...line, fuse, shells }));
  if (next === line && (fuse === line.fuse || shells.length === 1)) return line;
  return { ...next, fuse, shells };
}

function inventoryDuration(cue, inv, step = false) {
  // A removed section must never expand into the entire piece.
  if (cue.segmentId != null) {
    const seg = findCueSegment(cue, inv)?.seg;
    return (seg && segmentTiming(inv, seg).seconds) || seconds(cue.duration);
  }
  if (!hasNumber(inv.duration)) return seconds(cue.duration);
  const duration = Number(inv.duration);
  if (duration > 0) return duration;
  // Within fused lines only single shots have a default span.
  return isSingleShot(cue.type) || (!step && cue.type === "AERIAL_SHELL") ? 1 : 0;
}

function updatedCue(cue, inventoryById) {
  if (cue.type === "RACK_SHELLS") {
    const timing = rackTiming(cue, inventoryById);
    return timing ? retime(cue, timing) : cue;
  }
  if (cue.type === "FUSED_AERIAL_LINE" || cue.type === "FUSED_SHELL_LINE") {
    return updatedShellLine(cue, inventoryById);
  }
  if (cue.type === "FUSED_LINE" && Array.isArray(cue.steps)) {
    // Step fuseDelay values are authored gaps, independent of inventory
    // fuse delays. The first gap belongs to the cue's lead-in.
    const steps = cue.steps.map((step) => {
      if (step.fusedShellLine) {
        const line = updatedShellLine(step.fusedShellLine, inventoryById);
        return line === step.fusedShellLine ? step : { ...step, fusedShellLine: line, duration: line.duration };
      }
      const inv = inventoryById[step.itemId];
      if (!inv) return step;
      const duration = inventoryDuration(step, inv, true);
      return differs(step.duration, duration) ? { ...step, duration } : step;
    });
    return steps.some((step, i) => step !== cue.steps[i])
      ? { ...cue, steps, duration: fusedLineDuration(steps) } : cue;
  }
  const inv = inventoryById[cue.itemId];
  if (!inv) return cue;
  const next = retime(cue, { duration: inventoryDuration(cue, inv), delay: inventoryDelay(inv, cue) });
  return next === cue ? cue : applySegmentToCue({
    ...next, fuse_delay: inv.fuse_delay, lift_delay: inv.lift_delay,
  }, inv);
}

// Build the exact replacements for review. Compare effective timings only,
// so a stock, cost, image or other metadata edit cannot trigger a reload.
export function inventoryTimingChanges(items, inventoryById) {
  const changes = [];
  if (!inventoryById) return changes;
  for (const before of items || []) {
    const after = updatedCue(before, inventoryById);
    if (after !== before) changes.push({ before, after });
  }
  return changes;
}
