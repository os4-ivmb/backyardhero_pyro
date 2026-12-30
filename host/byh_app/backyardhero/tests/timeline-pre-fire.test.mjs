import test from "node:test";
import assert from "node:assert/strict";
import { cueFireTime, formatFireClock, formatShowClock, preFireTiming } from "../src/util/showInventoryTiming.js";

const shell = { id: "pack", type: "AERIAL_SHELL", fuse_delay: 5, lift_delay: 1.5 };
const wire = { id: 3, type: "FUSE", burn_rate: 2 };
const inventory = { pack: shell, 3: wire };

function check(cue, parts, inventoryById) {
  assert.deepEqual(preFireTiming(cue, inventoryById), {
    delay: Number(cue.delay),
    parts: parts.map(([kind, seconds]) => ({ kind, seconds })),
  });
}

test("no pre-fire without a positive saved delay, even with inventory timing", () => {
  for (const delay of [undefined, null, "", "bad", Infinity, 0, -1]) {
    assert.equal(preFireTiming({ ...shell, delay }), null);
  }
});

test("the firing clock follows the placed effect, including before show start", () => {
  const cue = { startTime: "10", delay: "6.5" };
  assert.equal(cueFireTime(cue), 3.5);
  assert.equal(formatShowClock(cueFireTime({ ...cue, startTime: 5 })), "-0:01.50");
  assert.equal(cueFireTime({ startTime: 0.3, delay: 0.1 + 0.2 }), 0);
  assert.equal(formatShowClock(59.999), "1:00.00");
  assert.equal(formatFireClock(59.999), "0:59.999");
  assert.equal(formatFireClock(-0.001), "-0:00.001");
});

test("aerials run from additional delay through fuse to lift", () => {
  const cue = { ...shell, startTime: 2, delay: "6.75", metaDelaySec: "0.25" };
  check(cue, [["extra", 0.25], ["fuse", 5], ["lift", 1.5]]);
  check({ ...cue, noFuseDelay: true, delay: 1.75 }, [["extra", 0.25], ["lift", 1.5]]);
});

test("single shots use lift while cakes only use fuse", () => {
  check({ type: "COMET", lift_delay: "0.8", delay: 0.8 }, [["lift", 0.8]]);
  check({ type: "CAKE_500G", fuseDelay: 2, lift_delay: 1, delay: 2 }, [["fuse", 2]]);
});

test("generic cues store extra delay as the total, imports can have fixed fire times", () => {
  const generic = { type: "GENERIC", delay: 3 };
  check(generic, [["extra", 3]]);
  check({ ...generic, importSource: "finale3d" }, [["unknown", 3]]);
  check({ ...shell, importSource: "finale3d", delay: 8 }, [["unknown", 8]]);
});

test("stale or missing inventory preserves the saved total and only known padding", () => {
  const saved = { type: shell.type, itemId: shell.id, metaDelaySec: 0.5, delay: 7 };
  const changed = { pack: { ...shell, fuse_delay: 4 } };
  check(saved, [["extra", 0.5], ["unknown", 6.5]]);
  check(saved, [["extra", 0.5], ["unknown", 6.5]], changed);
  check({ ...saved, ...shell }, [["extra", 0.5], ["fuse", 5], ["lift", 1.5]], changed);
  check({ ...saved, metaDelaySec: undefined, delay: 8 }, [["unknown", 8]], inventory);
});

test("millisecond rounding keeps the saved delay and a matching breakdown", () => {
  check({ ...shell, lift_delay: 1.4563, delay: 6.456 }, [["fuse", 5], ["lift", 1.4563]]);
});

test("a fused item line counts the first authored gap, excluding subsequent steps", () => {
  const line = { type: "FUSED_LINE", delay: 2.5, metaDelaySec: 0.5,
    steps: [{ fuseDelay: 2, fuse_delay: 5 }, { fuseDelay: 4 }] };
  check(line, [["extra", 0.5], ["fuse", 2]]);
  check({ ...line, firstStepFuseDelay: 1, delay: 1.5 }, [["extra", 0.5], ["fuse", 1]]);
});

test("fused shells and racks add the wire lead-in to the first shell's fuse", () => {
  const parts = [["fuse", 6], ["lift", 1.5]];
  for (const type of ["FUSED_AERIAL_LINE", "FUSED_SHELL_LINE"]) {
    check({ type, delay: 7.5, leadInInches: 6, fuse: wire, spacing: 12,
      shells: [shell, { ...shell, lift_delay: 3 }] }, parts);
  }
  const rack = { type: "RACK_SHELLS", delay: 7.5, fireableItem: {
    type: "fused", fuse: { type: "3", leadIn: 6 }, cells: ["0_0", "1_0"],
    cellData: [{ shellId: "pack" }, { shellId: "pack" }],
  } };
  check(rack, parts, inventory);
  check(rack, [["unknown", 7.5]], { pack: shell });
});

test("single rack cells respect direct ignition in either saved cell format", () => {
  const cell = { shellId: "pack", direct: true };
  for (const cellData of [cell, [cell]]) {
    check({ type: "RACK_SHELLS", delay: 1.5, fireableItem: { type: "single", cellData } },
      [["lift", 1.5]], inventory);
  }
});
