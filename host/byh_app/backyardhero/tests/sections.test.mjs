import test from "node:test";
import assert from "node:assert/strict";
import { applySegmentToCue, segmentTiming } from "../src/util/segments.js";
import { confirmSectionCuts, sectionBounds, sectionsSettled, withEffect, withSectionCut } from "../src/util/simulation/effects.js";
import { saveSections, sectionShots, sectionsFrom3d } from "../src/util/simulation/sections.js";
import { combineSectionEffects } from "../src/util/simulation/scene.js";
import { inventoryTimingChanges } from "../src/util/showInventoryTiming.js";
import { publicProduct } from "../src/util/showImport/catalog.js";
import { computeShots } from "../src/util/timelineShots.js";

const peony = (id, at, ...colors) => ({ id, at, style: "peony", height: 50, colors, liftDelay: 1 });
const cake = (segments, blocks, extra) => ({ id: 1, name: "Cake", type: "CAKE_500G", duration: 30,
  metadata: { segments, ...(blocks && { simulation3d: { version: 2, timeline: blocks } }) }, ...extra });
const blocks = [peony("a", 0, "#ffffff"), peony("b", 1, "#ff0000"), peony("c", 10, "#00ff00"), peony("d", 14, "#0000ff"),
  peony("e", 15, "#0000ff")];
const ids = (...list) => list.map(id => ({ id }));

test("blank sections share the time the others leave over", () => {
  const item = cake([{ id: "x", duration: 10 }, { id: "y", duration: "" }, { id: "z" }]);
  const [x, y, z] = item.metadata.segments;
  assert.deepEqual(segmentTiming(item, x), { seconds: 10, estimated: false });
  assert.deepEqual(segmentTiming(item, y), { seconds: 10, estimated: true });
  assert.equal(applySegmentToCue({ segmentId: "z", duration: 30 }, item).duration, 10);
  // Typed sections already fill the piece, or the piece has no duration.
  assert.equal(segmentTiming({ ...item, duration: 9 }, z).seconds, 3);
  assert.equal(segmentTiming({ ...item, duration: null, metadata: { segments: ids("z") } }, z).seconds, 0);
});

test("one effect per section settles the ranges, and 3D replaces typed values", () => {
  const item = cake([{ id: "x", duration: 99, color: "#123456" }, { id: "y" }], [blocks[1], blocks[2]]);
  const { segments, segmentsGuessed } = saveSections(item);
  assert.equal(segmentsGuessed, undefined);
  assert.deepEqual(segments.map(s => s.color), ["#ff0000", "#00ff00"]);
  assert.ok(segments[0].duration > 1 && segments[0].duration < 10);
  assert.equal(segments[0].duration, segments[1].duration);
  const metadata = saveSections(item);
  assert.equal(saveSections({ ...item, metadata }), metadata);
});

test("guessed ranges stay put but never replace values until they are adjusted or confirmed", () => {
  const typed = [{ id: "x", duration: 8, color: "#123456" }, { id: "y", duration: 8 }];
  const item = cake(typed, blocks);
  const guessed = { ...item, metadata: saveSections(item) };
  assert.equal(guessed.metadata.segmentsGuessed, true);
  assert.deepEqual(guessed.metadata.segments.map(s => s.duration), [8, 8]);
  assert.equal(guessed.metadata.segments[0].color, "#123456");
  assert.equal(guessed.metadata.segments[1].simulationRange.startId, "c");
  assert.equal(saveSections(guessed).segmentsGuessed, true);
  assert.equal(publicProduct(guessed).segments[1].simulationRange, undefined);

  const entries = guessed.metadata.simulation3d.timeline;
  for (const metadata of [confirmSectionCuts(guessed, entries), withSectionCut(guessed, entries, "y", 3)]) {
    assert.equal(sectionsSettled(metadata), true);
    const saved = saveSections({ ...guessed, metadata });
    assert.equal(saved.segmentsGuessed, undefined);
    assert.equal(saved.segments[1].color, "#0000ff");
    assert.notEqual(saved.segments[1].duration, 8);
    assert.equal(publicProduct({ ...item, metadata: saved }).segments[1].simulationRange.startId, saved.segments[1].simulationRange.startId);
  }
});

test("sections without durations start from an even split", () => {
  const item = cake(ids("x", "y"), blocks);
  const segments = item.metadata.segments;
  assert.deepEqual(sectionBounds(blocks, segments, segments[1]), { start: 3, end: 4 });
  assert.equal(sectionsFrom3d(item).size, 0);
});

test("the duration covers the last fade, and the color skips white", () => {
  const item = cake(ids("x", "y"), blocks);
  const metadata = withSectionCut(item, blocks, "y", 2);
  const found = sectionsFrom3d({ ...item, metadata });
  assert.equal(found.get("x").color, "#ff0000");
  assert.equal(found.get("y").color, "#0000ff");
  assert.equal(Math.round((found.get("y").duration - found.get("x").duration) * 100) / 100, 4);
});

test("removing the 3D keeps the last saved values", () => {
  const item = cake(ids("x", "y"), [blocks[1], blocks[2]]);
  const metadata = saveSections(item);
  const cleared = { ...item, metadata: withEffect(metadata, null) };
  assert.equal(sectionsFrom3d(cleared).size, 0);
  assert.equal(saveSections(cleared).segments[0].duration, metadata.segments[0].duration);
});

test("placed cues offer the 3D length for review and mark each shot in its color", () => {
  const item = cake([{ id: "x", duration: 5 }, { id: "y", duration: 5 }], blocks);
  const cue = { type: item.type, itemId: 1, segmentId: "y", duration: 5, delay: 0 };
  const saved = { ...item, metadata: JSON.stringify(saveSections({ ...item, metadata: withSectionCut(item, blocks, "y", 2) })) };
  const [{ after }] = inventoryTimingChanges([cue], { 1: saved });
  assert.equal(after.duration, JSON.parse(saved.metadata).segments[1].duration);
  const { shots } = computeShots(after, {}, [saved], sectionShots);
  assert.deepEqual(shots.map(s => [s[0], s[2]]), [[0, "#00ff00"], [4000, "#0000ff"], [5000, "#0000ff"]]);
  // Ticks never overlap, so the bar's own color and length stay readable.
  assert.ok(shots.every((s, i) => s[1] > s[0] && s[1] <= (shots[i + 1]?.[0] ?? after.duration * 1000)));
  // A bar that has not been reloaded clips its marks.
  assert.deepEqual(sectionShots({ ...cue, duration: 4.1 }, saved).map(s => s.slice(0, 2)), [[0, 200], [4000, 4100]]);
  const line = { type: "FUSED_LINE", steps: [{ ...after, duration: 2 }, { ...after, fuseDelay: 1 }] };
  assert.equal(computeShots(line, {}, [saved], sectionShots).shots[1][0], 3000);
  assert.deepEqual(computeShots(after, {}, [saved]).shots, []);
});

test("combining saved sections spaces blank durations", () => {
  const effect = { version: 1, style: "peony", colors: ["#ff0000"], height: 50, shots: 1 };
  const item = cake([{ id: "x", simulation3d: effect }, { id: "y", simulation3d: effect }]);
  assert.deepEqual(combineSectionEffects(item).simulation3d.timeline.map(e => e.at), [0, 15]);
});
