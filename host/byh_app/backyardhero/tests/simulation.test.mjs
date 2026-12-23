import test from "node:test";
import assert from "node:assert/strict";
import { showConfigNeedsSave, parseShowConfig } from "../src/util/showConfig.js";
import { catalogRecordToInventoryPayload } from "../src/util/showImport/catalog.js";
import { generateEffect, readEffects, savedEffect, withEffect, validateEffect, STYLES, FOUNTAIN_TYPES, MAX_STAGES } from "../src/util/simulation/effects.js";
import { generateSectionEffect, withSectionEffect, readSectionSet, sectionSetFor, MAX_FILE_SIZE } from "../src/util/simulation/effects.js";
import { BREAK_DIAMETERS, hasSavedRender, validateEntry, withSectionCut, saveSectionCuts, sectionChunks, sectionBounds, exportSectionEffect } from "../src/util/simulation/effects.js";
import { deleteTimelineEffects, pasteTimeline, sectionTimeline } from "../src/util/simulation/effects.js";
import { buildScene, combineSectionEffects, effectFor, layoutOrigins, previewOffset, timelineEntries, visibleEvents } from "../src/util/simulation/scene.js";
import { axisAngle } from "../src/util/simulation/launch.js";
import { rackFields, readRack } from "../src/util/rackLayout.js";
import { itemScene, renderShotProfile } from "../src/util/simulation/itemScene.js";
import { computeShots } from "../src/util/timelineShots.js";
import { cameraFor, makeRenderer, fishOffset, crossettePaths, scramblerPath, horsetailPath } from "../src/components/simulation/drawScene.js";
import { buildShowReceiverCueMap } from "../src/util/showReceivers.js";

const shell = { id: "pack-uuid", name: "Shell pack", type: "AERIAL_SHELL", lift_delay: "2.25",
  metadata: { extra: { key: 1 }, pack_shell_data: { shells: [
    { number: 1, description: "Silver tail to gold Nishiki Willow with strobes", colors: ["#fbb633"] },
    { number: 2, description: "Purple", effects: ["GHOST", "RING", "RISING_TAIL"] },
  ] } },
};
const cue = { type: shell.type, itemId: shell.id, shellNumber: 1, startTime: 4, zone: "L", target: 1 };

test("old shows inherit the browser default and both explicit choices survive a save", () => {
  assert.equal(parseShowConfig(null).simulation3d, undefined);
  assert.equal(showConfigNeedsSave({ simulation3d: "false" }), false);
  for (const simulation3d of [true, false]) {
    const cfg = parseShowConfig(JSON.stringify({ simulation3d, beatSyncFlashes: 4 }));
    assert.equal(cfg.simulation3d, simulation3d);
    assert.equal(cfg.beatSyncFlashes, 4);
    assert.ok(showConfigNeedsSave({ simulation3d }));
  }
});

test("an audience angle alone persists with the show, without the working zoom", () => {
  const angle = { yaw: 0, pitch: 0.17 };
  assert.equal(showConfigNeedsSave({ audienceAngle: angle }), true);
  const config = parseShowConfig(JSON.stringify({ audienceAngle: { ...angle, zoom: 3 }, beatSyncFlashes: 2 }));
  assert.deepEqual(config.audienceAngle, angle);
  assert.equal(config.beatSyncFlashes, 2);
  assert.equal(config.simulation3d, undefined);
  for (const audienceAngle of [null, {}, { yaw: "0", pitch: 0.2 }, { yaw: Infinity, pitch: 1 },
    { yaw: 0, pitch: NaN }, { yaw: 0, pitch: -0.3 }, { yaw: 0, pitch: 2 }]) {
    assert.equal(parseShowConfig({ audienceAngle }).audienceAngle, undefined);
    assert.equal(showConfigNeedsSave({ audienceAngle }), false);
  }
});

test("all supported break names, heights, colors, tail types and finishes are recognized", () => {
  for (const style of STYLES) assert.equal(generateEffect(shell, style).style, style);
  const mine = generateEffect(shell, "Blue mine 30m");
  assert.deepEqual([mine.style, mine.height, mine.colors[0]], ["mine", 30, "#4294ff"]);
  const comet = generateEffect(shell, "Green comet 150ft");
  assert.equal(comet.height, 45.72);
  assert.equal(comet.colors[0], "#3cffa1");
  assert.equal(generateEffect(shell, "Brocade with crackling tail").tail, "crackle");
  assert.equal(generateEffect(shell, "Red ghost ring").tail, "none");
  assert.equal(generateEffect(shell, "Blue fish with crackle").finish, "crackle");
});

test("swimming snakes resolve to fish from item names, shell tags and imported descriptions", () => {
  assert.equal(generateEffect({ ...shell, name: "Gold brocade swimming snakes" }).style, "fish");
  const tagged = generateEffect(shell, undefined, { description: "Silver", effects: ["SWIMMING_SNAKE"] });
  assert.equal(tagged.style, "fish");
  assert.equal(tagged.colors[0], "#e3eeff");
  const [{ effect }] = readEffects("Red swimming-snake with silver tail", "example.txt", shell);
  assert.equal(effect.style, "fish");
  assert.equal(effect.tail, "silver");
  assert.equal(generateEffect(shell, "Gold brocade crown").style, "brocade");
});

test("crossettes split at one continuous point into four moving lights", () => {
  for (const name of ["Red crosettes", "Green crossette comet", "Silver splitting comets"]) {
    assert.equal(generateEffect(shell, name).style, "crossette");
  }
  assert.equal(effectFor({ type: "COMET", name: "Blue crossette" }, {}).rise, 0);
  const event = { seed: 7, spread: 0.55 };
  const { stem, branches, split } = crossettePaths(event);
  assert.ok(split > 0.4 && split < 0.6);
  assert.equal(branches.length, 4);
  assert.ok(stem(0.9).y > stem(0.6).y);
  for (const path of branches) assert.deepEqual(path(0), stem(1));
  assert.equal(new Set(branches.map(fn => JSON.stringify(fn(0.6)))).size, 4);
  assert.deepEqual(crossettePaths({ ...event }).branches[1](0.9), branches[1](0.9));
});

test("horsetails sweep together and then droop, distinct from a willow", () => {
  for (const name of ["Copper horsetail", "Horse tails", "Gold horse-tail", "HORSETAIL"]) {
    assert.equal(generateEffect(shell, name).style, "horsetail");
  }
  assert.equal(generateEffect(shell, "Golden willow").style, "willow");
  assert.equal(generateEffect(shell, "Copper horse tail").tail, "none");
  const event = { seed: 10, spread: 0.2 };
  const strands = Array.from({ length: 12 }, (_, i) => horsetailPath(event, i));
  for (const path of strands) {
    const start = path(0);
    assert.equal(Math.hypot(start.x - 0.2, start.y - 1, start.z), 0);
    assert.ok(path(0.7).x > 0.2);
    assert.ok(path(0.9).y < path(0.55).y);
  }
  assert.notDeepEqual(strands[0](0.5), strands[1](0.5));
  assert.deepEqual(horsetailPath({ ...event }, 4)(0.7), strands[4](0.7));
});

test("fish stars start radially, turn independently several times and replay the same path", () => {
  const event = { seed: 1 };
  assert.deepEqual(fishOffset(event, 0, 0.1), { x: 0, y: 0, z: 0 });
  const middle = fishOffset(event, 0, 0.45);
  assert.notDeepEqual(middle, fishOffset(event, 1, 0.45));
  assert.notDeepEqual(middle, fishOffset({ seed: 2 }, 0, 0.45));
  for (let star = 0; star < 4; star++) {
    let turns = 0, previous;
    for (let k = 1; k <= 20; k++) {
      const t = k / 20;
      const a = fishOffset(event, star, t - 0.01);
      const b = fishOffset(event, star, t);
      const velocity = [b.x - a.x, b.y - a.y, b.z - a.z];
      const length = Math.hypot(...velocity);
      if (length < 1e-6) continue;
      const direction = velocity.map((v) => v / length);
      const dot = previous && direction.reduce((sum, v, i) => sum + v * previous[i], 0);
      if (previous && dot < 0.8) turns++;
      previous = direction;
    }
    assert.ok(turns >= 3);
  }
  assert.deepEqual(fishOffset({ seed: 1 }, 0, 0.45), middle);
});

test("fountain names and imports preserve type, colors, height and spark texture", () => {
  const item = { type: "CAKE_FOUNTAIN", duration: 35, name: "Red crackling fan 5m" };
  const fan = generateEffect(item);
  assert.equal(fan.style, "fountain");
  assert.equal(fan.fountainType, "fan");
  assert.equal(fan.height, 5);
  assert.equal(fan.finish, "crackle");
  assert.deepEqual(fan.colors, ["#ff354b"]);
  assert.equal(fan.shots, 1);
  for (const [name, type] of [["Volcano", "cone"], ["Silver jet", "gerb"], ["3-way", "fan"],
    ["Spinning", "spinner"], ["Pulsating", "pulsing"], ["Golden curtain", "waterfall"]]) {
    const effect = generateEffect(item, name);
    assert.equal(effect.fountainType, type, name);
    assert.deepEqual(readEffects(JSON.stringify(effect), "test.json", item)[0].effect, effect);
  }
  assert.equal(readEffects("Silver gerb", "test.vdl", shell)[0].effect.fountainType, "gerb");
  const [row] = readEffects("VDL,Height Meters\nBlue strobe waterfall fountain,7", "test.csv", item);
  assert.equal(row.effect.fountainType, "waterfall");
  assert.equal(row.effect.finish, "strobe");
  assert.equal(row.effect.height, 7);
  assert.equal(generateEffect(shell, "Silver waterfall").style, "horsetail");
  assert.throws(() => validateEffect({ ...fan, fountainType: "unknown" }));
  const legacy = validateEffect({ ...fan, fountainType: undefined, shots: 140 });
  assert.equal(legacy.fountainType, "cone");
  assert.equal(legacy.shots, 1);
});

test("fountains stay visible for the entire cue with bounded work and no repeated shots", () => {
  const fountain = { type: "CAKE_FOUNTAIN", id: 200, name: "Red spinner", duration: 75 };
  const start = { itemId: 200, type: fountain.type, startTime: 3, zone: "L" };
  const items = [start, { ...start, startTime: 30, duration: 8, segmentId: "part", color: "#adeeff" },
    ...Array.from({ length: 2000 }, (_, i) => ({ ...cue, startTime: 6 + i / 100 }))];
  const scene = buildScene({ items, inventory: [fountain, shell] });
  assert.equal(scene.events.length, items.length);
  const first = scene.events[0];
  assert.equal(first.rise, 0);
  assert.equal(first.life, 75);
  assert.equal(first.fountainType, "spinner");
  assert.equal(first.pin.id, "L");
  assert.equal(visibleEvents(scene, 2.99).length, 0);
  assert.deepEqual(visibleEvents(scene, 3), [first]);
  assert.deepEqual(visibleEvents(scene, 77.99), [first]);
  assert.deepEqual(visibleEvents(scene, 78), []);
  const mid = visibleEvents(scene, 37.8);
  assert.equal(mid.length, 2);
  assert.equal(mid.find((e) => e !== first).color, "#adeeff");
  assert.deepEqual(visibleEvents(scene, 38), [first]);
});

