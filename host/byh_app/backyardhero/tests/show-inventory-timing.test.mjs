import test from "node:test";
import assert from "node:assert/strict";
import { hydrateShowCue, inventoryTimingChanges, keepPlacedTiming } from "../src/util/showInventoryTiming.js";
import { computeShowWarnings } from "../src/util/showWarnings.js";
import { computeShots } from "../src/util/timelineShots.js";
import { BaseShowConverter } from "../src/util/showImport/BaseShowConverter.js";

const cake = { id: 12, type: "CAKE_500G", name: "Gold", duration: 10, fuse_delay: 1, lift_delay: null };
const shell = { id: "pack", type: "AERIAL_SHELL", lift_delay: 2, fuse_delay: 0.5 };
const cue = {
  id: 42, itemId: cake.id, name: "Finale", type: cake.type, duration: 10, metaDelaySec: 0.5,
  delay: 1.5, startTime: 25, zone: "RX1", target: 3, locked: true, multiple: 2, stepId: "last",
};

test("reopening keeps the saved bar and delay until the reviewed edit, including repeated placements", () => {
  const inventory = { 12: { ...cake, duration: "14.5", fuse_delay: "2", color: "red" } };
  const saved = [cue, { ...cue, id: 90, target: 4, metaDelaySec: 0, delay: 1 }];
  const items = saved.map(item => Object.freeze(hydrateShowCue(item, inventory)));
  assert.equal(items[0].duration, 10);
  assert.equal(items[0].delay, 1.5);
  assert.equal(items[0].color, "red");
  const warnings = computeShowWarnings(items, inventory);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].kind, "inventory-timing");
  const { changes } = warnings[0];
  assert.deepEqual(changes.map(c => c.before), items);
  const updated = changes.map(c => c.after);
  assert.deepEqual(updated[0], { ...items[0], duration: 14.5, delay: 2.5 });
  assert.equal(updated[1].delay, 2);
  assert.deepEqual(computeShowWarnings(updated, inventory), []);
  assert.equal(computeShowWarnings(items, inventory).length, 1); // Undo
});

test("photos, stock, unrelated items, numeric formatting and missing references don't warn", () => {
  const inventory = {
    12: { ...cake, name: "New", available_ct: 0, image: "photo", unit_cost: 2,
      duration: "10.0", fuse_delay: "1", lift_delay: 5, metadata: { notes: "edited" } },
    17: { ...cake, id: 17, duration: 22 },
  };
  const items = [cue, { ...cue, itemId: 99 }, { id: 12, type: "GENERIC", duration: 3 }];
  assert.deepEqual(inventoryTimingChanges(items, inventory), []);
  assert.deepEqual(inventoryTimingChanges([cue], {}), []);
  assert.deepEqual(inventoryTimingChanges([{ ...cue, delay: 0.3, metaDelaySec: 0.1 }],
    { 12: { ...cake, fuse_delay: 0.2 } }), []);
});

test("moving, renaming or adding padding doesn't accept pending inventory timing", () => {
  const edited = { ...cue, name: "Gold", startTime: 30, duration: 15, delay: 3 };
  const moved = keepPlacedTiming(cue, edited);
  assert.deepEqual(moved, { ...cue, name: "Gold", startTime: 30 });
  const padded = keepPlacedTiming(cue, { ...edited, metaDelaySec: 2 });
  assert.equal(padded.delay, 3);
  assert.equal(padded.duration, 10);
  const legacy = keepPlacedTiming({ ...cue, metaDelaySec: undefined }, { ...edited, metaDelaySec: 0 });
  assert.equal(legacy.delay, cue.delay);
  assert.equal("metaDelaySec" in legacy, false);
  const replacement = { ...edited, itemId: 23 };
  assert.equal(keepPlacedTiming(cue, replacement), replacement);
});

test("a previously untimed item can gain a duration, and zero is a real duration and delay", () => {
  const loaded = hydrateShowCue({ ...cue, duration: null }, { 12: cake });
  assert.equal(loaded.duration, 0);
  assert.equal(inventoryTimingChanges([loaded], { 12: cake })[0].after.duration, 10);
  const [{ after }] = inventoryTimingChanges([{ ...cue, metaDelaySec: 0 }],
    { 12: { ...cake, duration: 0, fuse_delay: 0 } });
  assert.equal(after.duration, 0);
  assert.equal(after.delay, 0);
});

test("section timing uses its stable id and ignores the parent and other sections", () => {
  const section = { ...cue, segmentId: "a", duration: 3 };
  const inventory = { 12: { ...cake, duration: 20, metadata: JSON.stringify({
    segments: [{ id: "b", duration: 12 }, { id: "a", duration: 4, color: "blue" }],
  }) } };
  const loaded = hydrateShowCue(section, inventory);
  assert.equal(loaded.duration, 3);
  assert.equal(loaded.color, "blue");
  assert.equal(loaded.segmentIndex, 1);
  const [{ after }] = inventoryTimingChanges([loaded], inventory);
  assert.equal(after.duration, 4);
  assert.equal(after.name, cue.name);
  assert.deepEqual(inventoryTimingChanges([after], inventory), []);
  assert.deepEqual(inventoryTimingChanges([section], { 12: cake }), []);
});

