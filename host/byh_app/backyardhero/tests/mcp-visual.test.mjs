import { saveSections } from "../src/util/simulation/sections.js";
import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import {
  normalizeVisualEffect, proposeVisual, visualInputSchema, visualSchema,
} from "../src/util/mcp/inventory/visual.js";
import { savedEffect, validateEffect } from "../src/util/simulation/effects.js";
import { itemScene } from "../src/util/simulation/itemScene.js";

const metadata = { manufacturer: "M", simulationVideo: { videoId: "abcdefghijk", offset: 0.2 } };
const item = {
  id: 17, type: "CAKE_200G", name: "Red peony", duration: 8, available_ct: 5, unit_cost: 9.25,
  youtube_link_start_sec: 3, metadata: JSON.stringify(metadata),
};
const block = (id, at = 0, style = "ring") => ({ id, at, style, colors: ["#fed432"] });
const timeline = (...entries) => ({ version: 2, timeline: entries });
const pack = {
  ...item, type: "AERIAL_SHELL", lift_delay: 1.5, fuse_delay: 1.2,
  metadata: { ...metadata, simulation3d: visualSchema().example, pack_shell_data: {
    count: 12, shells: [
      { number: 1, description: "Green peony", simulation3d: timeline(block("a")) },
      { number: 4, description: "Blue ring" }, { number: 9, description: "Red willow" },
    ],
  } },
};
const sectioned = {
  ...item, metadata: {
    ...metadata, simulation3d: validateEffect(timeline(
      block("a"), block("b", 3), block("c", 3), block("d", 6),
    )),
    segments: [
      { id: "first", name: "Part", duration: 3, simulationRange: { startId: "a" } },
      { id: "middle", name: "Part", duration: 3, simulationRange: { startId: "b" } },
      { id: "last", name: "Part", duration: 2, simulationRange: { startId: "d" } },
    ],
  },
};
function propose(row, request) {
  const original = structuredClone(row);
  const result = proposeVisual(row, { id: row.id, ...request });
  assert.deepEqual(result.blockers, []);
  assert.deepEqual(result.before, original);
  assert.deepEqual(row, original);
  assert.deepEqual(result.after, { ...row, metadata: result.after.metadata });
  return result;
}

test("visual_schema describes a renderable example and exposes a strict MCP input object", () => {
  const schema = z.toJSONSchema(visualInputSchema, { io: "input" });
  assert.equal(schema.type, "object");
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, ["id"]);
  const { example, styles, shell_labels, video_workflow, shot_timing } = visualSchema();
  assert.ok(shell_labels.effects.includes("BROCADE_CROWN"));
  assert.equal(shell_labels.colors["sky blue"], "#87CEEB");
  assert.match(video_workflow.join(" "), /cannot download.*YouTube.*browser.*evaluate.*ask for footage/i);
  assert.match(video_workflow.join(" "), /launch offset.*liftDelay.*firePeriod/i);
  assert.match(shot_timing, /main #RRGGBB color/);
  assert.ok(styles.includes("willow"));
  const result = propose(item, { effect: example, expected_revision: "rev-1" });
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.after.metadata, { ...metadata, simulation3d: validateEffect(example) });
  assert.equal(itemScene(result.after).events.length, 2);
  for (const request of [
    { id: 17, available_ct: 0 }, { id: 17, shell_number: 1, segment_id: "first" },
    { id: 17, effect: example, description: "other" }, { id: 17, shell_number: 0 },
    { id: 17, block_index: -1 }, { id: 17, description: "  " },
  ]) assert.equal(visualInputSchema.safeParse(request).success, false);
});

test("estimated visuals use the item's description unless overridden and preserve row fields", () => {
  const generated = propose(item, {});
  assert.equal(generated.effect.style, "peony");
  assert.match(generated.warnings[0], /Estimated/);
  assert.equal(propose(item, { description: "Silver willow" }).effect.style, "willow");
  const retained = proposeVisual(generated.after, { id: item.id, description: "Silver willow" });
  assert.match(retained.blockers[0], /Custom visual retained/);
  assert.deepEqual(retained.after, generated.after);
  assert.equal(propose(generated.after, { replace_existing: true, description: "Silver willow" }).effect.style, "willow");
});

test("reports omitted top-level and nested fields even when the BYH editor sorts the blocks", () => {
  const { effect, warnings } = normalizeVisualEffect({
    ...timeline({ ...block("second", 2), multiFire: { count: 2, other: "ignored" } }, block("first")),
    available_ct: 42,
  });
  assert.equal(effect.timeline[0].id, "first");
  assert.equal(effect.timeline[1].multiFire.other, undefined);
  assert.equal(effect.available_ct, undefined);
  assert.match(warnings.join(" "), /multiFire.other/);
  assert.match(warnings.join(" "), /available_ct/);
  assert.throws(() => normalizeVisualEffect(timeline(block("a"), block("a"))), /unique/);
  assert.throws(() => normalizeVisualEffect(timeline(...Array(501).fill(block("a")))), /500/);
  assert.throws(() => normalizeVisualEffect({ extra: "é".repeat(270000) }), /512/);
});

