// Non-blocking authoring warnings surfaced on the editor's Show Details tab.
// Each warning: { id, kind, title, detail }. Add new rules here.

import { computeSegmentWarnings } from "./segments.js";
import { inventoryTimingChanges } from "./showInventoryTiming.js";
import { controlConflicts, controlItems, cueNumber, settingsProblem } from "./control.js";
import { fixtureGroups, isDmxEntry, isDmxItem, lookOverlaps, typeName, typeOutdated } from "./dmx.js";
import { RF433_REPEAT_DEFAULT, findBilusocnLateCues, rf433MinSpacingMs } from "./rf433.js";

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

// Show time as m:ss.ss (timeline seconds can be fractional).
const fmtTime = (sec) => {
  const s = Math.max(0, sec);
  const m = Math.floor(s / 60);
  return `${m}:${(s - m * 60).toFixed(2).padStart(5, "0")}`;
};

const fmtDelay = (ms) => (ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${ms} ms`);

// opts.bilusocnZones: Set of zone ids owned by Bilusocn entries.
// opts.showReceivers: the show's receivers, for the lights on each.
// opts.sequence: a manual sequence, where only actions in one step can overlap.
// opts.dmxTypes: DMX device types by ID.
// opts.rf433RepeatCt: the dongle's Bilusocn repeat setting (default 8).
export function computeShowWarnings(items, inventoryById, opts = {}) {
  const out = [];

  const changes = inventoryTimingChanges(items, inventoryById);
  if (changes.length) {
    out.push({
      id: "inventory-timing",
      kind: "inventory-timing",
      title: `Inventory timing changed for ${plural(changes.length, "cue")}`,
      detail: "Choose Review changes to compare the saved timing with inventory and reload the affected cues.",
      changes,
    });
  }

  // Partially-used segmented pieces: every section must be used as many
  // times as the most-used section, or the rest of each sliced piece is wasted.
  for (const w of computeSegmentWarnings(items, inventoryById)) {
    const parts = w.missing.map((m) =>
      `${m.label} ×${m.need}` + (m.used ? ` (used ${m.used} of ${w.pieces})` : "")
    );
    out.push({
      id: `segments:${w.itemId}`,
      kind: "segments",
      itemId: w.itemId,
      title: `${w.pieceName}: unused sections`,
      detail:
        `${plural(w.pieces, "piece")} sliced into ${w.segmentCount} sections. ` +
        `Also place ${parts.join(", ")} to fully use ${w.pieces === 1 ? "it" : "them"}.`,
      missing: w.missing,
    });
  }

  // Bilusocn cues too close together: the base sends one at a time, so
  // later cues in a tight run fire late.
  const repeatCt = opts.rf433RepeatCt ?? RF433_REPEAT_DEFAULT;
  const spacingMs = rf433MinSpacingMs(repeatCt);
  for (const c of findBilusocnLateCues(items, opts.bilusocnZones, repeatCt)) {
    const span = c.toSec > c.fromSec
      ? `from ${fmtTime(c.fromSec)} to ${fmtTime(c.toSec)}`
      : `at ${fmtTime(c.fromSec)}`;
    out.push({
      id: `rf433-spacing:${c.firstItemId}`,
      kind: "rf433-spacing",
      itemId: c.firstItemId,
      itemIds: c.itemIds,
      title: `Bilusocn cues too close together at ${fmtTime(c.fromSec)}`,
      detail:
        `${plural(c.count, "Bilusocn cue")} ${span} need at least ${spacingMs} ms between them ` +
        `at ${repeatCt} ${repeatCt === 1 ? "repeat" : "repeats"}. The base sends them one at a time, ` +
        `so the last one fires up to ${fmtDelay(c.maxLateMs)} late. Spread them out, or lower ` +
        `Bilusocn repeats in the dongle settings.`,
    });
  }

  out.push(...controlWarnings(items, opts));
  out.push(...lightWarnings(items, opts.showReceivers || [], opts.dmxTypes));

  return out;
}

// The base refuses to load a show with any of the first three.
function controlWarnings(items, { sequence, bilusocnZones, showReceivers }) {
  const out = [];
  for (const { kind, item, other } of controlConflicts(items, { steps: sequence })) {
    out.push({
      id: `control-${kind}:${item.id}:${other.id}`,
      kind: `control-${kind}`,
      itemId: item.id,
      itemIds: [item.id, other.id],
      title: kind === "fires"
        ? `Cue ${item.zone}:${cueNumber(item)} both fires and is a control action`
        : `Control actions overlap on cue ${item.zone}:${cueNumber(item)}`,
      detail: kind === "fires"
        ? `${other.name} fires the cue that ${item.name} controls. The show will not load until one of them moves to another cue.`
        : `${item.name} starts before ${other.name} has finished${sequence ? ", in the same step" : ""}. The show will not load until they are apart.`,
    });
  }
  const cues = new Map((showReceivers || []).filter((e) => e?.id && !isDmxEntry(e)).map((e) => [String(e.id), Number(e.cues) || 0]));
  for (const item of controlItems(items)) {
    const problem = bilusocnZones?.has(item.zone) || bilusocnZones?.has(String(item.zone))
      ? "Its receiver is a Bilusocn one, which can only fire. Move it to another receiver."
      : showReceivers && !(cueNumber(item) <= cues.get(String(item.zone)))
        ? "Its cue is no longer in the show. Open the action and choose another."
        : settingsProblem(item.control);
    if (problem) {
      out.push({
        id: `control-invalid:${item.id}`, kind: "control-invalid", itemId: item.id,
        title: `${item.name} cannot run`, detail: problem,
      });
    }
  }
  return out;
}

function lightWarnings(items, showReceivers, dmxTypes) {
  const out = [];
  const entries = showReceivers.filter(isDmxEntry);
  const fixtureOf = (item) => entries.find((e) => String(e.id) === String(item.zone))
    ?.fixtures?.find((f) => f.id === item.dmx?.fixture);

  for (const { first, second, group } of lookOverlaps(items)) {
    const fixture = fixtureOf(second);
    const name = fixtureGroups(fixture).find((g) => g.id === group)?.name || "a group";
    out.push({
      id: `dmx-overlap:${first.id}:${second.id}:${group}`,
      kind: "dmx-overlap",
      itemId: second.id,
      itemIds: [first.id, second.id],
      title: `Looks overlap on ${fixture?.name || "a light"} at ${fmtTime(second.startTime)}`,
      detail: `${second.name} takes over ${name} before ${first.name} has finished with it.`,
    });
  }

  for (const item of items || []) {
    if (!isDmxItem(item)) continue;
    const fixture = fixtureOf(item);
    const known = new Set(fixtureGroups(fixture).map((g) => g.id));
    if (fixture && (item.dmx.groups || []).every((g) => known.has(g.group))) continue;
    out.push({
      id: `dmx-lost:${item.id}`,
      kind: "dmx-lost",
      itemId: item.id,
      title: `${item.name} has no light to run on`,
      detail: fixture
        ? `${fixture.name} no longer has one of the groups it uses. Open the look and choose again.`
        : "Its light is no longer in the show. Open the look and choose another, or delete it.",
    });
  }

  for (const entry of entries) {
    for (const fixture of entry.fixtures || []) {
      if (!dmxTypes || !typeOutdated(fixture, dmxTypes)) continue;
      out.push({
        id: `dmx-type:${entry.id}:${fixture.id}`,
        kind: "dmx-type",
        title: `${fixture.name} uses an older ${typeName(fixture.type)}`,
        detail: "The device type has changed since this light was added. "
          + "To use the new one, open the light in the Target Grid and choose Update from library.",
      });
    }
  }
  return out;
}
