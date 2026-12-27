import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { inventoryStore } from "../src/data/sqlite/mcpInventory.js";
import { editedVersions, missesEdit } from "../src/data/sqlite/showEdits.js";
import { permits } from "../src/util/agent/permissions.js";
import { inventoryTool } from "../src/util/mcp/inventory/index.js";
import { decideReview, decideReviews, reviewInbox, reviewSummary } from "../src/util/mcp/inventory/reviews.js";

const pack = JSON.stringify({ pack_shell_data: { shells: [
  { number: 1, description: "Red peony", colors: ["#FF0000"] }, { number: 2, description: "Blue ring", colors: ["#0000FF"] },
] } });
const sections = JSON.stringify({ segments: [{ id: "s1", duration: 4 }, { id: "s2", duration: 6 }] });
const cakeCue = (id, startTime, zone, target, more) => ({ id, startTime, itemId: 1, zone, target, type: "CAKE_200G", name: "Red Cake",
  duration: 20, delay: 2, metaDelaySec: 0, ...more });

function fixture(t, cues, { config = null, receivers } = {}) {
  const db = new Database(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE inventory (id INTEGER PRIMARY KEY, name TEXT, type TEXT, duration REAL, fuse_delay REAL, lift_delay REAL,
      burn_rate REAL, available_ct INTEGER, metadata TEXT);
    CREATE TABLE inventoryFiringProfile (inventory_id INTEGER);
    CREATE TABLE DmxDeviceTypes (id TEXT, data TEXT);
    CREATE TABLE Receivers (id TEXT PRIMARY KEY, label TEXT, type TEXT, cues_data TEXT, enabled INTEGER, fixtures TEXT);
    CREATE TABLE Show (id INTEGER PRIMARY KEY, name TEXT, duration INTEGER, version TEXT, display_payload TEXT, audio_file TEXT,
      authorization_code TEXT, receiver_locations TEXT, receiver_labels TEXT, show_receivers TEXT, show_config TEXT,
      created_at TEXT, archived_at TEXT);
    CREATE TABLE racks (id INTEGER PRIMARY KEY AUTOINCREMENT, show_id INTEGER, name TEXT, x_rows INTEGER, x_spacing REAL,
      y_rows INTEGER, y_spacing REAL, cells TEXT, fuses TEXT, created_at TEXT);
  `);
  const item = db.prepare("INSERT INTO inventory VALUES (?,?,?,?,?,?,?,?,?)");
  item.run(1, "Red Cake", "CAKE_200G", 20, 2, null, null, 9, null);
  item.run(2, "Blue Cake", "CAKE_500G", 35, 5, null, null, 1, null);
  item.run(3, "Night Shells", "AERIAL_SHELL", null, 5, 2, null, 24, pack);
  item.run(4, "Day Shells", "AERIAL_SHELL", null, 4, 1, null, 24, pack);
  item.run(5, "Quick Fuse", "FUSE", null, null, null, 12, 0, null);
  item.run(6, "Sliced", "COMPOUND_CAKE", 10, 0, null, null, 2, sections);
  const receiver = db.prepare("INSERT INTO Receivers VALUES (?,?,'BKYD',?,1,?)");
  const count = n => JSON.stringify({ z: Array.from({ length: n }, (_, i) => i + 1) });
  for (const [id, n] of [["RX1", 16], ["RX2", 16], ["RX3", 16], ["RX4", 8]]) receiver.run(id, id, count(n), null);
  receiver.run("RX9", "Lights", "{}", "[]");
  db.prepare("INSERT INTO Show VALUES (7,'Test',100,'3.0',?,'AUDIO','SECRET',?,?,?,?,'2026-01-01',NULL)").run(JSON.stringify(cues),
    JSON.stringify({ RX1: { lat: 1, lng: 2 }, RX3: { x: 100, y: 100 } }), JSON.stringify({ RX1: "Left" }),
    JSON.stringify(receivers ?? [{ id: "RX1", kind: "native", cues: 16, label: "Left" }, { id: "RX2", kind: "native", cues: 16 }]), config);
  const store = inventoryStore(db);
  const context = args => inventoryTool(db, "show_edit_context", { show_id: 7, ...args });
  const propose = (...operations) => inventoryTool(db, "show_edit_propose", { show_id: 7, operations });
  const open = ({ change_id }) => reviewSummary(store, store.read(change_id), true);
  const decide = (page, action = "apply", options) => decideReview(db, page.change_id, { revision: page.revision, action, indices: [0] }, options);
  const show = () => {
    const row = db.prepare("SELECT * FROM Show WHERE id=7").get();
    return { ...row, cues: JSON.parse(row.display_payload), receivers: JSON.parse(row.show_receivers), locations: JSON.parse(row.receiver_locations) };
  };
  const racks = () => db.prepare("SELECT * FROM racks ORDER BY id").all().map(r => ({ ...r, cells: JSON.parse(r.cells), fuses: JSON.parse(r.fuses) }));
  const save = (...operations) => { const queued = propose(...operations); decide(open(queued)); return queued; };
  return { db, store, context, propose, open, decide, show, racks, save };
}

test("a receiver swap keeps cue numbers and takes over the place and label", t => {
  const { propose, open, decide, show } = fixture(t, [cakeCue(1, 10, "RX1", 3), cakeCue(2, 20, "RX2", 1)]);
  const before = show();
  const queued = propose({ op: "swap_receiver", from: "RX1", to: "RX3" });
  assert.deepEqual(show(), before);
  assert.doesNotMatch(JSON.stringify([queued, open(queued)]), /SECRET|AUDIO/);
  decide(open(queued));
  const after = show();
  assert.deepEqual(after.cues.map(c => [c.zone, c.target]), [["RX3", 3], ["RX2", 1]]);
  assert.deepEqual(after.receivers[0], { id: "RX3", kind: "native", cues: 16, label: "Left" });
  assert.deepEqual(after.locations, { RX3: { lat: 1, lng: 2 } });
  assert.deepEqual([after.audio_file, after.authorization_code], ["AUDIO", "SECRET"]);
});

test("a swap refuses a small, lighting or busy receiver", t => {
  const { propose } = fixture(t, [cakeCue(1, 10, "RX1", 12), cakeCue(2, 20, "RX2", 12)]);
  const swap = (to, mode) => propose({ op: "swap_receiver", from: "RX1", to, ...(mode && { mode }) });
  assert.throws(() => swap("RX4"), /has 8 cues, but RX1 uses cue 12/);
  assert.throws(() => swap("RX9"), /controls lights/);
  assert.throws(() => swap("RX2"), /both use RX2 cue 12/);
  assert.throws(() => swap("RX3", "exchange"), /not in this show/);
  assert.equal(swap("RX2", "exchange").items[0].show_edit.cues.changed, 2);
});

test("replacing an item keeps the effect time, position and added delay", t => {
  const { save, show, propose } = fixture(t, [
    cakeCue(1, 30, "RX1", 1, { delay: 3, metaDelaySec: 1, launchAngle: 5 }),
    cakeCue(2, 40, "RX1", 2, { delay: 4, metaDelaySec: undefined }),
    { id: 3, startTime: 50, zone: "RX1", target: 3, type: "GENERIC", name: "Old Mine", duration: 2, delay: 0 },
  ]);
  const { items: [{ warnings }] } = propose({ op: "replace_item", from: { item_id: 1 }, to: { item_id: 2 } });
  assert.match(warnings.join(" "), /use 2 of Blue Cake, but you have 1/);
  assert.match(warnings.join(" "), /longer on 2/);
  save({ op: "replace_item", from: { item_id: 1 }, to: { item_id: 2 } }, { op: "replace_item", from: { name: "old mine" }, to: { item_id: 1 } });
  const [one, two, three] = show().cues;
  assert.deepEqual([one.startTime, one.target, one.delay, one.metaDelaySec, one.launchAngle, one.duration, one.name], [30, 1, 6, 1, 5, 35, "Blue Cake"]);
  assert.deepEqual([two.delay, "metaDelaySec" in two], [7, false]); // 2 s of unrecorded extra survives.
  assert.deepEqual([three.itemId, three.type, three.delay, three.startTime], [1, "CAKE_200G", 2, 50]);
});

test("sections are never expanded into a whole piece by accident", t => {
  const cue = (id, segmentId) => ({ id, startTime: id, itemId: 6, segmentId, zone: "RX1", target: id, type: "COMPOUND_CAKE", name: "Sliced[1]", duration: 4, delay: 0 });
  const { propose } = fixture(t, [cue(1, "s1"), cue(2, "s2"), cakeCue(3, 9, "RX1", 3)]);
  assert.throws(() => propose({ op: "replace_item", from: { item_id: 6 }, to: { item_id: 1 } }), /section/);
  assert.equal(propose({ op: "replace_item", from: { item_id: 6 }, to: { item_id: 1 }, whole_piece_for_sections: true }).items[0].show_edit.cues.changed, 2);
  const back = propose({ op: "replace_item", from: { item_id: 1 }, to: { item_id: 6, segment_id: "s2" } });
  assert.deepEqual([back.items[0].show_edit.sample_changes[0].after.name, back.items[0].show_edit.sample_changes[0].after.duration_s], ["Sliced[2]", 6]);
});

test("bulk moves cover the whole show, honor locks and never pass zero", t => {
  const { propose, save, show } = fixture(t, [cakeCue(1, 5, "RX1", 1), cakeCue(2, 10, "RX1", 2, { locked: true }),
    { id: 3, startTime: 8, zone: "RX9", type: "DMX", name: "Look", duration: 1, dmx: {} }]);
  assert.throws(() => propose({ op: "shift_cues", where: { all: true }, by_s: -5.5 }), /before 0/);
  assert.throws(() => propose({ op: "shift_cues", where: {}, by_s: 1 }), /choose cues/);
  save({ op: "shift_cues", where: { all: true }, by_s: 2.5 });
  assert.deepEqual(show().cues.map(c => c.startTime), [7.5, 10, 10.5]);
  save({ op: "shift_cues", where: { from_s: 9 }, by_s: -1, include_locked: true });
  assert.deepEqual(show().cues.map(c => c.startTime), [7.5, 9, 9.5]);
});

test("adding, rewiring and removing cues finds free outputs", t => {
  const { save, propose, show } = fixture(t, [cakeCue(1, 5, "RX1", 1), cakeCue(2, 4, "RX1", 2)]);
  save({ op: "add_cues", cues: [{ item_id: 3, shell_number: 2, start_s: 30, receiver: "RX1" }, { name: "Flash", start_s: 31, receiver: "RX1" }] },
    { op: "assign_cues", where: { item_id: 1 }, receiver: "RX2", first_cue: 5 });
  const cues = show().cues;
  assert.deepEqual(cues.map(c => [c.id, c.zone, c.target]), [[1, "RX2", 6], [2, "RX2", 5], [3, "RX1", 3], [4, "RX1", 4]]);
  assert.deepEqual([cues[2].name, cues[2].delay, cues[2].duration, cues[2].shellNumber], ["Night Shells #2", 7, 1, 2]);
  save({ op: "remove_cues", where: { receivers: ["RX1"] } }, { op: "set_receiver", receiver: "RX1", remove: true });
  assert.deepEqual([show().cues.length, show().receivers.map(r => r.id)], [2, ["RX2"]]);
  assert.throws(() => propose({ op: "update_cues", where: { cue_ids: [1] }, set: { cue: 5 } }), /both use RX2 cue 5/);
  assert.throws(() => propose({ op: "update_cues", where: { cue_ids: [99] }, set: { name: "x" } }), /no cue 99/);
});

const build = [
  { op: "create_rack", name: "Main", columns: 4, rows: 2, x_spacing_in: 3, y_spacing_in: 3 },
  { op: "place_shells", rack: "Main", shells: [{ item_id: 3, shell_number: 1 }, { item_id: 3, shell_number: 2 }], repeat: true },
  { op: "add_fuse_lines", rack: "main", fuse_item_id: 5, lead_in_in: 6, along: "rows" },
  { op: "add_rack_cues", rack: "Main", cues: [{ cell: "2_0", start_s: 60, receiver: "RX1" }, { cell: "0_1", start_s: 70, receiver: "RX1" }] },
];

test("one proposal builds, loads, fuses and fires a rack", t => {
  const { propose, open, decide, show, racks, context } = fixture(t, [cakeCue(1, 5, "RX1", 1)]);
  const page = open(propose(...build));
  assert.deepEqual(racks(), []);
  const [{ after }] = page.items[0].show_edit.rack_changes;
  assert.deepEqual([after.cells.length, after.fuse_lines.map(l => l.burn_s)], [8, [9, 9]]);
  assert.deepEqual(page.items[0].show_edit.shells["3:1"].colors, ["#FF0000"]);
  decide(page);
  const [rack] = racks();
  assert.equal(rack.cells["3_1"].shellNumber, 2);
  const cue = show().cues[1];
  assert.equal(cue.rackId, rack.id);
  assert.match(cue.fireableItemId, new RegExp(`^rack_${rack.id}_fused_`));
  // 6 in of 12 s/ft lead-in, then the first shell's 5 s fuse and 2 s lift.
  assert.deepEqual([cue.delay, cue.duration, cue.target, cue.rackCells], [13, 9.5, 2, ["0_0", "1_0", "2_0", "3_0"]]);
  assert.equal(context().racks[0].rack_id, rack.id);
});

test("replacing a shell updates racks, fused lines and the cues that fire them", t => {
  const { save, show, racks, db } = fixture(t, []);
  save(...build);
  const line = { id: 9, startTime: 5, zone: "RX2", target: 1, type: "FUSED_AERIAL_LINE", name: "Line", spacing: 12, leadInInches: 0,
    fuse: { id: 5, type: "FUSE", burn_rate: 12 }, shells: [{ id: 3, fuse_delay: 5, lift_delay: 2 }, { id: 3, fuse_delay: 5, lift_delay: 2 }], duration: 19, delay: 7 };
  db.prepare("UPDATE Show SET display_payload=?").run(JSON.stringify([...show().cues, line]));
  save({ op: "replace_item", from: { item_id: 3 }, to: { item_id: 4 } });
  assert.ok(Object.values(racks()[0].cells).every(c => c.shellId === 4 && c.fuseId));
  const [one, , fused] = show().cues;
  assert.ok(one.fireableItem.cellData.every(c => c.shellId === 4));
  assert.deepEqual([one.delay, one.startTime], [11, 60]);
  assert.deepEqual([fused.shells.map(s => s.id), fused.delay, fused.duration], [[4, 4], 5, 17]);
});

test("rack mistakes are rejected before anything is queued", t => {
  const { propose, save, db } = fixture(t, []);
  const bad = (pattern, ...steps) => assert.throws(() => propose(...build.slice(0, 3), ...steps), pattern);
  bad(/no cell 4_0/, { op: "place_shells", rack: "Main", cells: ["4_0"], shells: [{ item_id: 3 }] });
  bad(/already hold shells/, { op: "place_shells", rack: "Main", cells: ["0_0"], shells: [{ item_id: 3 }] });
  bad(/no shell #9/, { op: "place_shells", rack: "Main", cells: ["0_0"], shells: [{ item_id: 3, shell_number: 9 }], replace: true });
  bad(/not an aerial shell/, { op: "place_shells", rack: "Main", cells: ["0_0"], shells: [{ item_id: 1 }], replace: true });
  bad(/already on a fuse line/, { op: "add_fuse_lines", rack: "Main", fuse_item_id: 5, lines: [["0_0", "0_1"]] });
  bad(/can't be direct/, { op: "place_shells", rack: "Main", cells: ["0_0"], shells: [{ item_id: 3, direct: true }], replace: true });
  bad(/would be cut off/, { op: "update_rack", rack: "Main", columns: 2 });
  bad(/both fire cell 0_0/, { op: "add_rack_cues", rack: "Main", cues: [{ cell: "0_0", start_s: 1, receiver: "RX1" }, { cell: "1_0", start_s: 2, receiver: "RX1" }] });
  assert.equal(db.prepare("SELECT count(*) FROM sqlite_master WHERE name='McpInventoryReview'").pluck().get(), 0);
  save(...build);
  assert.throws(() => propose({ op: "remove_rack", rack: "Main" }), /cues fire from Main/);
  assert.throws(() => propose({ op: "change_fuse_lines", rack: "Main", cells: ["0_0"], remove: true }), /no longer/);
  save({ op: "change_fuse_lines", rack: "Main", lead_in_in: 12 });
});

test("undo restores the show and racks only while nothing else changed", t => {
  const { save, show, racks, open, decide, db } = fixture(t, [cakeCue(1, 5, "RX1", 1)]);
  const before = show();
  const first = save(...build);
  assert.equal(open(first).items[0].can_undo, true);
  decide(open(first), "undo");
  const { version, ...restored } = show();
  assert.deepEqual({ ...restored, version: before.version }, { ...before });
  assert.deepEqual(racks(), []);
  assert.equal(open(first).items[0].status, "undone");
  const second = save({ op: "shift_cues", where: { all: true }, by_s: 1 });
  db.exec("UPDATE Show SET name='Renamed'");
  assert.equal(open(second).items[0].can_undo, undefined);
  assert.throws(() => decide(open(second), "undo"), /can't be undone/);
});

test("undo brings back a removed rack under its own id", t => {
  const { save, open, decide, racks } = fixture(t, []);
  save(...build.slice(0, 3));
  const before = racks();
  const removed = save({ op: "remove_rack", rack: "Main" });
  assert.deepEqual(racks(), []);
  decide(open(removed), "undo");
  assert.deepEqual(racks(), before);
});

test("stale proposals, loaded shows and older builder copies can't overwrite each other", t => {
  const { propose, open, decide, db, context, save } = fixture(t, [cakeCue(1, 5, "RX1", 1)]);
  const shift = { op: "shift_cues", where: { all: true }, by_s: 1 };
  const page = open(propose(shift));
  assert.throws(() => decide(page, "apply", { showLoaded: () => true }), /Unload it/);
  db.exec("UPDATE inventory SET available_ct=3 WHERE id=1");
  assert.equal(open(page).items[0].status, "pending");
  db.exec("UPDATE Show SET version='4'");
  assert.equal(open(page).items[0].status, "stale");
  const { revision } = context();
  save(shift);
  assert.throws(() => inventoryTool(db, "show_edit_propose", { show_id: 7, expected_revision: revision, operations: [shift] }), /changed/);
  assert.equal(editedVersions(db).get(7), 6);
  assert.deepEqual([4, 5, 6, 7].map(v => missesEdit(db, 7, v)), [true, true, false, false]);
  db.exec("UPDATE Show SET version='2'"); // An older library was restored.
  assert.equal(missesEdit(db, 7, 3), false);
});

test("a changed item makes a queued replacement stale", t => {
  const { propose, open, db } = fixture(t, [cakeCue(1, 5, "RX1", 1)]);
  const queued = propose({ op: "replace_item", from: { item_id: 1 }, to: { item_id: 2 } });
  db.exec("UPDATE inventory SET fuse_delay=9 WHERE id=2");
  assert.equal(open(queued).items[0].status, "stale");
});

test("manual sequences allow swaps but not timeline steps", t => {
  const config = JSON.stringify({ showType: "manual_sequence", steps: [{ id: "a" }] });
  const { propose } = fixture(t, [cakeCue(1, 0, "RX1", 1, { stepId: "a" })], { config });
  assert.throws(() => propose({ op: "shift_cues", where: { all: true }, by_s: 1 }), /manual sequence/);
  assert.equal(propose({ op: "swap_receiver", from: "RX1", to: "RX3" }).items[0].show_edit.cues.changed, 1);
});

test("editing saved shows is its own permission", () => {
  assert.equal(permits(["inventory", "shows", "drafts", "changes"], "show_edit_propose"), false);
  assert.equal(permits(["inventory", "showEdits"], "show_edit_propose"), true);
});

test("the pending list summarizes show changes and waits while a show is loaded", t => {
  const { db, store, propose, show } = fixture(t, [cakeCue(1, 10, "RX1", 3)]);
  propose({ op: "swap_receiver", from: "RX1", to: "RX3" });
  const [review] = reviewInbox(store);
  assert.deepEqual([review.items[0].target, review.items[0].detail], ["show:7", "1 cue changed"]);
  const body = { action: "apply", reviews: [{ id: review.id, revision: review.revision, indices: [0] }] };
  const blocked = decideReviews(db, body, { showLoaded: () => true });
  assert.deepEqual([blocked.done, blocked.failed[0].error], [0, "A show is loaded. Unload it before changing a saved show."]);
  assert.equal(show().cues[0].zone, "RX1");
  assert.equal(decideReviews(db, body).done, 1);
  assert.equal(show().cues[0].zone, "RX3");
});
