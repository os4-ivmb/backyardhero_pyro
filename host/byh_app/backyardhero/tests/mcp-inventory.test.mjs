import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { INVENTORY_TOOLS } from "../../../mcp/inventory-tools.mjs";
import { handle } from "../../../mcp/byh-mcp.mjs";
import { inventoryStore } from "../src/data/sqlite/mcpInventory.js";
import { inventoryTool, inventoryToolDefinitions } from "../src/util/mcp/inventory/index.js";
import { decideReview, reviewSummary } from "../src/util/mcp/inventory/reviews.js";
import { localInventoryRequest } from "../src/util/mcp/inventory/local.js";
import { revision } from "../src/util/mcp/inventory/read.js";
import { itemDetails, searchInventory } from "../src/util/agent/library.js";
import { visualSchema } from "../src/util/mcp/inventory/visual.js";
import { itemScene } from "../src/util/simulation/itemScene.js";
import { watchChanges } from "../src/util/agent/notifications.js";
import { changedViews } from "../src/util/agent/live.js";

const sample = {
  operation: "create", name: "Night Garden", pack_size: 12,
  shells: [{ number: 4, description: "Blue ring", colors: ["#55A1FF"], source: "Photo 2" },
    { number: 9, description: "Red peony", colors: ["#FF0000"] }],
};

