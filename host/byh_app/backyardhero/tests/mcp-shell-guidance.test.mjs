import test from "node:test";
import assert from "node:assert/strict";
import { inventoryToolDefinitions } from "../src/util/mcp/inventory/index.js";
import { proposeShellPack } from "../src/util/mcp/inventory/shellPack.js";

const { inputSchema } = inventoryToolDefinitions().find(tool => tool.name === "shell_pack_propose");
const { fuse_delay, lift_delay, shells } = inputSchema.properties;

test("the published schema distinguishes a proposed fuse assumption from a video estimate", () => {
  assert.match(fuse_delay.description, /new pack.*5 seconds.*assumption/i);
  assert.match(lift_delay.description, /video.*exact product.*average.*launch-to-burst/i);
  assert.match(lift_delay.description, /sample count.*uncertainty/i);
  assert.equal(fuse_delay.default, undefined);
  assert.equal(lift_delay.default, undefined);
});

test("the published shell fields explain how to map Quick Add evidence to numbered visuals", () => {
  const row = shells.items.properties;
  assert.match(shells.description, /numbered descriptions.*box photos/i);
  assert.match(row.number.description, /printed.*never.*video/i);
  assert.match(row.description.description, /without its number/i);
  assert.match(row.colors.description, /#RRGGBB/);
  assert.match(row.effects.description, /BROCADE_CROWN/);
  assert.match(row.simulation3d.description, /visual_schema/);
});

test("a numbered description update keeps both existing delays, including zero", () => {
  const existing = {
    id: 1, type: "AERIAL_SHELL", name: "Night Garden", fuse_delay: 0, lift_delay: 1.3,
    metadata: { pack_shell_data: { shells: [{ number: 1 }, { number: 2 }] } },
  };
  const row = {
    number: 2, description: "Gold brocade crown to silver strobe",
    colors: ["#FFD700", "#C0C0C0"], effects: ["BROCADE_CROWN", "STROBE"],
  };
  const { after } = proposeShellPack(existing, { operation: "update", id: 1, shells: [row] });
  assert.equal(after.fuse_delay, 0);
  assert.equal(after.lift_delay, 1.3);
  assert.deepEqual(after.metadata.pack_shell_data.shells[1], row);
});
