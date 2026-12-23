import test from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { proposeShellPack, shellPackSchema } from "../src/util/mcp/inventory/shellPack.js";
import { effectFor } from "../src/util/simulation/scene.js";

function label(number, description, style, ...colors) {
  return {
    number, description, colors, effects: [style.toUpperCase()],
    simulation3d: { version: 2, timeline: [{ id: "s" + number, at: 0, style, colors }] },
  };
}

const box = {
  operation: "create", name: "Night Garden", type: "AERIAL_SHELL", pack_size: 12, mode: "review",
  shells: [
    label(1, "Gold brocade", "brocade", "#FFBC4B"),
    label(4, "Blue and pink ring", "ring", "#55A1FF", "#FF6BBC"),
    label(9, "Red peony", "peony", "#FF4154"),
  ],
};

const update = { operation: "update", id: 13, expected_revision: "r1" };
function storedPack() {
  const { after } = proposeShellPack(null, { ...box, fuse_delay: 0, lift_delay: 2.1 });
  return {
    ...after, id: 13, source: "imported", available_ct: 2, unit_cost: 19, image: "/images/local",
    metadata: {
      pyroLibraryId: "item-1", simulation3d: box.shells[2].simulation3d,
      pack_shell_data: { ...after.metadata.pack_shell_data, extra: "preserve" },
    },
  };
}

test("MCP pack schema exposes a strict JSON object, including strict numbered rows", () => {
  const schema = z.toJSONSchema(shellPackSchema, { io: "input" });
  assert.equal(schema.type, "object");
  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.properties.shells.items.additionalProperties, false);
  assert.equal(shellPackSchema.safeParse(box).success, true);
  for (const input of [
    { ...box, available_ct: 12 }, { ...box, type: "GENERIC" }, { ...box, mode: "apply" },
    { ...box, shells: [{ number: 1, quantity: 2 }] }, { ...box, fuse_delay: -1 },
  ]) assert.equal(shellPackSchema.safeParse(input).success, false);
});

test("three identified shells in a twelve-pack preserve gaps with no implied stock or delays", () => {
  const proposal = proposeShellPack(null, box);
  const { before, after, blockers, unresolved } = proposal;
  assert.equal(before, null);
  assert.equal(after.available_ct, 0);
  assert.equal(after.fuse_delay, null);
  assert.equal(after.lift_delay, null);
  assert.match(blockers.join(" "), /fuse delay.*lift delay/i);
  assert.deepEqual(unresolved, [2, 3, 5, 6, 7, 8, 10, 11, 12]);
  const rows = after.metadata.pack_shell_data.shells;
  assert.deepEqual(rows.map(s => s.number), Array.from({ length: 12 }, (_, i) => i + 1));
  assert.deepEqual(rows[1], { number: 2, description: "", colors: [], effects: [] });
  assert.equal(effectFor({ itemId: 13, shellNumber: 4 }, { 13: after }).timeline[0].style, "ring");
  assert.deepEqual(proposeShellPack(null, { ...box, fuse_delay: 0, lift_delay: 0 }).blockers, []);
});

test("merge a second photo and a color edit by number while preserving other fields", () => {
  const existing = storedPack();
  const raw = { ...existing, metadata: JSON.stringify(existing.metadata) };
  const edits = [{ number: 6, description: "Green palm", source: "Box photo 2" }, { number: 4, colors: ["#123abc"] }];
  const { before, after, evidence, unresolved, blockers } = proposeShellPack(raw, { ...update, shells: edits });
  assert.deepEqual(before, raw);
  assert.deepEqual(evidence, [{ number: 6, source: "Box photo 2" }]);
  assert.deepEqual(unresolved, [2, 3, 5, 7, 8, 10, 11, 12]);
  assert.deepEqual(blockers, []);
  const expected = structuredClone(existing);
  expected.metadata.pack_shell_data.shells[5].description = "Green palm";
  expected.metadata.pack_shell_data.shells[3].colors = ["#123abc"];
  assert.deepEqual(after, expected);
  assert.deepEqual(raw, { ...existing, metadata: JSON.stringify(existing.metadata) });
});

test("preserve custom visuals by default and validate explicit replacements with BYH", () => {
  const existing = storedPack();
  const original = structuredClone(existing);
  const replacement = { number: 4, simulation3d: box.shells[0].simulation3d };
  const kept = proposeShellPack(existing, { ...update, shells: [replacement] });
  assert.deepEqual(kept.after, existing);
  assert.match(kept.warnings.join(" "), /#4.*replace_existing/);
  const changed = proposeShellPack(existing, { ...update, shells: [{ ...replacement, replace_existing: true }] });
  assert.equal(changed.after.metadata.pack_shell_data.shells[3].simulation3d.timeline[0].style, "brocade");
  assert.deepEqual(existing, original);
  assert.throws(() => proposeShellPack(existing, {
    ...update, shells: [{ number: 4, replace_existing: true, simulation3d: { version: 2, timeline: [] } }],
  }), /shell #4/i);
  assert.throws(() => proposeShellPack(existing, { ...update, shells: [{ number: 4, replace_existing: true }] }), /simulation3d/);
});

test("reject ambiguous numbers and never silently truncate a pack", () => {
  for (const [fields, error] of [
    [{ pack_size: undefined }, /pack_size/], [{ pack_size: 25 }, /pack_size/],
    [{ shells: [{ number: 6 }, { number: 6 }] }, /duplicate shell #6/i],
    [{ shells: [{ number: 13 }] }, /#13.*1 to 12/],
    ...[0, null, 1.5, "04", 25].map(number => [{ shells: [{ number }] }, /number/]),
  ]) assert.throws(() => proposeShellPack(null, { ...box, ...fields }), error);
  const existing = storedPack();
  const patch = { ...update, shells: [{ number: 6, description: "Blue" }] };
  assert.throws(() => proposeShellPack(existing, { ...patch, pack_size: 11 }), /shrink/);
  const grown = proposeShellPack(existing, { ...patch, pack_size: 24 });
  assert.equal(grown.after.metadata.pack_shell_data.shells.length, 24);
  assert.equal(grown.unresolved.at(-1), 24);
  assert.equal(grown.after.available_ct, 2);
});

test("reject mismatched targets and unreadable or ambiguous stored rows", () => {
  const existing = storedPack();
  const patch = { ...update, shells: [{ number: 2, description: "Blue" }] };
  for (const target of [null, { ...existing, id: 77 }, { ...existing, type: "MINE" }]) {
    assert.throws(() => proposeShellPack(target, patch), /ID/);
  }
  assert.throws(() => proposeShellPack(existing, box), /update/);
  for (const metadata of ["{bad", "[]", { pack_shell_data: { shells: [{ number: 7 }, { number: 7 }] } }]) {
    assert.throws(() => proposeShellPack({ ...existing, metadata }, patch), /metadata|duplicate/i);
  }
});