test("breaks keep all four colors while a colored tail is separate", () => {
  const generated = generateEffect(shell, "Red Blue Green Gold peony with purple tail");
  assert.equal(generated.tail, "color");
  assert.equal(generated.tailColor, "#b977ff");
  assert.equal(generated.colors.length, 4);
  const metadata = withEffect(shell.metadata, generated, 1);
  const { events } = buildScene({ items: [cue], inventory: [{ ...shell, metadata }] });
  assert.deepEqual(events[0].colors, generated.colors);
  assert.equal(events[0].tailColor, generated.tailColor);
  const tagged = generateEffect(shell, undefined, {
    description: "Blue peony with red tail", colors: ["#0000ff", "#ff0000"], effects: ["PEONY", "RISING_TAIL"],
  });
  assert.deepEqual(tagged.colors, ["#4294ff"]);
  assert.equal(tagged.tailColor, "#ff354b");
  const withTags = generateEffect(shell, undefined, {
    description: "Gold willow with blue comet tail", effects: ["COMET", "WILLOW", "TAIL"],
  });
  assert.equal(withTags.style, "willow");
  assert.equal(withTags.tailColor, "#4294ff");
  assert.equal(generateEffect(shell, "Green strobing mine").style, "mine");
});

test("uses the numbered pack description and tags, with real lift time before the break", () => {
  const scene = buildScene({ items: [cue, { ...cue, startTime: 9, shellNumber: 2 }], inventory: [shell] });
  const [first, second] = scene.events;
  assert.equal(first.style, "nishiki willow");
  assert.equal(first.tail, "silver");
  assert.equal(first.finish, "strobe");
  assert.equal(first.color, "#fbb633");
  assert.equal(first.rise, 2.25);
  assert.equal(first.time, 4);
  assert.equal(second.style, "ghost ring");
  assert.equal(second.tail, "gold");
  assert.deepEqual(visibleEvents(scene, 1.74), []);
  assert.deepEqual(visibleEvents(scene, 1.75), [first]);
  assert.deepEqual(visibleEvents(scene, 9), [second]);
  assert.deepEqual(visibleEvents(scene, 4.5), [first]); // backward scrub
  assert.equal(effectFor({ ...shell, lift_delay: 0 }, {}).rise, 0);
  for (const name of ["Red Mine", "Blue Comet"]) {
    assert.equal(effectFor({ ...shell, name }, {}).rise, 0);
  }
});

test("custom shell edits and reset preserve sibling descriptions, colors and other metadata", () => {
  const effect = generateEffect(shell, "Red Palm");
  const metadata = withEffect(JSON.stringify(shell.metadata), effect, 1);
  const inventory = { [shell.id]: { ...shell, metadata } };
  assert.equal(effectFor(cue, inventory).style, "palm");
  assert.equal(effectFor({ ...cue, shellNumber: 2 }, inventory).style, "ghost ring");
  assert.deepEqual(withEffect(metadata, null, 1), shell.metadata);
  assert.equal(shell.metadata.pack_shell_data.shells[0].simulation3d, undefined);
  assert.equal(savedEffect({ metadata: { simulation3d: { version: 2 } } }), null);
});

test("JSON is bounded and ignores fields outside the visual schema", () => {
  const effect = generateEffect(shell, "Gold brocade");
  const [{ effect: copy }] = readEffects(JSON.stringify({ ...effect, zone: "fake", delay: 99 }), "sample.byh.json", shell);
  assert.deepEqual(copy, effect);
  for (const invalid of [{ version: 9 }, { style: "unknown" }, { colors: ["bad"] }, { height: Infinity },
    { shots: 50000 }, { shots: 1.5 }, { tail: "unknown" }, { tailColor: "#zzzzzz" }, { finish: "unsupported" }]) {
    assert.throws(() => validateEffect({ ...effect, ...invalid }));
  }
  assert.throws(() => readEffects("{}", "x.fwe", shell));
  assert.throws(() => readEffects("{", "x.json", shell));
  assert.throws(() => readEffects("x".repeat(524289), "x.vdl", shell));
});

test("catalog imports preserve visual stages while the cue and shot profile control time", () => {
  const record = { fw_name: "Evening", type: "CAKE_200G", duration: 20 };
  const first = { ...generateEffect(record, "Red ring"), shots: 2 };
  const second = { ...generateEffect(record, "Gold swimming snakes"), at: 60, shots: 1 };
  const effect = { ...first, previewSeconds: 30, stages: [second] };
  const item = { id: 23, ...catalogRecordToInventoryPayload({ ...record, simulation3d: { ...effect, extra: true } }) };
  assert.deepEqual(item.metadata, { simulation3d: effect });
  assert.equal(item.duration, 20);
  assert.equal(catalogRecordToInventoryPayload(record).metadata, null);
  assert.equal(catalogRecordToInventoryPayload({ ...record, simulation3d: { version: 2 } }).metadata, null);
  const items = [{ itemId: 23, type: item.type, multiple: 2, startTime: 3, duration: 10 }];
  const options = { items, inventory: [{ ...item, metadata: JSON.stringify(item.metadata) }] };
  const scene = buildScene(options);
  assert.deepEqual(scene.events.map((e) => e.time), [3, 3, 6, 6, 9, 9]);
  assert.equal(scene.events[0].color, "#ff354b");
  assert.equal(scene.events.at(-1).style, "fish");
  const profiles = { 23: { shot_timestamps: [[4800, 5000], [7400, 7600, "#64ffff"]] } };
  const custom = buildScene({ ...options, profiles });
  assert.deepEqual(custom.events.map((e) => e.time), [7.8, 7.8, 10.4, 10.4]);
  assert.equal(custom.events[0].style, "ring");
  assert.equal(custom.events.at(-1).style, "fish");
  assert.equal(custom.events.at(-1).color, "#64ffff");
});

test("visual fans spread symmetrically and preserve counts and profile timestamps", () => {
  const type = "CAKE_200G";
  const effect = { ...generateEffect({ type }, "Green comet"), shots: 7, fanSize: 3 };
  const item = { type, id: 97, duration: 6, metadata: withEffect({}, effect) };
  const items = [{ type, itemId: 97, duration: 6, startTime: 0 }];
  const { events } = buildScene({ items, inventory: [item] });
  assert.deepEqual(events.map((e) => e.time), [0, 0, 0, 2, 2, 2, 4]);
  assert.deepEqual(events.map((e) => e.spread), [-0.55, 0, 0.55, -0.55, 0, 0.55, 0]);
  const profiles = { 97: { shot_timestamps: [[1000], [1200], [1300]] } };
  const timed = buildScene({ items, inventory: [item], profiles });
  assert.deepEqual(timed.events.map((e) => e.time), [1, 1.2, 1.3]);
  for (const fanSize of [0, 2.5, 13]) assert.throws(() => validateEffect({ ...effect, fanSize }));
});

test("visual stage files reject invalid positions, durations and nested sequences", () => {
  const first = generateEffect(shell, "Red fish");
  const stage = { ...first, at: 50 };
  for (const stages of [[stage, stage], [{ ...stage, at: 0 }], [{ ...stage, at: 100 }],
    [{ ...stage, stages: [stage] }], [stage, { ...stage, at: 25 }],
    Array.from({ length: MAX_STAGES }, (_, i) => ({ ...stage, at: i + 1 }))]) {
    assert.throws(() => validateEffect({ ...first, stages }));
  }
  for (const previewSeconds of [-1, 0, Infinity, 601]) {
    assert.throws(() => validateEffect({ ...first, previewSeconds }));
  }
});

test("Finale-style VDL and quoted effect lists support row selection, not show scripts", () => {
  const list = readEffects('\uFEFFPart Number,VDL,Height Meters\r\nA,"Red, Blue Ring",70\r\nB,Gold Willow,83', "effects.csv", shell);
  assert.equal(list.length, 2);
  assert.equal(list[0].effect.height, 70);
  assert.equal(list[0].effect.colors.length, 2);
  assert.equal(list[1].effect.style, "willow");
  assert.equal(readEffects("partNumber\tvdl\theight\nA\tGreen peony\t23", "test.tsv", shell)[0].effect.height, 23);
  assert.equal(readEffects("Purple fish", "test.vdl", shell)[0].effect.style, "fish");
  assert.throws(() => readEffects("Cue,Event Time\n1,0", "show.csv", shell));
});

test("map pins use east and north offsets, ignore view metadata and flag unplaced receivers", () => {
  const receivers = buildShowReceiverCueMap({}, [{ id: "L", cues: 8 }, { id: "2", kind: "bilusocn" }]);
  const locations = { L: { lat: 60, lng: 1 }, 2: { lat: 60.001, lng: 1.001 }, _meta: { lat: 0, lng: 0 }, unused: { lat: 12, lng: 80 } };
  const other = { zone: "2", target: 7 };
  const layout = layoutOrigins([cue, other, { zone: "missing" }], receivers, locations);
  assert.equal(layout.missing, 1);
  assert.equal(layout.pins.length, 3);
  assert.ok(Math.abs(layout.originOf(other).x - layout.originOf(cue).x - 55.6) < 0.01);
  assert.ok(Math.abs(layout.originOf(other).z - layout.originOf(cue).z + 111.2) < 0.01);
  const legacy = layoutOrigins([cue], { RX: { cues: { L: [1] } } }, { RX: locations.L });
  assert.equal(legacy.originOf(cue).id, "RX");
  assert.equal(legacy.missing, 0);
});

test("fit centers the projected receiver bounds with 15% margins, including after resize", () => {
  const scene = { height: 140, pins: [
    { x: -26, z: 4 }, { x: 26, z: -4 }, { x: 1, z: 12, mapped: false },
  ] };
  const view = { yaw: 0.37, pitch: 0.18, zoom: 1, fit: true };
  for (const [w, h] of [[1220, 246], [1510, 907], [360, 320]]) {
    const project = cameraFor(scene, w, h, view);
    const points = scene.pins.map(({ x, z }) => project(x, 0, z));
    assert.ok(Math.abs(Math.min(...points.map(p => p.x)) - w * 0.15) < 1e-6);
    assert.ok(Math.abs(Math.max(...points.map(p => p.x)) - w * 0.85) < 1e-6);
    assert.ok(points.every(p => p.y > 0 && p.y + 18 < h));
  }
});

test("fit handles deep, empty, single and coincident layouts without cropping pins", () => {
  const view = { yaw: Math.PI / 2, pitch: 0.7, zoom: 1, fit: true };
  const left = { x: -90, z: 0 }, right = { x: 90, z: 0 };
  for (const pins of [[], [left], [left, left], [left, right]]) {
    const scene = { pins, height: 85 };
    const project = cameraFor(scene, 1200, 220, view);
    assert.ok(Number.isFinite(project(0, 0, 0).scale));
    for (const { x, z } of pins) {
      const p = project(x, 0, z);
      assert.ok(Math.abs(p.x - 600) < 1e-6);
      assert.ok(p.y > 35 && p.y + 18 < 220);
      if (!pins.includes(right)) {
        assert.equal(p.scale, cameraFor(scene, 1200, 220, { ...view, fit: false })(x, 0, z).scale);
      }
    }
  }
});

test("profile times and colors win, sections use their own timing, composites resolve pack shells", () => {
  const item = { id: 5, type: "CAKE_200G", name: "2 shot peony", duration: 2 };
  const cake = { ...item, itemId: 5, startTime: 1 };
  const profiles = { 5: { shot_timestamps: [[300, 600, "#3399ff"], [700, 900]] } };
  const scene = buildScene({ items: [
    cake, { ...cake, startTime: 4, segmentId: "part", color: "#aaff22" },
    { type: "FUSED_LINE", startTime: 10, steps: [cake, { ...cue, fuseDelay: 0.5 }] },
    { type: "RACK_SHELLS", startTime: 17, fireableItem: { type: "single", cellData: [{ shellId: shell.id, shellNumber: 2 }] } },
  ], inventory: [item, shell], profiles });
  assert.deepEqual(scene.events.map((e) => e.time), [1.3, 1.7, 4, 5, 10.3, 10.7, 12.5, 17]);
  assert.equal(scene.events[0].color, "#3399ff");
  assert.equal(scene.events[2].color, "#aaff22");
  assert.equal(scene.events.at(-2).style, "nishiki willow");
  assert.equal(scene.events.at(-1).style, "ghost ring");
});