test("a numbered preview preserves the pack default, siblings, descriptions, video and timing", () => {
  const { effect, after } = propose(pack, { shell_number: 4 });
  assert.equal(effect.style, "ring");
  const expected = structuredClone(pack.metadata);
  expected.pack_shell_data.shells[1].simulation3d = effect;
  assert.deepEqual(after.metadata, expected);
  const changed = propose(after, { shell_number: 4, description: "Red peony", replace_existing: true });
  assert.equal(changed.effect.style, "peony");
  const newDefault = propose(changed.after, { effect: timeline(block("default")), replace_existing: true });
  assert.deepEqual(newDefault.after.metadata.pack_shell_data, changed.after.metadata.pack_shell_data);
  assert.equal(newDefault.after.metadata.simulation3d.timeline[0].id, "default");
});

test("rejects out-of-scope requests and malformed metadata without a partial edit", () => {
  for (const [row, request] of [
    [item, { id: 19 }], [item, { segment_id: "missing" }], [item, { shell_number: 4 }],
    [pack, { shell_number: 5 }], [pack, { shell_number: 1 }], [pack, { shell_number: 4, segment_id: "a" }],
    [item, { effect: { version: 2, timeline: [] } }], [item, { block_index: 0 }],
    [item, { effect: timeline({ ...block("x"), colors: ["red"] }) }],
    ...["{oops", "null", [], { segments: [null] }].map(value => [{ ...item, metadata: value }, {}]),
  ]) {
    const result = proposeVisual(row, { id: row.id, ...request });
    assert.ok(result.blockers.length > 0);
    assert.deepEqual(result.after.metadata, result.after.metadata === row.metadata ? row.metadata : metadata);
  }
});

test("editing the middle section preserves neighboring blocks, cuts and whole-item time", () => {
  const request = { segment_id: "middle", replace_existing: true,
    effect: timeline(block("new", 0, "willow"), block("next", 1), block("third", 2)) };
  const result = propose(sectioned, request);
  const whole = result.after.metadata.simulation3d.timeline;
  assert.deepEqual(whole.map(b => b.at), [0, 3, 4, 5, 6]);
  assert.deepEqual(whole.map(b => b.id), ["a", "b", "c", "third", "d"]);
  assert.deepEqual(result.effect.timeline.map(b => b.at), [0, 1, 2]);
  const plain = ({ duration, color, ...s }) => s;
  assert.deepEqual(result.after.metadata.segments.map(plain), sectioned.metadata.segments.map(plain));
  assert.deepEqual(result.after.metadata.segments, saveSections(result.after).segments);
  assert.ok(result.after.metadata.segments.every(s => s.duration > 0 && s.color));
  for (const index of [0, 2]) {
    const segment = sectioned.metadata.segments[index];
    assert.deepEqual(savedEffect(result.after, segment), savedEffect(sectioned, segment));
  }
  const spill = proposeVisual(sectioned, { id: item.id, ...request, effect: timeline(block("x"), block("y", 4)) });
  assert.match(spill.blockers[0], /next section/);
  assert.deepEqual(spill.after, sectioned);
});

test("replace just one block within a section or at the end of a piece", () => {
  const request = { segment_id: "middle", block_index: 1, replace_existing: true, description: "Silver willow" };
  const edited = propose(sectioned, request);
  const blocks = edited.after.metadata.simulation3d.timeline;
  assert.equal(blocks[2].style, "willow");
  assert.equal(blocks[2].id, "c");
  assert.equal(blocks[2].at, 3);
  assert.deepEqual(blocks[1], sectioned.metadata.simulation3d.timeline[1]);
  const ending = propose(edited.after, { block_index: 3, replace_existing: true,
    effect: timeline(block("ignored", 0, "chrysanthemum")) });
  assert.deepEqual(ending.effect.timeline.slice(0, 3), blocks.slice(0, 3));
  assert.deepEqual(ending.effect.timeline[3], { ...blocks[3], style: "chrysanthemum" });
});

test("new section previews and whole-item imports with no IDs are deterministic", () => {
  const sections = { ...item, metadata: { segments: [
    { id: "a", duration: 2, name: "Blue ring" }, { id: "b", duration: 6, name: "Gold willow" },
  ] } };
  const standalone = propose(sections, { segment_id: "b" });
  assert.equal(standalone.effect.style, "willow");
  assert.deepEqual(standalone.after.metadata.segments[0], sections.metadata.segments[0]);
  const request = { effect: timeline(block(undefined), block(undefined, 2)) };
  const first = propose(sections, request);
  assert.deepEqual(first.after, propose(sections, request).after);
  assert.equal(new Set(first.after.metadata.segments.map(s => s.simulationRange.startId)).size, 2);
  // Two blocks for two sections leave nothing to guess. Three do.
  assert.equal(first.after.metadata.segmentsGuessed, undefined);
  const guess = propose(sections, { effect: timeline(block(undefined), block(undefined, 1), block(undefined, 2)) });
  assert.equal(guess.after.metadata.segmentsGuessed, true);
  assert.deepEqual(guess.after.metadata.segments.map(s => s.duration), [2, 6]);
  assert.match(guess.warnings.join(" "), /boundaries are a guess/);
});
