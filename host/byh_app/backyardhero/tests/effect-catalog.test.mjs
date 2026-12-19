import test from "node:test";
import assert from "node:assert/strict";
import { aliases, BREAKS, BREAK_GROUPS, GROUND, RISING } from "../src/util/simulation/catalog.js";
import {
  generateEffect, readEffects, validateEffect, validateEntry, isBreak,
  STYLES, FOUNTAIN_TYPES, TAIL_EFFECTS,
} from "../src/util/simulation/effects.js";
import { buildScene, timelineEntries, previewOffset } from "../src/util/simulation/scene.js";
import { effectAtCursor, exampleName } from "../src/util/simulation/examples.js";
import { densities, starPath, starPosition } from "../src/components/simulation/starPaths.js";

const shell = { type: "AERIAL_SHELL" };
const named = name => generateEffect(shell, name);
const colors = ["#fe9046", "#30abef"];
const sceneFor = block => buildScene({ items: [{ metadata: { simulation3d: { version: 2, timeline: [block] } } }] });

test("every legend choice survives text import, timeline conversion, JSON and scene compilation", () => {
  assert.deepEqual(Object.values(BREAK_GROUPS).flat(), STYLES.filter(isBreak));
  assert.deepEqual(FOUNTAIN_TYPES, Object.keys(GROUND));
  assert.equal(new Set([...STYLES, ...FOUNTAIN_TYPES]).size, STYLES.length + FOUNTAIN_TYPES.length);
  for (const [name, text] of Object.entries({ ...BREAKS, ...RISING, ...GROUND })) {
    assert.ok(text);
    const ground = Object.hasOwn(GROUND, name);
    const label = ground ? name + " fountain" : name;
    const raw = readEffects(label, "style.vdl", shell)[0].effect;
    assert.equal(raw.fountainType ?? raw.style, name, label);
    const [block] = timelineEntries(shell, raw, false);
    const json = JSON.stringify({ version: 2, timeline: [block] });
    assert.deepEqual(readEffects(json, "test.json", shell)[0].effect.timeline, [block]);
    const scene = sceneFor(block);
    assert.equal(scene.events.length, 1);
    const [event] = scene.events;
    assert.equal(event.fountainType ?? event.style, name);
    assert.ok(previewOffset(event) >= 0 && previewOffset(event) < event.life, name);
    assert.equal(event.rise > 0, isBreak(name), name);
    const end = { at: 0, style: "comet", height: 48, colors, endBreak: { style: name, colors } };
    if (isBreak(name)) {
      const [comet] = sceneFor(end).events;
      assert.equal(comet.endBreak.style, name);
      assert.equal(comet.endBreak.life, event.life);
      assert.equal(comet.endBreak.time, comet.liftDuration);
    } else {
      assert.throws(() => validateEntry(end), /break effect/);
    }
  }
});

test("catalog aliases, specific compounds and pack tags retain their visual meaning", () => {
  for (const [name, terms] of Object.entries(aliases)) {
    for (const term of terms) {
      const effect = named(term);
      assert.equal(effect.fountainType ?? effect.style, name, term);
    }
  }
  for (const [tag, style] of [
    ["GHOST_RING", "ghost ring"], ["NISHIKI_KAMURO", "nishiki willow"], ["BROCADE_CROWN", "brocade"],
    ["DOUBLE_RING", "double ring"], ["TRIPLE_BREAK", "triple break"], ["COCONUT", "coconut"],
    ["TIME_RAIN", "time rain"], ["MULTI_BREAK", "shell of shells"], ["DRAGON_EGG", "crackle"],
    ["SWIMMING_SNAKES", "fish"], ["TOURBILLON", "whirls"], ["FALLING_TAIL", "horsetail"],
  ]) {
    assert.equal(generateEffect(shell, "", { effects: [tag] }).style, style, tag);
  }
  assert.equal(named("Blue waterfall shell").style, "horsetail");
  assert.equal(named("Silver ground waterfall").fountainType, "waterfall");
  assert.equal(named("Flying wheel").style, "girandola");
  assert.equal(named("Catherine wheel").fountainType, "wheel");
  assert.equal(named("Palm tree").tail, "gold");
  assert.equal(named("Palm with no tail").tail, "none");
  assert.equal(named("Red strobing mine").finish, "strobe");
  assert.equal(named("Blue willow with glitter").finish, "glitter");
  assert.equal(named("Silver star mine").style, "mine");
  assert.equal(named("Silver fish fountain").finish, "fish");
  assert.equal(named("Dahlia with glitter tail").finish, "none");
  assert.equal(named("Blue ghost ring with crackling tail").tail, "crackle");
  assert.equal(named("Spring colors").style, "peony");
});