const split = {
  id: 34, name: "40 shot gold willow", type: "CAKE_500G", duration: 40,
  metadata: {
    extra: { keep: true },
    simulation3d: generateEffect({ type: "CAKE_500G", name: "40 shot gold willow" }),
    segments: [
      { id: "a", name: "Blue mine", duration: 2, color: "#5090ff", extra: true },
      { id: "b", name: "Blue mine", duration: 5, color: "#abcdef" },
    ],
  },
};
const sweeping = { ...generateEffect(split, "Red crossette"), shots: 5, fanSize: 5,
  colors: ["#ff4455", "#ffffff"], fanSweep: 0.2, fanDirection: "rtl", previewSeconds: 22,
  stages: [{ ...generateEffect(split, "Green palm"), at: 80, shots: 1 }] };

test("custom sections are independent of the parent and siblings, including after reordering", () => {
  const [a, b] = split.metadata.segments;
  const saved = withSectionEffect(JSON.stringify(split.metadata), b.id, sweeping);
  assert.deepEqual(saved.segments[0], a);
  assert.deepEqual(withSectionEffect(saved, b.id, null), split.metadata);
  assert.deepEqual(saved.simulation3d, split.metadata.simulation3d);
  assert.throws(() => withSectionEffect(saved, "deleted", sweeping));
  const item = { ...split, metadata: { ...saved, segments: saved.segments.toReversed() } };
  const base = { type: item.type, itemId: item.id, duration: 40, startTime: 3 };
  assert.equal(effectFor(base, { 34: item }).shots, 40);
  const automatic = effectFor({ ...base, segmentId: a.id }, { 34: item });
  assert.equal(automatic.style, "mine");
  assert.equal(automatic.shots, 3);
  assert.deepEqual(automatic.colors, [a.color]);
  assert.equal(generateSectionEffect(split, { duration: 1 }).shots, 2);
  const cue = { ...base, segmentId: b.id, color: "#000000" };
  const profiles = { 34: { shot_timestamps: [[100, 200, "#000000"]] } };
  const scene = buildScene({ items: [cue], inventory: [item], profiles });
  assert.deepEqual(scene.events.map(e => e.time), [3, 3.05, 3.1, 3.15, 3.2, 7]);
  assert.deepEqual(scene.events[0].colors, sweeping.colors);
  assert.deepEqual(scene.events.at(-1).colors, sweeping.stages[0].colors);
  assert.equal(scene.events[0].spread, 0.55);
  assert.equal(scene.events[4].spread, -0.55);
  const splits = scene.events.slice(0, 5).map(e => e.time + e.life * crossettePaths(e).split);
  assert.ok(splits.every((t, i) => i === 0 || t > splits[i - 1]));
  const preview = buildScene({ items: [{ ...item, ...cue }] });
  assert.deepEqual(preview.events, scene.events);
  assert.equal(cue.duration, 40);
  assert.equal(b.simulation3d, undefined);
});

test("section sets round-trip by id, keep live durations and reject partial or foreign data atomically", () => {
  const metadata = withSectionEffect(split.metadata, "b", sweeping);
  const file = sectionSetFor({ ...split, metadata });
  assert.equal(file.sections[1].effect.previewSeconds, 5);
  assert.equal(metadata.segments[1].simulation3d.previewSeconds, 22);
  file.sections.reverse();
  file.sections[0].duration = 999;
  file.sections[1].effect.extra = "ignored";
  const result = readSectionSet("\uFEFF" + JSON.stringify(file), { ...split, metadata: JSON.stringify(split.metadata) });
  assert.deepEqual(result.extra, split.metadata.extra);
  assert.equal(result.segments[0].extra, true);
  assert.equal(result.segments[0].simulation3d.extra, undefined);
  assert.equal(result.segments[1].duration, 5);
  assert.deepEqual(result.segments[1].simulation3d, file.sections[0].effect);
  assert.deepEqual(result.simulation3d, split.metadata.simulation3d);
  const [b, a] = file.sections;
  for (const sections of [[a], [b,b], [a,b,b], [a, { ...b, id: "unknown" }], [a, null],
    [a, { ...b, effect: { ...sweeping, fanSweep: -1 } }]]) {
    assert.throws(() => readSectionSet(JSON.stringify({ version: 1, sections }), split));
  }
  assert.throws(() => readSectionSet("{", split));
  assert.throws(() => readSectionSet(" ".repeat(MAX_FILE_SIZE + 1), split));
  assert.throws(() => readSectionSet(JSON.stringify(file), { ...split, type: "GENERIC" }));
  assert.deepEqual(split.metadata.segments.map(s => s.simulation3d), [undefined, undefined]);
});

test("section fountains use the live section span once and preserve relative stage lengths", () => {
  const first = generateEffect({ type: "CAKE_FOUNTAIN", name: "Golden fan" });
  const effect = { ...first, stages: [{ ...first, at: 25, colors: ["#abcdef"] }] };
  const item = { ...split, type: "CAKE_FOUNTAIN", metadata: withSectionEffect(split.metadata, "a", effect) };
  const scene = buildScene({ items: [{ ...item, segmentId: "a" }] });
  assert.deepEqual(scene.events.map(e => [e.time, e.life]), [[0, 0.5], [0.5, 1.5]]);
  assert.equal(scene.duration, 2);
});

test("sweeps can reverse, alternate or mirror without changing profiles or spilling into the next group", () => {
  const type = split.type;
  const get = (patch, profiles) => buildScene({
    items: [{ type, itemId: 9, duration: 4 }],
    inventory: [{ id: 9, type, metadata: withEffect({}, {
      ...sweeping, shots: 9, fanSize: 3, stages: undefined, fanSweep: 0.6, ...patch,
    }) }], profiles,
  }).events;
  const alt = get({ fanDirection: "alternate-ltr" });
  assert.deepEqual(alt.map(e => Math.sign(e.spread)), [-1,0,1,1,0,-1,-1,0,1]);
  assert.equal(alt[2].time, 0.6);
  assert.deepEqual(get({ fanDirection: "alternate-rtl", shots: 5 }).map(e => Math.sign(e.spread)), [1,0,-1,-1,1]);
  assert.deepEqual(get({ fanDirection: "ltr", fanSweep: 0 }).slice(0,3).map(e => e.time), [0,0,0]);
  const compressed = get({ fanSweep: 30 });
  assert.ok(compressed.at(-1).time < 4 && compressed[2].time < compressed[3].time);
  const profile = { 9: { shot_timestamps: [[130], [280], [900]] } };
  assert.deepEqual(get({}, profile).map(e => e.time), [0.13, 0.28, 0.9]);
  const inward = get({ fanDirection: "inward", shots: 5, fanSize: 5 });
  assert.deepEqual(inward.map(e => e.time), [0,0,0.3,0.3,0.6]);
  assert.equal(inward.at(-1).spread, 0);
  const outward = get({ fanDirection: "outward", shots: 6, fanSize: 6 });
  assert.deepEqual(outward.map(e => e.time), [0,0,0.3,0.3,0.6,0.6]);
  assert.equal(outward.at(-1).spread, 0.55);
  for (const fanSweep of [-0.1, 31, Infinity, NaN, "1"]) assert.throws(() => validateEffect({ ...sweeping, fanSweep }));
  for (const fanDirection of ["unknown", "constructor", ["rtl"]]) assert.throws(() => validateEffect({ ...sweeping, fanDirection }));
  assert.equal(validateEffect({ ...sweeping, fanSize: 1 }).fanSweep, undefined);
});

test("a dense show has bounded frame work and deterministic seeking", () => {
  const items = Array.from({ length: 5000 }, (_, i) => ({ ...cue, startTime: i / 40 }));
  const scene = buildScene({ items, inventory: [shell] });
  const frame = visibleEvents(scene, 94);
  assert.ok(frame.length > 0 && frame.length <= 60);
  assert.deepEqual(frame, visibleEvents(scene, 94));
  assert.equal(visibleEvents(scene, scene.duration).length, 0);
});

const burst = { style: "peony", at: 2, colors: ["#1599fe"] };
const fountain = { at: 0, style: "fountain", height: 10, duration: 4.5, colors: ["#ffaa00", "#42ffff"], finish: "fish" };
const comet = { at: 5, style: "comet", height: 48, colors: ["#55dd77"], tailEffect: "glitter" };
const fan = {
  ...burst, diameter: 2, elevation: 6, tail: "color", tailColor: "#abcdef", tailEffect: "crackle",
  liftMine: { height: 24, colors: ["#ff0000"], finish: "strobe" },
  multiFire: { count: 5, startAngle: 120, endAngle: 60, firePeriod: 2 },
};
const timeline = (...entries) => ({ version: 2, timeline: entries });

test("cue placement shifts every inventory angle and lift mine once, leaving inventory and timings intact", () => {
  const item = { ...split, metadata: withEffect({}, timeline(fan, fountain)) };
  const original = structuredClone(item);
  const bare = { itemId: item.id, type: item.type, startTime: 3 };
  const aim = { launchAngle: 75, launchElevationFt: 10 };
  const simulate = cue => buildScene({ items: [cue], inventory: [item] }).events;
  const events = simulate({ ...bare, ...aim });
  const control = simulate(bare);
  assert.deepEqual(simulate({ ...bare, launchAngle: 90, launchElevationFt: 0 }), control);
  assert.deepEqual(events.map(e => e.time), control.map(e => e.time));
  for (const style of ["mine", "peony"]) {
    const shots = events.filter(e => e.style === style);
    assert.deepEqual(shots.map(e => e.angle), [105, 90, 75, 60, 45]);
    assert.ok(shots.every(e => e.elevation === 6 + 3.048));
  }
  assert.equal(events[0].style, "fountain");
  assert.equal(events[0].angle, 75);
  assert.equal(events[0].elevation, 3.048);
  assert.deepEqual(item, original);
});

test("generated stages, repeated cues and fused steps inherit a single launch reference", () => {
  const item = { ...split, metadata: withEffect({}, sweeping) };
  const step = { itemId: item.id, type: item.type, duration: 5 };
  const line = { type: "FUSED_LINE", steps: [step, { ...step, fuseDelay: 1 }], startTime: 2,
    launchAngle: 70, launchElevationFt: 20 };
  const scene = buildScene({ items: [line], inventory: [item] });
  assert.equal(scene.events.length, 12);
  assert.ok(scene.events.every(e => e.elevation === 6.096));
  for (const i of [0, 6]) {
    const group = scene.events.slice(i, i + 5);
    assert.equal(group[2].angle, 70);
    assert.equal(group[0].angle + group[4].angle, 140);
    assert.equal(scene.events[i + 5].angle, 70);
  }
  assert.equal(scene.events[6].time - scene.events[0].time, 6);
  const edge = buildScene({ items: [{ ...cue, launchAngle: 0, launchElevationFt: -10 }], inventory: [shell] });
  assert.equal(edge.events[0].spread, 1.56);
  assert.ok(edge.floor <= -3.048);
});

