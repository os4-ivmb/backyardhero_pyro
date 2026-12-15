import test from "node:test";
import assert from "node:assert/strict";
import { showConfigNeedsSave, parseShowConfig } from "../src/util/showConfig.js";
import { catalogRecordToInventoryPayload } from "../src/util/showImport/catalog.js";
import { generateEffect, readEffects, savedEffect, withEffect, validateEffect, STYLES, FOUNTAIN_TYPES, MAX_STAGES } from "../src/util/simulation/effects.js";
import { generateSectionEffect, withSectionEffect, readSectionSet, sectionSetFor, MAX_FILE_SIZE } from "../src/util/simulation/effects.js";
import { buildScene, effectFor, layoutOrigins, visibleEvents } from "../src/util/simulation/scene.js";
import { makeRenderer, fishOffset, crossettePaths, horsetailPath } from "../src/components/simulation/drawScene.js";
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
  assert.equal(generateEffect(shell, "Silver waterfall").style, "willow");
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

test("each style draws finite, repeatable 3D positions when seeking and orbiting", (t) => {
  const samples = [];
  const gradient = () => ({ addColorStop() {} });
  const ctx = new Proxy({
    createLinearGradient: gradient, createRadialGradient: gradient,
    drawImage(_sprite, ...coords) {
      assert.ok(coords.every(Number.isFinite));
      samples.push(coords);
    },
  }, { get: (target, key) => target[key] ?? (() => {}) });
  const canvas = () => ({ clientWidth: 650, clientHeight: 320, getContext: () => ctx });
  globalThis.window = { devicePixelRatio: 2 };
  globalThis.document = { createElement: canvas };
  t.after(() => { delete globalThis.window; delete globalThis.document; });
  const view = { yaw: 0, pitch: 0.3, zoom: 1 };
  const fountainFrames = new Set();
  for (const style of [...STYLES, ...FOUNTAIN_TYPES.map((type) => type + " crackling fountain")]) {
    const scene = buildScene({ items: [{ ...shell, name: style, startTime: 3 }] });
    const frame = makeRenderer(canvas(), scene, view, false);
    const draw = (render, time) => {
      samples.length = 0;
      render(time);
      return samples.slice(1); // skip background blit
    };
    const first = draw(frame, 3.45);
    assert.ok(first.length > 0, style);
    if (style.endsWith(" crackling fountain")) fountainFrames.add(JSON.stringify(first));
    assert.deepEqual(draw(frame, scene.duration), []);
    assert.deepEqual(draw(frame, 3.45), first);
    if (style === "crossette" || style === "horsetail") {
      const later = draw(frame, style === "crossette" ? 5.55 : 4.5);
      assert.ok(later.length > 0);
      assert.notDeepEqual(later, first);
      assert.deepEqual(draw(frame, 3.45), first);
    }
    const rotated = makeRenderer(canvas(), scene, { ...view, yaw: 1.25 }, true);
    assert.notDeepEqual(draw(rotated, 3.45), first);
  }
  assert.equal(fountainFrames.size, FOUNTAIN_TYPES.length);
});