test("tail textures and wandering comets survive conversion to individual timeline blocks", () => {
  for (const tail of TAIL_EFFECTS.slice(1)) {
    const v1 = named("Blue peony with " + tail + " tail");
    assert.equal(v1.tail, tail);
    const [block] = timelineEntries(shell, validateEffect(v1), false);
    assert.equal(block.tailEffect, tail);
    assert.equal(block.tail, "gold");
    assert.equal(sceneFor(block).events[0].tailEffect, tail);
  }
  const [comet] = timelineEntries(shell, named("Scrambler comet"), false);
  assert.equal(comet.scrambler, true);
  assert.equal(named("Spinning comet").tail, "spinning");
});

const paths = (style, count = densities[style] ?? 135) => Array.from({ length: count }, (_, i) => starPath(style, i, 17));
const radius = ({ x, y, z }) => Math.hypot(x, y, z);

test("geometric patterns keep their topology as they grow", () => {
  const ring = paths("ring").map(p => p.direction);
  assert.ok(ring.every(p => p.z === 0 && Math.abs(radius(p) - 1) < 1e-8));
  assert.equal(new Set(ring.map(p => p.x + "/" + p.y)).size, ring.length);
  assert.ok(paths("half ring").every(p => p.direction.y >= 0));
  assert.deepEqual(new Set(paths("concentric rings").map(p => Math.round(radius(p.direction) * 100))), new Set([100, 52]));
  for (const [style, layers] of [["double ring", 2], ["triple ring", 3], ["barrel", 5]]) {
    const planeOffsets = paths(style).map(({ direction: { y, z } }) => Math.round((y * 0.77 - z * 0.32) * 1000));
    assert.equal(new Set(planeOffsets).size, layers, style);
  }
  const pistil = paths("pistil");
  assert.ok(pistil.some(p => p.secondary) && pistil.some(p => !p.secondary));
  assert.ok(pistil.every(p => p.secondary ? radius(p.direction) < 0.5 : radius(p.direction) > 0.8));
});

test("second breaks are local to one visual, and crossette shell branches share a split point", () => {
  for (const [style, count] of [["double break", 2], ["triple break", 3], ["shell of shells", 9]]) {
    const children = paths(style);
    assert.equal(new Set(children.map(p => p.delay)).size, count);
    assert.equal(new Set(children.map(p => p.origin.x + "/" + p.origin.y)).size, count);
    assert.ok(children.every(p => p.delay + p.duration <= 1));
    assert.equal(sceneFor({ at: 0, style, colors }).events.length, 1);
  }
  const branches = paths("crossette shell", 4);
  const distinct = time => new Set(branches.map(path => JSON.stringify(starPosition(path, time)))).size;
  assert.equal(distinct(0.36), 1);
  assert.equal(distinct(0.62), 4);
  assert.equal(distinct(0.2), 1);
  assert.ok(starPath("willow", 4, 1).fall > starPath("spider", 4, 1).fall);
});

test("Nishiki opens wide, unfurls vertically and slows to a stop above an ordinary willow", () => {
  const strands = paths("nishiki willow");
  assert.ok(strands.some(path => {
    const p = starPosition(path, 0.4);
    return Math.hypot(p.x, p.z) > 0.9;
  }));
  for (const [i, path] of strands.entries()) {
    const open = starPosition(path, 0.4), late = starPosition(path, 0.8), end = starPosition(path, 1);
    assert.ok(Math.hypot(end.x - open.x, end.z - open.z) < 0.02);
    assert.ok(open.y - late.y > 0.4);
    assert.ok(late.y - end.y < 0.15);
    assert.ok(end.y > starPosition(starPath("willow", i, 17), 1).y);
  }
});

test("the legend opens at the visible effect including the comet's change of phase", () => {
  const timeline = [
    { at: 0, style: "fountain", fountainType: "wheel", duration: 5, height: 6, colors },
    { at: 1, style: "comet", scrambler: true, liftDuration: 2, height: 30, colors, endBreak: { style: "heart", colors } },
    { at: 10, style: "dahlia", liftDelay: 1, colors },
  ];
  const scene = buildScene({ items: [{ metadata: { simulation3d: { version: 2, timeline } } }] });
  const at = t => exampleName(effectAtCursor(scene, t));
  assert.equal(at(0), "wheel");
  assert.equal(at(1.5), "scrambler comet");
  assert.equal(at(3), "heart");
  assert.equal(at(8), "dahlia");
  assert.equal(at(10.7), "dahlia");
  assert.equal(at(0.2), "wheel");
  assert.equal(exampleName({ style: "comet", tailEffect: "tiger" }), "tiger tail");
  assert.equal(exampleName(effectAtCursor(buildScene({ items: [] }), 0)), "peony");
});