test("rack sweep endpoints follow the full axis, including even, empty and singleton grids", () => {
  const angles = (n, sweep) => Array.from({ length: n }, (_, i) => axisAngle(i, n, sweep));
  assert.deepEqual(angles(3, 30), [105, 90, 75]);
  assert.deepEqual(angles(4, 30), [105, 95, 85, 75]);
  assert.deepEqual(angles(5, 25), [102.5, 96.25, 90, 83.75, 77.5]);
  assert.deepEqual(angles(1, 180), [90]);
  assert.deepEqual(angles(2, 0), [90, 90]);
  const row = { name: "Empty", x_rows: 2, y_rows: 4, x_spacing: 3, y_spacing: 3, cells: "{}", fuses: "{}" };
  assert.deepEqual(readRack(row).sweep, { x: 0, y: 0 });
  const sweep = { x: 22.5, y: 30 };
  const empty = readRack(rackFields({ ...row, sweep }));
  assert.deepEqual(empty.cells, {});
  assert.deepEqual(empty.sweep, sweep);
  const loaded = { ...empty, cells: { "0_1": { shellId: "abc", fuseId: "A" } }, fuses: { A: { cells: ["0_1"] } } };
  assert.deepEqual(readRack(rackFields(loaded)), loaded);
  assert.deepEqual(JSON.parse(rackFields({ ...loaded, sweep: { x: 0, y: 0 } }).cells), loaded.cells);
  for (const x of [-1, 181, NaN, "30"]) assert.throws(() => rackFields({ ...row, sweep: { x } }), RangeError);
});

test("rack geometry follows the current layout and cell keys, independent of fuse order or single-cell storage", () => {
  const rack = { id: 3, x_rows: 3, y_rows: 3, sweep: { x: 40, y: 30 } };
  const cell = { shellId: shell.id, shellNumber: 1 };
  const base = { type: "RACK_SHELLS", rackId: "3", startTime: 5, rackSpacing: { x: 3, y: 6 } };
  const inventory = [shell, { id: 7, type: "FUSE", burn_rate: 2 }];
  const fused = { ...base, fireableItem: { type: "fused", fuse: { type: "7" },
    cells: ["2_2", "2_1", "1_1", "1_0"], cellData: [cell, cell, cell, cell] } };
  const preview = (cue, layout = rack) => buildScene({ items: [cue], inventory, racks: [layout] }).events;
  const events = preview(fused);
  assert.deepEqual(events.map(e => [e.time, e.angle, e.depthAngle]),
    [[5, 70, 75], [6, 70, 90], [6.5, 90, 90], [7.5, 90, 105]]);
  assert.ok(events[0].depthSpread > 0 && events[3].depthSpread < 0);
  assert.equal(events[2].depthSpread, 0);
  assert.equal(events[2].spread, 0);
  assert.ok(preview(fused, { ...rack, sweep: { x: 0, y: 0 } }).every(e => e.vertical === 1));
  for (const cellData of [cell, [cell]]) {
    const single = { ...base, rackCells: ["0_2"], fireableItem: { type: "single", cellData } };
    const [shot] = preview(single);
    assert.deepEqual([shot.angle, shot.depthAngle, shot.time], [110, 75, 5]);
    assert.equal(preview(single, { ...rack, y_rows: 5 })[0].depthAngle, 90);
    assert.equal(preview(single, { ...rack, id: 4 })[0].angle, 90);
  }
});

test("shot profiles follow launch times even when the bursts appear out of order", () => {
  const spider = { style: "spider", at: 0, liftDelay: 1.21, colors: ["#00ff00"] };
  const later = { ...spider, at: 1.66, colors: ["#ff0000"] };
  const profile = (...entries) => renderShotProfile({
    type: "CAKE_200G", metadata: withEffect({}, timeline(...entries)),
  });
  assert.deepEqual(profile(spider, { ...spider, at: 0.5, liftDelay: 0.1, colors: ["#ffffff"] }, later), [
    [0, 2710, "#00ff00"],
    [500, 2100, "#ffffff"],
    [1660, 4370, "#ff0000"],
  ]);
  assert.deepEqual(profile(later), [[1660, 4370, "#ff0000"]]);
});

test("shot profiles capture the whole render including concurrent colors, delays and exact durations", () => {
  const effect = timeline(
    { ...fountain, duration: 8.125 },
    { ...fan, colors: ["#0099ff", "#ffffff"], multiFire: { count: 2, firePeriod: 0.375 } },
    { ...comet, at: 2, style: "crossette", liftDelay: 2.25 },
    { ...burst, style: "salute", at: 6, liftDelay: 0, multiFire: { count: 2 } },
  );
  const metadata = withEffect({ ...split.metadata, simulationVideo: { offset: 123 } }, effect);
  const item = { ...split, metadata: JSON.stringify(metadata), youtube_link_start_sec: 10 };
  const shots = renderShotProfile(item);
  assert.deepEqual(shots, [
    [0, 8125, "#ffaa00"],
    [2000, 3650, "#ff0000"],
    [2000, 6050, "#55dd77"],
    [2000, 5700, "#0099ff"],
    [2375, 4025, "#ff0000"],
    [2375, 6075, "#ffffff"],
    [6000, 6320, "#1599fe"],
    [6000, 6320, "#1599fe"],
  ]);
  const profiles = { [item.id]: { shot_timestamps: shots } };
  const cue = { type: item.type, itemId: item.id, startTime: 0 };
  assert.deepEqual(computeShots(cue, profiles, [item]).shots, shots);
  const section = { ...cue, segmentId: "a" };
  assert.deepEqual(computeShots(section, profiles, [item]).shots, []);
  assert.deepEqual(computeShots({ type: "FUSED_LINE", steps: [{ ...section, duration: 2 }] }, profiles, [item]).shots,
    [[0, 2000]]);
  const scene = buildScene({ items: [cue], inventory: [item], profiles });
  assert.deepEqual(scene.events.map(e => e.time), itemScene(item).events.map(e => e.time));
  assert.equal(item.duration, 40);
});

test("profiles require a saved multishot render and handle older effects, fountains and generic items", () => {
  assert.equal(renderShotProfile({ type: "CAKE_200G", name: "10 shot" }), null);
  assert.equal(renderShotProfile({ ...split, metadata: { simulation3d: timeline() } }), null);
  assert.equal(renderShotProfile({ ...split, type: "AERIAL_SHELL" }), null);
  const legacyShots = renderShotProfile(split);
  assert.equal(legacyShots.length, 40);
  assert.equal(legacyShots[0][0], 0);
  for (const type of ["CAKE_FOUNTAIN", "GENERIC"]) {
    const item = { type, metadata: { simulation3d: timeline(fountain, comet) } };
    const shots = renderShotProfile(item);
    assert.deepEqual(shots, [[0, 4500, "#ffaa00"], [5000, 6900, "#55dd77"]]);
    assert.deepEqual(computeShots({ type, itemId: 1 }, { 1: { shot_timestamps: shots } }, []).shots, shots);
  }
});

test("timeline import keeps only visual fields, applies defaults, scales diameter and validates every block", () => {
  const raw = timeline({ ...burst, target: 12, height: 499 },
    { ...fountain, multiFire: fan.multiFire, elevation: 3 },
    { ...fan, liftMine: { ...fan.liftMine, zone: 9 } });
  const [file] = readEffects(JSON.stringify(raw), "test.byh.json", split);
  const [ground, first, second] = file.effect.timeline;
  assert.deepEqual(ground, { ...fountain, fountainType: "cone" });
  assert.deepEqual(first, { ...burst, diameter: 1.75, decay: 1, angle: 90, elevation: 0,
    liftDelay: 1.4, height: 54, tail: "none", tailEffect: "none", finish: "none" });
  assert.deepEqual(second.liftMine, fan.liftMine);
  assert.deepEqual(BREAK_DIAMETERS, [0.5, 1, 1.25, 1.75, 2, 3]);
  assert.deepEqual(BREAK_DIAMETERS.map(diameter => validateEntry({ ...burst, diameter }).height), [15, 30, 39, 54, 66, 90]);
  assert.deepEqual(validateEffect(file.effect), file.effect);
  for (const patch of [
    { at: -1 }, { liftDelay: Infinity }, { angle: 181 }, { elevation: -1 }, { diameter: 4 },
    { multiFire: { count: 2.5 } }, { multiFire: { count: 0 } }, { multiFire: { count: 2, startAngle: NaN } },
    { multiFire: { count: 2, firePeriod: -1 } }, { multiFire: { count: 2, direction: "invalid" } }, { tailEffect: "invalid" },
    { liftMine: { ...fan.liftMine, colors: [] } }, { liftMine: { ...fan.liftMine, finish: "fish" } },
    { ...fountain, duration: 0 }, { ...comet, height: -1 }, { colors: ["red"] },
  ]) assert.throws(() => validateEffect(timeline(fountain, { ...burst, ...patch })));
  assert.throws(() => validateEffect(timeline()));
  assert.throws(() => validateEffect(timeline(...Array(5).fill({ ...burst, multiFire: { count: 500 } }))));
  assert.throws(() => validateEffect(timeline({ ...burst, id: "a" }, { ...comet, id: "a" })));
});

test("independent fades survive section copy, inventory save, JSON import and conversion", () => {
  const block = { ...fan, fadeTo: "#123abc", tailFadeTo: "#fedcba", liftMine: { ...fan.liftMine, fadeTo: "#ffffff" } };
  const meta = withSectionCut(split, [fountain, block], "b", 1);
  const entries = meta.simulation3d.timeline;
  const copy = sectionTimeline(entries, sectionChunks(entries, meta.segments)[1]);
  const saved = savedEffect({ ...split, metadata: JSON.stringify(withEffect(meta, pasteTimeline(entries, copy, 10))) });
  const [file] = readEffects(JSON.stringify(saved), "fade.byh.json", split);
  const [plain, original, pasted] = file.effect.timeline;
  assert.ok(!("fadeTo" in plain));
  for (const effect of [original, pasted]) {
    assert.equal(effect.fadeTo, block.fadeTo);
    assert.equal(effect.tailFadeTo, block.tailFadeTo);
    assert.equal(effect.liftMine.fadeTo, block.liftMine.fadeTo);
  }
  const legacy = { ...generateEffect(shell, "Blue peony"), fadeTo: "#FFFFFF" };
  assert.equal(timelineEntries(shell, legacy, false)[0].fadeTo, legacy.fadeTo);
  for (const fadeTo of ["red", "#fff", "#12345678", 123, ["#123abc"]]) {
    assert.throws(() => validateEntry({ ...burst, fadeTo }), /fade color/);
    assert.throws(() => validateEntry({ ...fan, tailFadeTo: fadeTo }), /fade color/);
    assert.throws(() => validateEntry({ ...fan, liftMine: { ...fan.liftMine, fadeTo } }), /fade color/);
  }
});

const scrambler = {
  ...comet, scrambler: true, liftDuration: 2.25, angle: 67, elevation: 9,
  endBreak: { style: "ring", diameter: 1.25, decay: 1, colors: ["#dd3344"], fadeTo: "#ffc454", finish: "strobe" },
};

