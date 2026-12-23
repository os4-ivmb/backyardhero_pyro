import test from "node:test";
import assert from "node:assert/strict";
import { buildLoadout, checklist, position, rowConnections } from "../src/util/loadout.js";
import { loadoutPdf } from "../src/util/loadoutPdf.js";
import { buildAppShow } from "../src/util/exportAppShow.js";

const inventory = [
  { id: "kit-a", name: "Stars", type: "AERIAL_SHELL", image: "private-photo",
    metadata: JSON.stringify({ pack_shell_data: { shells: [{ number: 7, description: "Gold" }] } }) },
  { id: 2, name: "Line", type: "FUSE", color: "#0acc88" },
  { id: 3, name: "Dawn", type: "COMPOUND_CAKE", metadata: { segments: [{ id: "a" }, { id: "b" }] } },
  { id: 4, name: "Comet", type: "COMET" },
];
const cells = { "0_0": { shellId: "kit-a", shellNumber: 7 }, "1_0": { shellId: "kit-a", shellNumber: 7 },
  "1_1": { shellId: "kit-a", shellNumber: 5 } };
const rack = { id: "rack-id", name: "North", x_rows: 2, y_rows: 2, x_spacing: 3, y_spacing: 4,
  cells, fuses: { run: { type: 2, leadIn: 1, cells: ["0_0", "1_0"] } } };
const cue = { type: "RACK_SHELLS", name: "North", rackId: rack.id, rackCells: ["0_0", "1_0"],
  zone: "RX1", target: 6, fireableItem: { fuseId: "run", type: "fused", cellData: Object.values(cells).slice(0, 2) } };
const show = { id: 77, name: "Practice", showReceivers: [{ id: "RX1", label: "Left", cues: 16 }],
  items: [cue, { ...cue }, { type: "AERIAL_SHELL", itemId: "kit-a", shellNumber: 7, multiple: 2, zone: "RX1", target: 6 },
    { type: "FUSED_LINE", name: "Line", zone: "RX1", target: 2, steps: [
      { type: "COMET", itemId: 4, multiple: 4 }, { type: "FUSED_SHELL_LINE", fusedShellLine: { shells: [{ id: "kit-a" }] } },
    ] }] };

test("mixed shell sources, duplicate cell references and shared receiver positions", () => {
  const before = JSON.stringify(show);
  const plan = buildLoadout(show, [rack], inventory);
  assert.deepEqual(plan.warnings, []);
  assert.equal(plan.racks[0].cells.length, 2);
  assert.equal(plan.racks[0].links.length, 1);
  assert.equal(plan.racks[0].links[0].length, "5.00 in");
  assert.deepEqual(plan.kits[0].shells, [{ number: 7, description: "Gold", qty: 4 }, { number: null, description: "", qty: 1 }]);
  assert.equal(plan.inventory.find(it => it.name === "Comet").qty, 4);
  assert.equal(plan.receivers[0].slots, 16);
  assert.deepEqual(plan.receivers[0].cues.map(c => [c.target, c.items.length]), [[2, 1], [6, 3]]);
  const tasks = checklist(plan);
  assert.deepEqual(tasks.stages.map(s => s.length), [3, 5, 2]);
  assert.equal(new Set(tasks.stages.flat()).size, 10);
  assert.equal(JSON.stringify(show), before);
});

test("sections use maximum piece count and manual sequences exclude skipped cues", () => {
  const item = { itemId: 3, type: "COMPOUND_CAKE", zone: "RX1", target: 1, stepId: "go" };
  const plan = buildLoadout({ showConfig: { showType: "manual_sequence", steps: [{ id: "go" }] },
    items: [{ ...item, segmentId: "a", multiple: 2 }, { ...item, segmentId: "b" }, item, cue] }, [], inventory);
  assert.equal(plan.inventory[0].qty, 3);
  assert.match(plan.inventory[0].detail, /Slice 2 into 2/);
  assert.equal(plan.racks.length, 0);
  assert.equal(plan.receivers[0].cues[0].items[0].segment, "Dawn:1");
});