function fixture(t) {
  const db = new Database(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE inventory (id INTEGER PRIMARY KEY, type TEXT, name TEXT, duration REAL,
      available_ct INTEGER DEFAULT 0, source TEXT, metadata TEXT, fuse_delay REAL, lift_delay REAL, image TEXT,
      color TEXT, youtube_link TEXT, youtube_link_start_sec INTEGER);
    CREATE TABLE DmxDeviceTypes (id TEXT PRIMARY KEY, manufacturer TEXT, model TEXT, kind TEXT, data TEXT, updated_at TEXT);
    CREATE TABLE Show (id INTEGER PRIMARY KEY, display_payload TEXT);
    CREATE TABLE racks (id INTEGER PRIMARY KEY, show_id INTEGER, cells TEXT);
    INSERT INTO inventory (name,type,available_ct,metadata,image,duration) VALUES
      ('Orchard Lights','CAKE_500G',5,'{"library":{"receipt":"KEEP_PRIVATE"}}','original.png',7),
      ('Another cake','CAKE_200G',4,'{}',NULL,8);
  `);
  const store = inventoryStore(db);
  const call = (name, args, client) => inventoryTool(db, name, args, client);
  const open = ({ change_id }) => reviewSummary(store, store.read(change_id), true);
  const decide = (page, action = "apply", params = { indices: [0] }) =>
    decideReview(db, page.change_id, { revision: page.revision, action, ...params });
  return { db, call, open, decide, store };
}

test("the dependency-free MCP helper publishes the current inventory schemas and no approval tool", async () => {
  assert.deepEqual(INVENTORY_TOOLS, inventoryToolDefinitions());
  const { result } = await handle({ id: 0, method: "tools/list" });
  for (const tool of INVENTORY_TOOLS) assert.ok(result.tools.includes(tool));
  assert.ok(!result.tools.some(t => /apply|approve|decide|decline/.test(t.name)));
  const reply = await handle({ id: 1, method: "tools/call", params: { name: "inventory_approve" } });
  assert.equal(reply.error.code, -32602);
});

test("the helper and browser use distinct local request checks", () => {
  const host = "127.0.0.1:1776";
  const req = { method: "POST", socket: { remoteAddress: "127.0.0.1" },
    headers: { host, "content-type": "application/json" } };
  assert.equal(localInventoryRequest(req), true);
  assert.equal(localInventoryRequest(req, true), false);
  req.headers["x-byh-inventory-review"] = "1";
  req.headers.origin = "https://example.org";
  assert.equal(localInventoryRequest(req, true), false);
  req.headers.origin = "http://" + host;
  assert.equal(localInventoryRequest(req, true), true);
  assert.equal(localInventoryRequest(req), false);
  req.socket.remoteAddress = "192.168.1.2";
  assert.equal(localInventoryRequest(req, true), false);
  req.socket.remoteAddress = "::1";
  req.headers.host = "localhost.example.org";
  req.headers.origin = "http://" + req.headers.host;
  assert.equal(localInventoryRequest(req, true), false);
});

test("publish only committed changes, ignoring previews, duplicates, reads and rolled-back batches", t => {
  const { db, call, open, decide, store } = fixture(t);
  const seen = [];
  let last;
  t.after(watchChanges(snapshot => {
    if (last) seen.push([db.inTransaction, changedViews(last, snapshot)]);
    last = snapshot;
  }));
  call("visual_preview", { id: 1 });
  const batch = { changes: [{ id: 1 }, { id: 2 }] };
  const draft = open(call("visual_propose", batch));
  call("visual_propose", batch);
  call("change_status", { change_id: draft.change_id });
  assert.equal(store.pending()[0].count, 2);
  assert.ok(store.pending()[0].expires > Date.now());
  db.exec("UPDATE inventory SET available_ct=3 WHERE id=2");
  assert.throws(() => decide(draft, "apply", { indices: [0, 1] }), /changed/);
  assert.deepEqual(seen, [[false, ["reviews"]]]);
  const partial = decide(draft);
  assert.equal(store.pending()[0].count, 1);
  decide(partial, "decline", { indices: [1] });
  assert.deepEqual(store.pending(), []);
  assert.deepEqual(seen.slice(1), [[false, ["reviews", "inventory"]], [false, ["reviews"]]]);
});

test("manual → draft with missing rest → correction → local type, with stale and duplicate protections", t => {
  const { call, open, decide, store } = fixture(t);
  const events = [];
  t.after(watchChanges(version => events.push(version)));
  const manual = { manufacturer: "Acme", model: "Lamp", kind: "dimmer", manual: "Acme v2",
    modes: [{ name: "1CH", page: 7, channels: [{ name: "Master", does: "dimmer" }] }] };
  const queued = call("dmx_propose", manual);
  assert.equal(queued.change_id, call("dmx_propose", manual).change_id);
  assert.equal(store.pending().length, 1);
  assert.equal(store.types().length, 0);
  assert.throws(() => call("change_status", { change_id: queued.change_id }, "other"), /not found/);
  const draft = open(queued);
  assert.equal(draft.items[0].after.modes[0].channels[0].rest, null);
  assert.throws(() => decide(draft), /resting/);
  const revised = decide(draft, "edit_rest", { channel: 1, mode: "1CH", rest: 0 });
  assert.throws(() => decide(draft), /changed/);
  const applied = decide(revised);
  assert.deepEqual(changedViews(events.at(-2), events.at(-1)), ["reviews", "dmx"]);
  assert.equal(applied.items[0].record_id, "acme/lamp");
  assert.throws(() => decide(revised), /changed/);
  assert.throws(() => call("dmx_propose", manual), /already exists/);
  assert.equal(store.pending().length, 0);
  const [type] = call("dmx_search", { id: "acme/lamp" }).items;
  assert.equal(type.modes[0].channels[0].rest, 0);
  assert.equal(type.revision, revision(store.types()[0]));
  assert.equal(call("change_status", { change_id: queued.change_id }).items[0].status, "applied");
  // The agent hears how BYH will draw the light, then corrects only that.
  assert.match(queued.items[0].guidance.join(" "), /1CH will show in the 3D preview as Light output \(wash 45°, lit by Light output\)/);
  const looks = call("dmx_propose", { manufacturer: "Acme", model: "Lamp", kind: "dimmer", id: type.id,
    expected_revision: type.revision, modes: [{ name: "1CH", preview_parts: [
      { name: "Bulb", pattern: "spot", angle: 20, level: "Light output" }] }] });
  assert.equal(looks.items[0].guidance, undefined);
  assert.throws(() => decide(open(looks), "edit_rest", { channel: 1, mode: "1CH", rest: 0 }), /Only an unknown/);
  decide(open(looks));
  const [drawn] = store.types();
  assert.deepEqual(drawn.modes[0].sources.map(s => [s.name, s.pattern, s.angle]), [["Bulb", "spot", 20]]);
  assert.deepEqual(drawn.modes[0].channels, type.modes[0].channels);
});

test("pack research prompts reach the caller while the review keeps evidence separate from saved inventory", t => {
  const { call, open, decide, store } = fixture(t);
  const incomplete = call("shell_pack_propose", sample);
  const guidance = incomplete.items[0].guidance.join(" ");
  assert.match(guidance, /5 seconds.*average.*box photos.*colors.*4, 9/i);
  assert.equal(open(incomplete).items[0].guidance, undefined);
  decide(open(incomplete), "decline");
  const video = { youtube_id: "abcdefghijk", start_s: 8, source: "Review-only source detail" };
  const draft = open(call("shell_pack_propose", { ...sample, video, fuse_delay: 5, lift_delay: 1.7,
    timing_notes: "Sample estimate. Fuse delay assumed." }));
  assert.deepEqual(draft.items[0].video, video);
  assert.match(draft.items[0].warnings.join(" "), /Fuse delay assumed/);
  const id = decide(draft).items[0].record_id;
  const row = store.item(id);
  assert.doesNotMatch(JSON.stringify(row), /Review-only|Sample estimate/);
  assert.deepEqual(itemDetails([row], [], [id]).items[0].video,
    { youtube_id: video.youtube_id, start_s: 8, offset_s: 0 });
  const update = open(call("shell_pack_propose", { operation: "update", id, video: { youtube_id: "12345678901" }, shells: [] }));
  decide(update);
  assert.equal(store.item(id).youtube_link, row.youtube_link);
});

test("partial pack → corrections → zero stock, independent numbered matches, preserved references", t => {
  const { db, call, open, decide, store } = fixture(t);
  const draft = open(call("shell_pack_propose", sample));
  assert.equal(draft.items[0].unresolved.length, 10);
  assert.deepEqual(draft.items[0].evidence, [{ number: 4, source: "Photo 2" }]);
  assert.throws(() => decide(draft), /delay/);
  const revised = decide(draft, "edit_pack", { patch: { fuse_delay: 0, lift_delay: 1,
    shells: [{ number: 1, description: "White brocade" }] } });
  assert.equal(revised.items[0].unresolved.length, 9);
  const id = decide(revised).items[0].record_id;
  const row = store.item(id);
  assert.equal(row.available_ct, 0);
  assert.equal(JSON.parse(row.metadata).pack_shell_data.shells[3].description, "Blue ring");
  const query = { min_on_hand: 0, limit: 10, offset: 0 };
  const search = q => searchInventory([row], [], { ...query, query: q });
  assert.deepEqual(search("blue ring").items[0].matching_shell_numbers, [4]);
  assert.equal(search("blue peony").total, 0);
  assert.equal(itemDetails([row], [], [id]).items[0].shells[3].available, null);
  assert.ok(call("shell_pack_propose", sample).items[0].blockers.some(m => m.includes("already uses")));
  db.prepare("INSERT INTO Show VALUES (1,?)").run(JSON.stringify([{ itemId: id, shellNumber: 4 }]));
  db.prepare("INSERT INTO racks VALUES (2,1,?)").run(JSON.stringify({ a: { shellId: id, shellNumber: null } }));
  const request = { operation: "update", id, shells: [{ number: 9, description: "Red peony" }] };
  const update = call("shell_pack_propose", request);
  assert.deepEqual(update.items[0].references, { show_ids: [1], rack_ids: [2] });
  assert.equal(decide(open(update), "decline").items[0].status, "declined");
  assert.deepEqual(store.item(id), row);
});

test("visual previews render in BYH, omit private fields and have no approval path", t => {
  const { call, open, decide, store } = fixture(t);
  const original = store.item(1);
  const queued = call("visual_preview", { id: 1, effect: visualSchema().example });
  const page = open(queued);
  assert.doesNotMatch(JSON.stringify([queued, page]), /KEEP_PRIVATE|original.png/);
  assert.equal(itemScene(page.items[0].after).events.length, 2);
  assert.throws(() => decide(page), /pending/);
  assert.deepEqual(store.item(1), original);
  assert.deepEqual(store.pending(), []);
  assert.throws(() => call("visual_propose", { changes: [{ id: 1, expected_revision: "old" }] }), /changed/);
});

test("stale visual in a batch rolls back the whole selection and still allows individual approval", t => {
  const { db, call, open, decide, store } = fixture(t);
  const original = store.item(1);
  const queued = call("visual_propose", { changes: [{ id: 1, effect: visualSchema().example }, { id: 2 }] });
  const draft = open(queued);
  db.prepare("UPDATE inventory SET available_ct=3 WHERE id=2").run();
  assert.throws(() => decide(draft, "apply", { indices: [0, 1] }), /changed/);
  assert.deepEqual(store.item(1), original);
  assert.equal(open(queued).items[1].status, "stale");
  const updated = decide(draft);
  assert.equal(updated.items[0].status, "applied");
  assert.equal(store.item(1).available_ct, 5);
  assert.equal(store.item(1).image, original.image);
  assert.equal(JSON.parse(store.item(1).metadata).library.receipt, "KEEP_PRIVATE");
  assert.equal(store.item(2).available_ct, 3);
  assert.equal(store.pending()[0].count, 1);
  const preview = call("visual_preview", { id: 1 });
  assert.deepEqual(preview.items[0].blockers, []);
  assert.equal(preview.items[0].effect.timeline[1].style, "willow");
  assert.equal(searchInventory([...store.list()], [], { missing_visual: true, offset: 0, limit: 5 }).items[0].item_id, 2);
  assert.throws(() => decide(updated, "apply", { indices: [1], after: { available_ct: 9 } }), /Invalid/);
  decide(updated, "decline", { indices: [1] });
  db.exec("UPDATE McpInventoryReview SET expires=0");
  assert.throws(() => open(queued), /expired/);
});

test("multiple numbered previews on one pack form one change and preserve sibling visuals", t => {
  const { call, open, decide, store } = fixture(t);
  const pack = call("shell_pack_propose", { ...sample, fuse_delay: 0, lift_delay: 1 });
  const id = decide(open(pack)).items[0].record_id;
  const draft = call("visual_propose", { changes: [{ id, shell_number: 4 }, { id, shell_number: 9 }] });
  assert.equal(draft.items.length, 1);
  decide(open(draft));
  const shells = JSON.parse(store.item(id).metadata).pack_shell_data.shells;
  assert.equal(shells[3].simulation3d.style, "ring");
  assert.equal(shells[8].simulation3d.style, "peony");
  assert.equal(shells[0].simulation3d, undefined);
  const overwrite = call("visual_propose", { changes: [{ id, shell_number: 4, description: "purple" }] });
  assert.throws(() => decide(open(overwrite)), /Custom visual/);
});