test("break decay survives saving and conversion, and scales only the burst after each lift", () => {
  const block = { ...fan, decay: 0.5 };
  const end = { ...scrambler, endBreak: { ...scrambler.endBreak, decay: 2 } };
  const item = { type: "CAKE_200G", metadata: JSON.stringify(withEffect({}, timeline(block, end))) };
  const [file] = readEffects(JSON.stringify(savedEffect(item)), "decay.byh.json", item);
  const [slow, fast] = file.effect.timeline;
  assert.equal(slow.decay, 0.5);
  assert.equal(fast.endBreak.decay, 2);
  const scene = itemScene(item);
  const shells = scene.events.filter(e => e.style === "peony");
  assert.deepEqual(shells.map(e => e.time), [3.4, 3.9, 4.4, 4.9, 5.4]);
  assert.ok(shells.every(e => e.life === 4.6 && e.rise === 1.4));
  assert.ok(scene.events.filter(e => e.style === "mine").every(e => e.life === 1.65));
  const flight = scene.events.find(e => e.style === "comet");
  assert.equal(flight.endBreak.time, 7.25);
  assert.equal(flight.endBreak.life, 1.15);
  assert.equal(flight.cometLife, 2.75);
  assert.equal(previewOffset(flight), previewOffset(fast));
  assert.equal(previewOffset(shells[0]), previewOffset(slow));
  assert.equal(scene.duration, 10);
  assert.deepEqual(visibleEvents(scene, 9.9), [shells.at(-1)]);
  assert.deepEqual(visibleEvents(scene, 10), []);
  assert.ok(renderShotProfile(item).some(([start, end]) => start === 5000 && end === 8400));
  const legacy = { ...generateEffect(shell, "Silver willow"), decay: 0.25 };
  const [converted] = timelineEntries(shell, legacy, false);
  assert.equal(converted.decay, 0.25);
  assert.equal(itemScene({ metadata: withEffect({}, legacy) }).events[0].life, 14.4);
});

test("only breaks accept decay and invalid rates cannot enter the timeline", () => {
  assert.equal(validateEntry({ ...comet, endBreak: burst }).endBreak.decay, 1);
  for (const entry of [comet, fountain, { ...comet, style: "mine" }]) {
    assert.ok(!("decay" in validateEntry({ ...entry, decay: 2 })));
  }
  for (const decay of [0, -1, NaN, Infinity, "0.5", ""]) {
    assert.throws(() => validateEntry({ ...burst, decay }), /Decay/);
    assert.throws(() => validateEntry({ ...comet, endBreak: { ...burst, decay } }), /Decay/);
  }
});

test("a comet keeps its lift, scrambler and independent end break through save, import and paste", () => {
  const plain = validateEntry(comet);
  assert.equal(plain.liftDuration, 1.4);
  assert.ok(!plain.scrambler && !plain.endBreak);
  const raw = { ...scrambler, endBreak: { ...scrambler.endBreak, at: 99, height: 300, liftDelay: 21, multiFire: fan.multiFire } };
  const [file] = readEffects(JSON.stringify(timeline(raw)), "scrambler.byh.json", split);
  const copy = pasteTimeline(file.effect.timeline, sectionTimeline(file.effect.timeline, { start: 0, end: 0 }), 12);
  const { timeline: [original, pasted] } = savedEffect({ metadata: JSON.stringify(withEffect({}, copy)) });
  assert.deepEqual(original, scrambler);
  assert.deepEqual(pasted, { ...scrambler, at: 12, id: pasted.id });
  assert.notEqual(original.endBreak.colors, pasted.endBreak.colors);
  const cross = validateEntry({ ...scrambler, style: "crossette" });
  assert.ok(!cross.scrambler && !cross.endBreak && !cross.liftDuration);
  for (const liftDuration of [0, -1, 61, Infinity, "2"]) assert.throws(() => validateEntry({ ...comet, liftDuration }));
  assert.throws(() => validateEntry({ ...comet, scrambler: "yes" }));
  for (const patch of [{ style: "comet" }, { style: "unknown" }, { diameter: "original" }, { diameter: 7 },
    { finish: "fish" }, { colors: [] }, { fadeTo: "red" }]) {
    assert.throws(() => validateEntry({ ...comet, endBreak: { ...scrambler.endBreak, ...patch } }));
  }
});

test("each fan launch includes its own end break in the same profile entry and section", () => {
  const block = { ...scrambler, multiFire: { ...fan.multiFire, count: 3 } };
  const item = { ...split, metadata: withSectionCut(split, [fountain, block], "b", 1) };
  const [a, b] = item.metadata.segments;
  const scene = itemScene(item, null, b);
  assert.deepEqual(itemScene(item, null, a).events.map(e => e.style), ["fountain"]);
  const paths = events => events.map(event => scramblerPath(event)(0.54));
  assert.deepEqual(paths(scene.events), paths(itemScene(item).events.slice(1)));
  assert.deepEqual(scene.events.map(e => [e.angle, e.time, e.endBreak.time]),
    [[120, 0, 2.25], [90, 1, 3.25], [60, 2, 4.25]]);
  assert.deepEqual(renderShotProfile(item).slice(1), [
    [5000, 9550, "#55dd77"], [6000, 10550, "#55dd77"], [7000, 11550, "#55dd77"],
  ]);
  const [first] = scene.events;
  assert.equal(previewOffset(first), previewOffset(block));
  assert.ok(previewOffset(first) > first.endBreak.time && previewOffset(first) < first.life);
  assert.deepEqual(visibleEvents(scene, 6.5), [scene.events[2]]);
  assert.deepEqual(visibleEvents(scene, 6.6), []);
});

test("a timeline crossette reopens with its tail and angle and previews after the four-way split", () => {
  const raw = { ...comet, style: "crosette", angle: 105, elevation: 4 };
  const item = { metadata: JSON.stringify(withEffect({}, timeline(raw))) };
  const [block] = savedEffect(item).timeline;
  assert.deepEqual(block, { ...raw, style: "crossette", liftDelay: 1.4 });
  assert.equal(validateEffect({ ...generateEffect(shell), style: "crosette" }).style, "crossette");
  const [event] = buildScene({ items: [item] }).events;
  assert.equal(event.time, raw.at);
  assert.equal(event.tailEffect, raw.tailEffect);
  const { branches, split } = crossettePaths(event);
  assert.equal(branches.length, 4);
  assert.equal(event.life * split, block.liftDelay);
  assert.ok(previewOffset(block) > split * event.life && previewOffset(block) < event.life);
  assert.equal(previewOffset(block), previewOffset(event));
});

test("the 3D tag requires a saved, valid visual on the item, a section or a single pack shell", () => {
  const meta = withEffect(split.metadata, null);
  assert.equal(hasSavedRender({ ...split, metadata: meta }), false);
  assert.equal(hasSavedRender({ metadata: "{bad" }), false);
  assert.equal(hasSavedRender({ metadata: { simulation3d: timeline() } }), false);
  assert.equal(hasSavedRender(split), true);
  const linked = withSectionEffect(meta, "a", timeline(fountain));
  assert.equal(hasSavedRender({ ...split, metadata: JSON.stringify(linked) }), true);
  assert.equal(hasSavedRender({ ...split, metadata: withSectionEffect(linked, "a", null) }), false);
  const pack = { ...shell, metadata: withEffect(shell.metadata, timeline(burst), 1) };
  assert.equal(hasSavedRender(shell), false);
  assert.equal(hasSavedRender(pack), true);
  const rack = { type: "RACK_SHELLS", startTime: 1,
    fireableItem: { type: "single", cellData: [{ shellId: shell.id, shellNumber: 1 }] } };
  const scene = buildScene({ items: [rack, cue], inventory: [pack] });
  assert.deepEqual(scene.events.map(e => e.time), [4.4, 7.4]);
  assert.equal(scene.events[1].rise, 1.4);
});

test("each break follows its own lift, with one matching mine and an evenly spaced fan across the fire period", () => {
  const item = { ...split, metadata: withEffect({}, timeline(fan, fountain)) };
  const launch = { type: item.type, itemId: item.id, startTime: 3, duration: 2 };
  const scene = buildScene({ items: [launch], inventory: [item],
    profiles: { [item.id]: { shot_timestamps: [[10], [20]] } } });
  const mines = scene.events.filter(e => e.style === "mine");
  const shells = scene.events.filter(e => e.style === "peony");
  assert.equal(scene.events.length, 11);
  assert.deepEqual(mines.map(e => e.time), [5, 5.5, 6, 6.5, 7]);
  assert.deepEqual(shells.map(e => e.time), [6.4, 6.9, 7.4, 7.9, 8.4]);
  for (const group of [mines, shells]) {
    assert.deepEqual(group.map(e => e.angle), [120, 105, 90, 75, 60]);
    assert.deepEqual(group.map(e => Math.sign(e.spread)), [-1, -1, 0, 1, 1]);
    assert.ok(group.every(e => e.elevation === 6));
  }
  assert.ok(mines.every(e => e.finish === "strobe" && e.height === 24 && e.color === "#ff0000"));
  assert.ok(shells.every(e => e.tailColor === "#abcdef" && e.tailEffect === "crackle"));
  assert.equal(scene.duration, shells.at(-1).time + shells.at(-1).life);
  assert.equal(visibleEvents(scene, 4.99).length, 1);
  assert.equal(visibleEvents(scene, 5).length, 3);
  assert.equal(visibleEvents(scene, 7.5).some(e => e.style === "fountain"), false);
  assert.equal(launch.duration, 2);
});

test("fan direction follows the audience regardless of angle input order, without changing launch times", () => {
  for (const [startAngle, endAngle] of [[60, 120], [120, 60]]) {
    const range = { ...fan.multiFire, startAngle, endAngle };
    const legacy = validateEntry({ ...fan, multiFire: range });
    assert.equal(legacy.multiFire.direction, startAngle < endAngle ? "rtl" : "ltr");
    for (const direction of ["ltr", "rtl"]) {
      const block = { ...fan, multiFire: { ...range, direction } };
      const item = { metadata: JSON.stringify(withEffect({}, timeline(block))) };
      const restored = savedEffect(item).timeline;
      assert.deepEqual(restored[0].multiFire, block.multiFire);
      const copy = pasteTimeline([], sectionTimeline(restored, { start: 0, end: 0 }), 5);
      assert.equal(copy.timeline[0].multiFire.direction, direction);
      const events = buildScene({ items: [{ metadata: withEffect({}, copy) }] }).events;
      for (const style of ["mine", "peony"]) {
        const group = events.filter(e => e.style === style);
        assert.deepEqual(group.map(e => e.time), style === "mine" ? [5, 5.5, 6, 6.5, 7] : [6.4, 6.9, 7.4, 7.9, 8.4]);
        assert.deepEqual(group.map(e => e.angle), direction === "ltr" ? [120, 105, 90, 75, 60] : [60, 75, 90, 105, 120]);
        assert.equal(Math.sign(group[0].spread), direction === "ltr" ? -1 : 1);
      }
    }
  }
});

test("vertical, single and simultaneous multi-fire work for each aerial type", () => {
  for (const entry of [burst, comet, { ...comet, style: "crossette" }, { ...fan.liftMine, at: 0, style: "mine" }]) {
    const get = multiFire => buildScene({ items: [{ metadata: withEffect({}, timeline({
      ...entry, at: 0, liftDelay: 0, multiFire,
    })) }] }).events;
    assert.deepEqual(get({ count: 4, firePeriod: 6 }).map(e => [e.time, e.spread]), [[0,0],[2,0],[4,0],[6,0]]);
    assert.deepEqual(get({ count: 3, startAngle: 50, endAngle: 130 }).map(e => [e.time, e.angle]), [[0,50],[0,90],[0,130]]);
    assert.deepEqual(get({ count: 1, startAngle: 80, firePeriod: 9 }).map(e => [e.time, e.angle]), [[0,80]]);
    assert.deepEqual(get({ count: 1, startAngle: 80, endAngle: 100, direction: "ltr" }).map(e => e.angle), [80]);
    assert.deepEqual(get({ count: 3, startAngle: 50, endAngle: 130, direction: "ltr", firePeriod: 1 })
      .map(e => [e.time, e.angle]), [[0,130],[0.5,90],[1,50]]);
  }
});