test("offline file includes display information without photos or changes to the schedule", () => {
  const exported = buildAppShow(show, { inventory, racks: [rack] });
  assert.equal(exported.version, 1);
  assert.deepEqual(exported.cues.map(({ detail, ...c }) => c), buildAppShow(show).cues);
  assert.match(exported.cues[0].detail, /Line · 2 shells/);
  assert.ok(!JSON.stringify(exported).includes("private-photo"));
  assert.equal(exported.loadout.racks[0].links[0].target, 6);
  assert.equal(exported.loadout.kits[0].shells[0].description, "Gold");
  const missing = buildLoadout(show, [], inventory);
  assert.match(missing.warnings[0], /missing/);
  assert.equal(missing.racks[0].cells.length, 2);
});

test("print keeps a small rack and its links together and continues large groups on both paper sizes", () => {
  assert.equal(position("26_10"), "AA11");
  for (const format of ["a4", "letter"]) {
    const plan = buildLoadout(show, [rack], inventory);
    plan.inventory = Array.from({ length: 120 }, (_, i) => ({ name: "Unique " + i, qty: 1, detail: "detail" }));
    const pdf = loadoutPdf(show.name, plan, format);
    const pages = pdf.internal.pages.slice(1).map(page => page.join("\n"));
    assert.ok(pages.length >= 3);
    assert.ok(pages.some(page => page.includes("continued") && page.includes("Inventory")));
    const diagram = pages.find(page => page.includes("2 × 2"));
    assert.ok(diagram.includes("Stars #7") && diagram.includes("RX1:6 · Line · 5.00 in"));
    assert.ok(!diagram.includes("Fuses and cues"));
    assert.ok(pages[0].includes("Unique 45"));
    assert.equal(pages.join("").match(/Unique \d+/g).length, 120);
    const wide = loadoutPdf(show.name, { ...plan, racks: [{ ...plan.racks[0], rows: 32, cols: 16 }] }, format);
    const commands = wide.internal.pages.slice(1).map(page => page.join("\n"));
    assert.ok(commands.some(page => page.includes("Columns 13-16") && page.includes("(P)")));
    assert.equal(commands.join("").match(/\(32\)/g).length, 4);
    assert.ok(commands.every((page, i) => page.includes("Page " + (i + 1) + " of " + commands.length)));
  }
});

test("a reversed run across empty positions gets one inline label and one check", () => {
  const rack = { cols: 5, cells: ["0_0", "4_0", "4_1"].map(pos => ({ pos })),
    links: [{ positions: ["4_0", "0_0", "4_1"] }] };
  const spans = rowConnections(rack, 0);
  assert.equal(spans.length, 1);
  assert.deepEqual([spans[0].first, spans[0].last, spans[0].origin], [0, 4, true]);
  assert.equal(rowConnections(rack, 1)[0].origin, false);
  assert.equal(rowConnections(rack, 0, 0, 3)[0].origin, false);
});

test("lights are packed by type and set up by address, on screen, on paper and for helpers", () => {
  const type = { id: "acme/par", manufacturer: "Acme", model: "Par", kind: "par",
    mode: { name: "7-channel", channels: Array(7).fill({ name: "Red", does: "r", rest: 0 }), groups: [] } };
  const dmx = { ...show, showReceivers: [...show.showReceivers, { id: "RX12", kind: "dmx", label: "Lights", fixtures: [
    { id: "f2", name: "Right", address: 30, type }, { id: "f1", name: "Left", address: 1, type }] }] };
  const plan = buildLoadout(dmx, [rack], inventory);
  assert.deepEqual(plan.warnings, []);
  const row = plan.inventory.find(r => r.name === "Acme Par");
  assert.deepEqual([row.qty, row.detail], [2, "Light · Par"]);
  assert.deepEqual(plan.receivers[1].lights, [
    { name: "Left", address: 1, detail: "Acme Par · Mode 7-channel · Channels 1 to 7" },
    { name: "Right", address: 30, detail: "Acme Par · Mode 7-channel · Channels 30 to 36" }]);
  assert.deepEqual(checklist(plan).receivers, [["c0/0", "c0/1"], ["d1/0", "d1/1"]]);
  const paper = loadoutPdf(dmx.name, plan).internal.pages.slice(1).map(page => page.join("\n")).join("\n");
  assert.ok(paper.includes("Address 30") && paper.includes("Left"));
  // The phone file keeps firing cues only.
  assert.deepEqual(buildAppShow(dmx).cues, buildAppShow(show).cues);
});