test("direct shells ignore fuse edits, lift edits respect the extra delay, and single shots default to 1s", () => {
  const direct = { ...cue, type: shell.type, itemId: shell.id, noFuseDelay: true,
    shellNumber: 4, duration: 1, delay: 2.5 };
  assert.deepEqual(inventoryTimingChanges([direct], { pack: { ...shell, fuse_delay: 3 } }), []);
  const [{ after }] = inventoryTimingChanges([direct], { pack: { ...shell, lift_delay: "2.25" } });
  assert.equal(after.delay, 2.75);
  assert.equal(after.shellNumber, 4);
  assert.equal(after.noFuseDelay, true);
  const shot = { ...cue, type: "COMET", duration: 1, delay: 1 };
  const inventory = { 12: { type: "COMET", lift_delay: 0.5, duration: 0 } };
  assert.deepEqual(inventoryTimingChanges([shot], inventory), []);
  inventory[12].lift_delay = null;
  assert.equal(inventoryTimingChanges([shot], inventory)[0].after.delay, 0.5);
});

test("legacy totals survive a duration update and new imported cues store a known zero offset", () => {
  for (const offset of [undefined, null, "", "unknown"]) {
    const old = { ...cue, delay: 9, metaDelaySec: offset };
    assert.deepEqual(inventoryTimingChanges([old], { 12: cake }), []);
    const [{ after }] = inventoryTimingChanges([old], { 12: { ...cake, duration: 15 } });
    assert.equal(after.delay, 9);
    assert.equal(after.duration, 15);
  }
  const show = BaseShowConverter.buildShowPayload({
    conversion: { cues: [{ label: "Gold" }] }, itemMatches: { Gold: 12 }, inventoryById: { 12: cake },
  });
  const imported = JSON.parse(show.display_payload);
  assert.equal(imported[0].metaDelaySec, 0);
  assert.equal(inventoryTimingChanges(imported, { 12: { ...cake, fuse_delay: 0 } })[0].after.delay, 0);
});

test("fused steps move internal boundaries even when the total duration stays the same", () => {
  const steps = [{ itemId: 12, duration: 10, fuseDelay: 1 }, { itemId: 13, duration: 7, fuseDelay: 2 }];
  const line = { type: "FUSED_LINE", steps, firstStepFuseDelay: 1, duration: 19, delay: 1.5 };
  const inventory = { 12: { ...cake, duration: 12 }, 13: { ...cake, id: 13, duration: 5 } };
  const [{ after }] = inventoryTimingChanges([line], inventory);
  assert.equal(after.duration, 19);
  assert.equal(after.delay, 1.5);
  assert.deepEqual(after.steps.map(s => s.fuseDelay), [1, 2]);
  assert.deepEqual(computeShots(after, {}, []).fusedLineStepBoundariesSec, [14]);
  assert.equal(steps[0].duration, 10);
  assert.deepEqual(inventoryTimingChanges([after], inventory), []);
});

test("fused shells, nested shell lines and racks use the new rate with their own lead-ins", () => {
  const fuse = { id: 3, type: "FUSE", burn_rate: 1 };
  const line = { type: "FUSED_AERIAL_LINE", fuse, shells: [shell, shell], spacing: 6, leadInInches: 3,
    duration: 3, delay: 3.25, metaDelaySec: 0.5 };
  const inventory = { 3: { ...fuse, burn_rate: 2 }, pack: { ...shell, lift_delay: 3 } };
  const rack = { type: "RACK_SHELLS", duration: 1, delay: 3.25, metaDelaySec: 0.5,
    rackSpacing: { x: 3, y: 4 }, fireableItem: { type: "fused", fuse: { type: "3", leadIn: 3 },
      cells: ["0_0", "2_0"], cellData: [{ shellId: "pack" }, { shellId: "pack" }] } };
  const single = { ...rack, fireableItem: { type: "single", cellData: { shellId: "pack", direct: true } } };
  const nested = { type: "FUSED_LINE", duration: 3, delay: 1,
    steps: [{ type: "FUSED_SHELL_LINE", fusedShellLine: line, duration: 3, fuseDelay: 1 }] };
  const updated = inventoryTimingChanges([line, rack, single, nested], inventory).map(c => c.after);
  assert.deepEqual(updated.map(c => [c.duration, c.delay]), [[4.5, 4.5], [1.5, 4.5], [2, 3.5], [4.5, 1]]);
  const rackShots = item => computeShots(item, {}, Object.values(inventory)).shots;
  assert.deepEqual(rackShots(rack), [[0, 500], [500, 1000]]);
  assert.deepEqual(rackShots(updated[1]), [[0, 500], [1000, 1500]]);
  assert.equal(updated[3].steps[0].fusedShellLine.fuse.burn_rate, 2);
  assert.equal(updated[0].shells[0].lift_delay, 3);
  assert.equal(line.shells[0].lift_delay, 2);
  assert.deepEqual(inventoryTimingChanges(updated, inventory), []);
});