test("section boundaries follow effects through edits, preserve overlapping blocks and rebase the selected launches", () => {
  const original = withSectionEffect(split.metadata, "b", sweeping);
  const meta = withSectionCut({ ...split, metadata: original }, [fountain, fan, comet], "b", 1);
  const [a, b] = meta.segments;
  const whole = meta.simulation3d.timeline;
  assert.deepEqual(sectionBounds(whole, meta.segments, a), { start: 0, end: 0 });
  assert.deepEqual(sectionBounds(whole, meta.segments, b), { start: 1, end: 2 });
  const show = (metadata, segmentId) => buildScene({
    items: [{ itemId: split.id, type: split.type, startTime: 10, segmentId }],
    inventory: [{ ...split, metadata: JSON.stringify(metadata) }],
  });
  assert.deepEqual(show(meta, "a").events.map(e => e.style), ["fountain"]);
  const selected = show(meta, "b").events;
  assert.equal(selected.length, 11);
  assert.equal(selected[0].time, 10);
  assert.equal(selected.at(-1).time, 13.4);
  assert.equal(selected.find(e => e.style === "comet").time, 13);
  assert.equal(show(meta).events.length, 12);
  assert.equal(show(meta).events[1].time, 12);
  // A previously saved explicit end remains readable after a move.
  const old = { ...b, simulationRange: { startId: whole[1].id, endId: whole[1].id } };
  const moved = withEffect({ ...meta, segments: [old, a] },
    timeline(whole[0], { ...comet, at: 4 }, { ...whole[1], at: 4 }, whole[2]));
  assert.deepEqual(sectionBounds(moved.simulation3d.timeline, moved.segments, moved.segments[0]), { start: 2, end: 2 });
  assert.deepEqual(show(moved, "b").events, selected.filter(e => e.style !== "comet"));
  assert.equal(show(moved, "a").events.length, 2);
  const item = { ...split, metadata: moved };
  const copy = exportSectionEffect(item, moved.segments[0]);
  assert.equal(copy.timeline.length, 1);
  assert.equal(copy.timeline[0].at, 0);
  const imported = readSectionSet(JSON.stringify(sectionSetFor(item)), item);
  assert.equal(imported.segments[0].simulationRange, undefined);
  assert.deepEqual(imported.segments[0].simulation3d, copy);
  assert.deepEqual(moved.segments[0].simulation3d, original.segments[1].simulation3d);
  assert.equal(withEffect(meta, null).segments[1].simulationRange, undefined);
  assert.throws(() => withSectionCut(item, whole, "b", 0));
  assert.throws(() => withSectionCut(item, whole, "deleted", 1));
  assert.equal(original.segments[1].simulationRange, undefined);
});

test("deleting a section start keeps the next block in that section even at a shared timestamp", () => {
  const metadata = withSectionCut(split, [fountain, burst, fan, { ...comet, at: 2 }, comet], "b", 2);
  const entries = metadata.simulation3d.timeline;
  const after = deleteTimelineEffects({ ...split, metadata }, entries, { start: 2, end: 2 });
  assert.deepEqual(after.simulation3d.timeline, [entries[0], entries[1], entries[3], entries[4]]);
  assert.equal(after.segments[1].simulationRange.startId, entries[3].id);
  assert.deepEqual(savedEffect({ ...split, metadata: after }, after.segments[1]).timeline.map(e => e.at), [0, 3]);
  assert.equal(metadata.segments[1].simulationRange.startId, entries[2].id);
  assert.throws(() => deleteTimelineEffects(split, entries, { start: 0, end: 5 }));
});

test("cleared sections stay empty on save and can be filled without borrowing a neighboring block", () => {
  const segments = ["a", "b", "c"].map(id => ({ id, duration: 2 }));
  const item = { ...split, metadata: { segments, simulation3d: timeline(
    ...Array.from({ length: 6 }, (_, at) => ({ ...comet, at })),
  ) } };
  const saved = { ...item, metadata: saveSectionCuts(item) };
  const entries = saved.metadata.simulation3d.timeline;
  for (const chunk of sectionChunks(entries, saved.metadata.segments)) {
    const cleared = { ...saved, metadata: deleteTimelineEffects(saved, entries, chunk) };
    const reloaded = { ...item, metadata: JSON.stringify(saveSectionCuts(cleared)) };
    const remaining = savedEffect(reloaded).timeline;
    assert.equal(remaining.length, 4);
    assert.equal(savedEffect(reloaded, chunk.segment), null);
    assert.deepEqual(buildScene({ items: [{ ...reloaded, segmentId: chunk.segment.id }] }).events, []);
    for (const section of segments.filter(s => s.id !== chunk.segment.id)) {
      assert.deepEqual(savedEffect(reloaded, section), savedEffect(saved, section));
    }
    const refilled = { ...reloaded, metadata: withEffect(reloaded.metadata,
      pasteTimeline(remaining, sectionTimeline(entries, chunk), chunk.start)) };
    assert.deepEqual(savedEffect(refilled, chunk.segment).timeline.map(e => e.at), [0, 1]);
    const replaced = withEffect(reloaded.metadata, timeline({ ...comet, id: "unrelated" }));
    assert.ok(replaced.segments.every(s => !s.simulationRange));
    const empty = deleteTimelineEffects(reloaded, remaining, { start: 0, end: remaining.length - 1 });
    assert.deepEqual(empty.segments, segments);
    assert.equal(empty.simulation3d, undefined);
    assert.equal(savedEffect(saved).timeline.length, 6);
  }
});

test("clearing all effects unlinks cuts, keeps the video and inventory, and respects the selected shell", () => {
  const metadata = { ...withSectionCut(split, [fountain, fan], "b", 1), simulationVideo: { offset: 1.5 } };
  const cleared = deleteTimelineEffects({ ...split, metadata }, metadata.simulation3d.timeline, { start: 0, end: 1 });
  assert.deepEqual(cleared.segments, split.metadata.segments);
  assert.deepEqual(cleared.simulationVideo, metadata.simulationVideo);
  assert.deepEqual(cleared.extra, metadata.extra);
  assert.equal(hasSavedRender({ ...split, metadata: cleared }), false);
  const pack = withEffect(withEffect(shell.metadata, timeline(fan)), timeline(comet), 1);
  const result = deleteTimelineEffects({ ...shell, metadata: pack }, [comet], { start: 0, end: 0 }, 1);
  assert.deepEqual(result, withEffect(shell.metadata, timeline(fan)));
});

test("pasting a section anchors the first lift and keeps simultaneous effects, spacing and original cuts", () => {
  const cross = { ...comet, style: "crossette", at: 2, liftDelay: 2.25 };
  const meta = withSectionCut(split, [fountain, fan, cross, comet], "b", 1);
  const entries = meta.simulation3d.timeline;
  const source = sectionChunks(entries, meta.segments)[1];
  const copied = sectionTimeline(entries, source);
  const placed = pasteTimeline(entries, copied, 9.25);
  const result = withEffect(meta, placed);
  assert.deepEqual(result.segments, meta.segments);
  assert.deepEqual(placed.timeline.slice(0, 4), entries);
  assert.deepEqual(placed.timeline.slice(4).map(e => [e.style, e.at]),
    [["peony", 9.25], ["crossette", 9.25], ["comet", 12.25]]);
  assert.equal(placed.timeline[5].liftDelay, 2.25);
  assert.deepEqual(placed.timeline[4].multiFire, entries[1].multiFire);
  assert.deepEqual(placed.timeline[4].liftMine, entries[1].liftMine);
  assert.notEqual(placed.timeline[4].liftMine.colors, entries[1].liftMine.colors);
  const repeated = pasteTimeline(placed.timeline, copied, 1);
  assert.equal(new Set(repeated.timeline.map(e => e.id)).size, 10);
  const [a, b] = sectionChunks(repeated.timeline, result.segments);
  assert.equal(repeated.timeline[a.start].id, entries[0].id);
  assert.equal(repeated.timeline[b.start].id, entries[1].id);
  assert.deepEqual(copied.map(e => e.at), [0, 0, 3]);
});

test("a single pasted block gets its own identity and invalid pastes leave the timeline intact", () => {
  const entries = validateEffect(timeline({ ...fan, id: "original" }, comet)).timeline;
  const copied = sectionTimeline(entries, { start: 0, end: 0 });
  const next = pasteTimeline(entries, copied, 2);
  assert.equal(next.timeline[0].id, "original");
  assert.ok(next.timeline[1].id && next.timeline[1].id !== "original");
  assert.equal(next.timeline[1].at, 2);
  for (const at of [NaN, -1, 3601]) assert.throws(() => pasteTimeline(entries, copied, at));
  assert.throws(() => pasteTimeline(entries, sectionTimeline(entries, { start: 0, end: 1 }), 3599), /Start time/);
  assert.throws(() => pasteTimeline(Array(500).fill(comet), copied, 0), /500 effects/);
  assert.throws(() => pasteTimeline(Array(400).fill(fan), copied, 0), /2,000 launches/);
  assert.deepEqual(entries.map(e => e.at), [2, 5]);
});

test("the whole timeline supplies adjacent chunks, including unconfigured, simultaneous and empty sections", () => {
  const entries = [fountain, { ...comet, at: 1 }, burst, { ...comet, at: 2 }];
  const sections = split.metadata.segments;
  const bounds = (timeline, segments) => sectionChunks(timeline, segments).map(c => [c.start, c.end]);
  assert.deepEqual(bounds(entries, sections), [[0, 1], [2, 3]]);
  const item = { ...split, metadata: withEffect({ segments: sections }, timeline(...entries)) };
  const preview = (item, index) => buildScene({ items: [{ ...item, segmentId: item.metadata.segments[index].id }] }).events;
  assert.deepEqual(preview(item, 0).map(e => e.style), ["fountain", "comet"]);
  assert.deepEqual(preview(item, 1).map(e => e.style), ["comet", "peony"]);
  const saved = saveSectionCuts(item);
  assert.equal(saved.segments[1].simulationRange.startId, saved.simulation3d.timeline[2].id);
  assert.equal(saveSectionCuts({ ...item, metadata: saved }), saved);
  const retimed = { ...saved, segments: [{ ...saved.segments[0], duration: 9 }, saved.segments[1]] };
  assert.deepEqual(bounds(saved.simulation3d.timeline, retimed.segments), [[0, 1], [2, 3]]);
  const adjusted = { ...item, metadata: withSectionCut(item, entries, "b", 3) };
  assert.ok(adjusted.metadata.segments.every(s => !s.simulation3d && s.simulationRange.startId && !s.simulationRange.endId));
  assert.deepEqual(preview(adjusted, 0).map(e => e.style), ["fountain", "comet", "peony"]);
  assert.deepEqual(preview(adjusted, 1).map(e => [e.style, e.time]), [["comet", 0]]);
  const changed = adjusted.metadata.simulation3d.timeline.map((e, i) => i === 3 ? { ...e, height: 73, at: 9 } : e);
  const updated = { ...adjusted, metadata: withEffect(adjusted.metadata, timeline(...changed)) };
  assert.equal(preview(updated, 1)[0].height, 73);
  assert.equal(buildScene({ items: [updated] }).events.at(-1).height, 73);
  const partial = { ...item, metadata: withEffect(item.metadata, timeline(fountain)) };
  assert.deepEqual(preview(partial, 1), []);
  assert.equal(preview(partial, 0).length, 1);
  assert.throws(() => withSectionCut(item, entries, "b", entries.length));
});

test("older per-section renders combine once into editable whole-item blocks without duplicate section copies", () => {
  const item = { ...split, metadata: { segments: split.metadata.segments } };
  const imported = readSectionSet(JSON.stringify({ version: 1, sections: [
    { id: "a", effect: timeline(fountain) }, { id: "b", effect: generateEffect({}, "Red mine") },
  ] }), item);
  const metadata = combineSectionEffects(item, { ...item, metadata: imported });
  assert.deepEqual(metadata.simulation3d.timeline.map(e => [e.style, e.at]), [["fountain", 0], ["mine", 2]]);
  assert.ok(metadata.segments.every(s => s.simulationRange && !s.simulation3d));
  assert.equal(savedEffect({ ...item, metadata }, metadata.segments[1]).timeline[0].at, 0);
  assert.equal(timelineEntries(item, generateEffect(item, "8 shot peony"), true).length, 8);
  assert.equal(timelineEntries(item, generateEffect(item, "8 shot peony"), false)[0].multiFire.count, 8);
});

function captureFrames(t) {
  const samples = [];
  const strokes = [];
  const tiles = [];
  const gradient = () => ({ addColorStop() {} });
  const ctx = new Proxy({
    createLinearGradient: gradient, createRadialGradient: gradient,
    stroke() { strokes.push(this.strokeStyle); },
    drawImage(sprite, ...coords) {
      assert.ok(coords.every(Number.isFinite));
      samples.push(coords);
      tiles.push(sprite);
    },
  }, { get: (target, key) => target[key] ?? (() => {}) });
  const canvas = () => ({ clientWidth: 650, clientHeight: 320, getContext: () => ctx });
  globalThis.window = { devicePixelRatio: 2 };
  globalThis.document = { createElement: canvas };
  t.after(() => { delete globalThis.window; delete globalThis.document; });
  const draw = (render, time) => {
    samples.length = 0;
    strokes.length = 0;
    tiles.length = 0;
    render(time);
    tiles.shift();
    return samples.slice(1); // skip background blit
  };
  return { canvas, draw, strokes, tiles };
}

test("peonies draw tapered outward streaks while rings keep their individual points", t => {
  const { canvas, draw } = captureFrames(t);
  const surface = canvas();
  const ctx = surface.getContext("2d");
  const view = { yaw: 0.5, pitch: 0.12, zoom: 1 };
  const frame = style => makeRenderer(surface, itemScene({
    metadata: withEffect({}, timeline({ ...burst, style, at: 0, liftDelay: 0 })),
  }), view, false);
  const peony = frame("peony"), ring = frame("ring");
  let circles = 0, from;
  const segments = [];
  ctx.arc = () => circles++;
  ctx.moveTo = (x, y) => { from = [x, y]; };
  ctx.lineTo = (x, y) => segments.push({ from, to: [x, y], width: ctx.lineWidth });
  const [[x, y, size]] = draw(peony, 0.4);
  const distance = ([px, py]) => Math.hypot(px - x - size / 2, py - y - size / 2);
  assert.equal(circles, 0);
  assert.ok(segments.length > 100);
  assert.ok(segments.filter(s => distance(s.from) > distance(s.to)).length > segments.length * 0.95);
  assert.ok(segments[0].width > segments[1].width);
  segments.length = 0;
  draw(ring, 0.4);
  assert.equal(segments.length, 0);
  assert.ok(circles > 0);
});

test("Nishiki glitter stays suspended as new sparks appear below it", t => {
  const { canvas, draw } = captureFrames(t);
  const entry = { ...burst, style: "nishiki willow", at: 0, liftDelay: 0 };
  const scene = itemScene({ metadata: withEffect({}, timeline(entry)) });
  const frame = makeRenderer(canvas(), scene, { yaw: 0.6, pitch: 0.2, zoom: 1 }, false);
  const centers = fraction => draw(frame, scene.duration * fraction).map(([x, y, w, h]) =>
    (x + w / 2).toFixed(4) + "," + (y + h / 2).toFixed(4));
  const open = centers(0.5), late = new Set(centers(0.75));
  const hanging = open.filter(point => late.has(point));
  assert.ok(hanging.length > open.length / 2);
  assert.ok(late.size > hanging.length);
  assert.deepEqual(centers(0.5), open);
});

test("multicolor sparks blend to one color on the effect clock and seek back exactly", t => {
  const { canvas, draw, strokes } = captureFrames(t);
  const colors = ["#ff0000", "#00ff00"], fadeTo = "#0000ff";
  for (const style of ["peony", "nishiki willow", "mine", "horsetail", "fish", "fountain", "ghost ring", "crossette"]) {
    const entry = { ...fountain, at: 3, style, colors, fadeTo, liftDelay: 2, finish: "none" };
    const scene = itemScene({ metadata: withEffect({}, timeline(entry)) });
    const event = scene.events[0];
    const frame = makeRenderer(canvas(), scene, { yaw: 0, pitch: 0, zoom: 1 }, false);
    const delay = style === "crossette" ? entry.liftDelay : 0;
    const shades = fraction => {
      draw(frame, event.time + delay + (event.life - delay) * fraction);
      return new Set(strokes);
    };
    const single = style === "crossette" || style === "ghost ring";
    const start = new Set(single ? colors.slice(0, 1) : colors);
    assert.deepEqual(shades(0.1), start, style);
    if (style !== "ghost ring") {
      assert.deepEqual(shades(0.45), new Set(single ? ["#800080"] : ["#800080", "#008080"]), style);
    }
    assert.deepEqual(shades(0.75), new Set([fadeTo]), style);
    assert.deepEqual(shades(0.1), start, style);
    assert.deepEqual(event.colors, colors);
  }
});

test("colored tails and staggered comets fade on independent clocks", t => {
  const { canvas, draw, tiles } = captureFrames(t);
  const render = entry => makeRenderer(canvas(), itemScene({ metadata: withEffect({}, timeline(entry)) }),
    { yaw: 0, pitch: 0, zoom: 1 }, false);
  const start = "#44aa00", end = "#2200ee";
  const flight = { ...comet, at: 0, colors: [start], tailEffect: "none", fadeTo: end };
  const frame = render({ ...flight, multiFire: { count: 2, firePeriod: 1.25 } });
  draw(frame, 0.2);
  const initial = tiles[0];
  draw(frame, 2.7);
  const final = tiles[0];
  assert.notEqual(initial, final);
  draw(frame, 1.45);
  assert.deepEqual(new Set(tiles), new Set([initial, final]));
  const shell = render({ ...burst, at: 0, liftDelay: 2, tail: "color", tailColor: start, tailFadeTo: end });
  draw(shell, 0.25);
  assert.ok(tiles.length && tiles.every(tile => tile === initial));
  draw(shell, 1.5);
  assert.ok(tiles.length && tiles.every(tile => tile === final));
});

test("scramblers meander smoothly in 3D and meet their end break precisely on a seek", t => {
  const { canvas, draw, strokes } = captureFrames(t);
  const view = { yaw: 0.57, pitch: 0.24, zoom: 1 };
  const scene = itemScene({ metadata: withEffect({}, timeline(scrambler)) });
  const [event] = scene.events;
  const path = scramblerPath(event);
  const other = scramblerPath({ ...event, seed: event.seed + 1 });
  assert.notDeepEqual(path(0.42), other(0.42));
  assert.deepEqual(path(0.42), scramblerPath({ ...event })(0.42));
  for (const t of [0, 1]) {
    const p = path(t);
    assert.ok(Math.hypot(p.x - t * event.spread, p.y - t * event.vertical, p.z) < 1e-9);
  }
  const points = Array.from({ length: 101 }, (_, i) => path(i / 100));
  assert.ok(points.some(({ z }) => Math.abs(z) > 0.02));
  assert.ok(points.some(({ x }, i) => Math.abs(x - event.spread * i / 100) > 0.02));
  points.slice(1).forEach(({ x, y, z }, i) => {
    const p = points[i];
    assert.ok(Math.hypot(x - p.x, y - p.y, z - p.z) < 0.05);
  });
  const frame = makeRenderer(canvas(), scene, view, false);
  const ascent = draw(frame, event.time + 1);
  const straight = itemScene({ metadata: withEffect({}, timeline({ ...scrambler, scrambler: false })) });
  assert.notDeepEqual(ascent, draw(makeRenderer(canvas(), straight, view, false), event.time + 1));
  const at = event.endBreak.time;
  draw(frame, at - 0.001);
  assert.deepEqual(strokes, []);
  const split = draw(frame, at);
  const head = split.find(([, , w]) => w === 20);
  const flash = split.find(([, , w]) => w === 60);
  const center = ([x, y, w]) => [x + w / 2, y + w / 2];
  assert.deepEqual(center(head), center(flash));
  assert.deepEqual(new Set(strokes), new Set(scrambler.endBreak.colors));
  draw(frame, at + 1.8);
  assert.deepEqual(new Set(strokes), new Set([scrambler.endBreak.fadeTo]));
  assert.deepEqual(draw(frame, event.time + 1), ascent);
  assert.deepEqual(draw(frame, scene.duration), []);
});

test("a tilted rack comet reaches its end break in depth at the correct elevation from every view", t => {
  const { canvas, draw } = captureFrames(t);
  const pack = { ...shell, metadata: withEffect(shell.metadata, timeline(scrambler), 1) };
  const rack = { id: "a", x_rows: 3, y_rows: 3, sweep: { x: 30, y: 40 } };
  const item = { type: "RACK_SHELLS", rackId: rack.id, launchAngle: 80, launchElevationFt: 10,
    fireableItem: { type: "single", cells: ["0_2"], cellData: { shellId: shell.id, shellNumber: 1 } } };
  const scene = buildScene({ items: [item], inventory: [pack], racks: [rack] });
  const [event] = scene.events;
  assert.equal(event.angle, 67 + 15 - 10);
  assert.equal(event.depthAngle, 70);
  assert.equal(event.elevation, 9 + 3.048);
  assert.ok(event.depthSpread > 0 && scene.depthReach >= event.height * event.depthSpread);
  const tip = scramblerPath(event)(1);
  assert.equal(tip.z, event.depthSpread);
  const center = ([x, y, width]) => [x + width / 2, y + width / 2];
  for (const yaw of [0, Math.PI / 2, -1.2]) {
    const view = { yaw, pitch: 0.18, zoom: 1 };
    const frame = draw(makeRenderer(canvas(), scene, view, true), event.endBreak.time);
    const head = center(frame.find(([, , width]) => width === 20));
    const flash = center(frame.find(([, , width]) => width === 60));
    const point = cameraFor(scene, 650, 320, view)(tip.x * event.height, tip.y * event.height + event.elevation, tip.z * event.height);
    assert.deepEqual(head, flash);
    assert.ok(Math.hypot(head[0] - point.x, head[1] - point.y) < 1e-6);
  }
});

test("salutes flash at the break, scale with shell diameter and fade without spreading stars", t => {
  const { canvas, draw, strokes } = captureFrames(t);
  const view = { yaw: 0, pitch: 0, zoom: 1 };
  assert.equal(generateEffect(shell, "Silver tail to salutes").style, "salute");
  const widths = BREAK_DIAMETERS.map(diameter => {
    const entry = { ...burst, style: "salute", diameter, liftDelay: 1, multiFire: { count: 3, firePeriod: 4 } };
    const scene = itemScene({ type: "GENERIC", metadata: { simulation3d: timeline(entry) } });
    assert.deepEqual(scene.events.map(e => e.time), [3, 5, 7]);
    const frame = makeRenderer(canvas(), scene, view, false);
    const flash = draw(frame, 3 + previewOffset(entry, 4));
    assert.equal(flash.length, 3);
    assert.deepEqual(strokes, []);
    assert.deepEqual(draw(frame, 3.4), []);
    assert.deepEqual(draw(frame, 5 + previewOffset(entry, 4)), flash);
    return flash[0][2];
  });
  assert.ok(widths.every((width, i) => !i || widths[i - 1] < width));
});

test("each crossette lifts as a matching comet and splits after its own delay", t => {
  const { canvas, draw, strokes, tiles } = captureFrames(t);
  const view = { yaw: 0, pitch: 0.2, zoom: 1 };
  const block = {
    ...comet, style: "crossette", at: 1, colors: ["#eb3344", "#22aaff"], tailEffect: "none",
    multiFire: { count: 2, startAngle: 70, endAngle: 110, firePeriod: 5 },
  };
  for (const liftDelay of [-0.1, 61, Infinity]) assert.throws(() => validateEntry({ ...block, liftDelay }));
  const sceneFor = entry => buildScene({ items: [{ metadata: withEffect({}, timeline(entry)) }] });
  for (const liftDelay of [0, 2.25]) {
    const scene = sceneFor({ ...block, liftDelay });
    assert.deepEqual(scene.events.map(e => e.time), [1, 6]);
    assert.equal(scene.duration, 6 + liftDelay + 1.8);
    const frame = makeRenderer(canvas(), scene, view, false);
    for (const event of scene.events) {
      assert.equal(crossettePaths(event).split * event.life, liftDelay);
      const reference = sceneFor({ ...comet, at: 0, colors: [event.color], tailEffect: "none" });
      draw(makeRenderer(canvas(), reference, view, false), 0.5);
      const sprite = tiles[0];
      if (liftDelay) {
        const lift = draw(frame, event.time + liftDelay / 2);
        assert.ok(lift.length > 1 && tiles.every(tile => tile === sprite));
        assert.equal(strokes.length, 0);
      }
      draw(frame, event.time + liftDelay + 0.3);
      assert.deepEqual(new Set(strokes), new Set([event.color]));
      assert.ok(tiles.length > 4 && tiles.every(tile => tile === sprite));
    }
  }
});

test("custom fans face the audience, and elevation, rising tails and fountain sparks survive scrubbing", t => {
  const { canvas, draw, strokes } = captureFrames(t);
  const view = { yaw: Math.PI / 2, pitch: 0.15, zoom: 1 };
  const render = (entry, yaw = view.yaw) => {
    const scene = buildScene({ items: [{ metadata: withEffect({}, timeline({ ...entry, at: 0 })) }] });
    scene.referenceHeight = 135;
    return makeRenderer(canvas(), scene, { ...view, yaw }, false, view.yaw);
  };
  const frame = render(fountain);
  const active = draw(frame, 1.8);
  assert.deepEqual(new Set(strokes), new Set(fountain.colors));
  const colors = [...strokes];
  assert.deepEqual(draw(frame, 4.5), []);
  assert.deepEqual(draw(frame, 1.8), active);
  assert.deepEqual(strokes, colors);
  assert.notDeepEqual(draw(render({ ...fountain, finish: "none" }), 1.8), active);
  assert.notDeepEqual(draw(render({ ...fan, tailEffect: "none" }), 1), draw(render(fan), 1));
  const multiFire = { count: 3, startAngle: 55, endAngle: 125 };
  const spread = { ...comet, multiFire };
  const width = frame => {
    const xs = frame.map(([x,,w]) => x + w / 2);
    return Math.max(...xs) - Math.min(...xs);
  };
  assert.ok(width(draw(render(spread), 1)) > 3 * width(draw(render(spread, 0), 1)));
  const top = entry => Math.min(...draw(render(entry), 1).map(([,y]) => y));
  assert.ok(top({ ...comet, elevation: 12 }) < top(comet));
  const diameterAtBreak = diameter => draw(render({ ...burst, diameter }), 1.4)[0][2];
  const sizes = BREAK_DIAMETERS.map(diameterAtBreak);
  assert.ok(sizes.every((size, i) => !i || size > sizes[i - 1]));
});

test("receivers face the audience's spot from wherever they stand", () => {
  const receivers = { A: { cues: { A: [1] } }, B: { cues: { B: [1] } } };
  const cues = [{ zone: "A", target: 1 }, { zone: "B", target: 1 }];
  const pins = { A: { lat: 47, lng: -121.0004 }, B: { lat: 47, lng: -120.9996 } };
  const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-6, `${actual} != ${expected}`);

  // South of the midpoint: the outer receivers toe in by the same amount.
  const south = layoutOrigins(cues, receivers, { ...pins, _audience: { lat: 46.9995, lng: -121 } });
  near(south.audience.yaw, 0);
  assert.ok(south.audience.z > 50 && south.audience.z < 60);
  const [a, b] = cues.map(south.originOf);
  assert.ok(a.yaw > 0.4 && a.yaw < 0.6);
  near(a.yaw, -b.yaw);
  // An audience to the east is viewed from +X.
  near(layoutOrigins(cues, receivers, { ...pins, _audience: { lat: 47, lng: -120.999 } }).audience.yaw, Math.PI / 2);

  assert.equal(south.pins.length, 2, "the audience isn't a receiver");
  for (const locations of [pins, { ...pins, _audience: { lat: "47", lng: -121 } }, { _audience: { lat: 47, lng: -121 } }, null]) {
    const layout = layoutOrigins(cues, receivers, locations);
    assert.equal(layout.audience, null);
    assert.ok(layout.pins.every((pin) => pin.yaw === undefined));
  }
});

test("a fan spreads across its own sightline to the audience, not the shared angle", (t) => {
  const { canvas, draw } = captureFrames(t);
  const effect = { ...generateEffect({ type: "CAKE_200G" }, "comet"), shots: 5, fanSize: 5 };
  const item = { type: "CAKE_200G", duration: 5, zone: "A", target: 1, metadata: withEffect({}, effect) };
  const width = (locations, yaw) => {
    const scene = buildScene({ items: [item], locations });
    const xs = draw(makeRenderer(canvas(), scene, { yaw, pitch: 0.2, zoom: 1 }, true, 0), 0.85).map(([x,,w]) => x + w / 2);
    return Math.max(...xs) - Math.min(...xs);
  };
  const A = { lat: 47, lng: -121 };
  const east = { A, _audience: { lat: 47, lng: -120.999 } };
  assert.ok(width(east, Math.PI / 2) > 3 * width(east, 0));
  assert.ok(width({ A }, 0) > 3 * width({ A }, Math.PI / 2));
});

test("the audience view stands at the spot, frames the show and hides what is behind it", () => {
  const seat = { eye: true, yaw: 0, pitch: 0, zoom: 1 };
  const at = (x, z) => ({ x, z, yaw: Math.atan2(x, z) });
  const pins = [{ x: -20, z: 0 }, { x: 20, z: 0 }];
  for (const audience of [at(0, 50), at(0, 15), at(60, 0), at(-30, -200)]) {
    for (const [w, h] of [[1500, 420], [360, 320]]) {
      const scene = { pins, height: 80, audience };
      const project = cameraFor(scene, w, h, seat);
      for (const pin of pins) {
        const base = project(pin.x, 0, pin.z), top = project(pin.x, 60, pin.z);
        assert.ok(base.scale > 0 && base.y < h, JSON.stringify([audience, w, base]));
        // Right up close in a narrow window, the lens stops at 110 degrees.
        if (w > 360 || audience.z !== 15) assert.ok(base.x > 0 && base.x < w, JSON.stringify([audience, w, base]));
        assert.ok(top.y < base.y);
      }
      // The eye-height horizon crosses every upright at 1.6 m.
      const far = project(audience.x - Math.sin(audience.yaw) * 1e7, 0, audience.z - Math.cos(audience.yaw) * 1e7);
      assert.ok(Math.abs(far.y - project.horizon) < 0.5);
      assert.equal(project(audience.x * 1.5, 1, audience.z * 1.5).scale, 0);
    }
  }
  // Off to one side, the outermost receivers still sit evenly in the frame.
  const aside = cameraFor({ pins, height: 80, audience: at(30, 45) }, 1500, 420, seat);
  const [first, last] = pins.map((pin) => aside(pin.x, 1.6, pin.z).x - 750);
  assert.ok(first < 0 && last > 0 && Math.abs(first + last) < 1);
  // Closer receivers look bigger, and moving back shrinks the whole show.
  const project = (z) => cameraFor({ pins, height: 80, audience: at(0, z) }, 1500, 420, seat);
  assert.ok(project(150)(0, 0, 20).scale > project(150)(0, 0, -20).scale);
  assert.ok(project(400)(0, 0, 0).scale < project(150)(0, 0, 0).scale);
  // Turning right moves the show left. Looking up moves it down.
  const scene = { pins, height: 80, audience: at(0, 80) };
  const straight = cameraFor(scene, 1500, 420, seat)(0, 0, 0);
  assert.ok(cameraFor(scene, 1500, 420, { ...seat, yaw: -0.2 })(0, 0, 0).x < straight.x);
  assert.ok(cameraFor(scene, 1500, 420, { ...seat, pitch: 0.2 })(0, 0, 0).y > straight.y);
});

test("fan paths face the saved audience, independent of the current camera", (t) => {
  const { canvas, draw } = captureFrames(t);
  const audience = Math.PI / 2;
  for (const style of ["comet", "crossette", "fountain"]) {
    const type = style === "fountain" ? "CAKE_FOUNTAIN" : "CAKE_200G";
    const effect = style === "fountain" ? generateEffect({ type }, "Gold fan fountain") :
      { ...generateEffect({ type }, style), shots: 5, fanSize: 5 };
    const scene = buildScene({ items: [{ type, duration: 5, metadata: withEffect({}, effect) }] });
    const frame = (yaw, facing) => {
      const render = makeRenderer(canvas(), scene, { yaw, pitch: 0.2, zoom: 1 }, true, facing);
      return draw(render, 0.85).map(([x,,width]) => x + width / 2);
    };
    const front = frame(audience, audience);
    const side = frame(0, audience);
    const original = frame(0, undefined);
    const width = xs => Math.max(...xs) - Math.min(...xs);
    assert.ok(width(front) > 3 * width(side), style);
    assert.equal(front.length, original.length);
    assert.ok(front.every((x, i) => Math.abs(x - original[i]) < 1e-6), style);
  }
});

test("each style draws finite, repeatable 3D positions when seeking and orbiting", (t) => {
  const { canvas, draw } = captureFrames(t);
  const view = { yaw: 0, pitch: 0.3, zoom: 1 };
  const fountainFrames = new Set();
  for (const style of [...STYLES, ...FOUNTAIN_TYPES.map((type) => type + " crackling fountain")]) {
    const scene = buildScene({ items: [{ ...shell, name: style, startTime: 3 }] });
    const frame = makeRenderer(canvas(), scene, view, false);
    const time = style === "salute" ? 3.04 : 3.45;
    const first = draw(frame, time);
    assert.ok(first.length > 0, style);
    if (style.endsWith(" crackling fountain")) fountainFrames.add(JSON.stringify(first));
    assert.deepEqual(draw(frame, scene.duration), []);
    assert.deepEqual(draw(frame, time), first);
    if (style === "crossette" || style === "horsetail") {
      const later = draw(frame, style === "crossette" ? 5.55 : 4.5);
      assert.ok(later.length > 0);
      assert.notDeepEqual(later, first);
      assert.deepEqual(draw(frame, time), first);
    }
    const rotated = makeRenderer(canvas(), scene, { ...view, yaw: 1.25, pitch: 0.08 }, true);
    assert.notDeepEqual(draw(rotated, time), first);
  }
  assert.equal(fountainFrames.size, FOUNTAIN_TYPES.length);
});
