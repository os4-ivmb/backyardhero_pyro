import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { inventoryStore } from "../src/data/sqlite/mcpInventory.js";
import { batchBody, batchPlan, competing, inboxRows } from "../src/util/agent/inbox.js";
import { changedViews } from "../src/util/agent/live.js";
import { watchChanges } from "../src/util/agent/notifications.js";
import { inventoryTool } from "../src/util/mcp/inventory/index.js";
import { decideReviews, reviewInbox } from "../src/util/mcp/inventory/reviews.js";
import { visualSchema } from "../src/util/mcp/inventory/visual.js";

const lamp = { manufacturer: "Acme", model: "Lamp", kind: "dimmer", manual: "Acme v2",
  modes: [{ name: "1CH", page: 7, channels: [{ name: "Master", does: "dimmer" }] }] };

function fixture(t) {
  const db = new Database(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE inventory (id INTEGER PRIMARY KEY, type TEXT, name TEXT, duration REAL,
      available_ct INTEGER DEFAULT 0, unit_cost REAL, source TEXT, metadata TEXT, fuse_delay REAL, lift_delay REAL, image TEXT,
      color TEXT, youtube_link TEXT, youtube_link_start_sec INTEGER);
    CREATE TABLE DmxDeviceTypes (id TEXT PRIMARY KEY, manufacturer TEXT, model TEXT, kind TEXT, data TEXT, updated_at TEXT);
    CREATE TABLE Show (id INTEGER PRIMARY KEY, display_payload TEXT);
    CREATE TABLE racks (id INTEGER PRIMARY KEY, show_id INTEGER, cells TEXT);
    INSERT INTO inventory (name,type,available_ct,unit_cost,metadata,duration) VALUES
      ('Orchard Lights','CAKE_500G',5,10,'{"library":{"receipt":"KEEP_PRIVATE"}}',7),
      ('Another cake','CAKE_200G',4,10,'{}',8), ('Third cake','CAKE_200G',1,10,'{}',8);
  `);
  const store = inventoryStore(db);
  const call = (name, args) => inventoryTool(db, name, args);
  const stock = (...ids) => call("stock_propose", { document: "Order 9", changes: ids.map(id => (
    { id, operation: "receive", quantity_ordered: 2, ordered_as: "piece", price: 10 })) });
  const rows = () => inboxRows([], reviewInbox(store));
  const act = (action, targets, options) => decideReviews(db, batchBody(action, targets), options);
  return { db, store, call, stock, rows, act };
}

test("one approval saves proposals from several reviews and announces them once", t => {
  const { store, call, stock, rows, act } = fixture(t);
  stock(1, 2);
  call("visual_propose", { changes: [{ id: 3, effect: visualSchema().example }] });
  const list = rows();
  assert.equal(list.length, 3);
  const counts = list.find(row => row.label === "Orchard Lights");
  assert.deepEqual([counts.status, counts.stock.count, counts.document], ["ready", [5, 7], "Order 9"]);
  assert.doesNotMatch(JSON.stringify(list), /KEEP_PRIVATE|simulation3d|timeline/);
  const seen = [];
  let last;
  t.after(watchChanges(next => { if (last) seen.push(changedViews(last, next)); last = next; }));
  const { all, approve, skipped } = batchPlan(list, new Set());
  assert.deepEqual([all, approve.length, skipped], [true, 3, 0]);
  assert.deepEqual(act("apply", approve), { done: 3, failed: [] });
  assert.deepEqual(seen, [["reviews", "inventory"]]);
  assert.deepEqual([1, 2].map(id => store.item(id).available_ct), [7, 6]);
  assert.ok(JSON.parse(store.item(3).metadata).simulation3d);
  assert.deepEqual(rows(), []);
});

test("an outdated or incomplete proposal stays pending without holding up the others", t => {
  const { db, store, call, stock, rows, act } = fixture(t);
  stock(1, 2);
  call("dmx_propose", lamp);
  const before = rows();
  db.exec("UPDATE inventory SET available_ct=9 WHERE id=2");
  // The user approves a list drawn before the count changed.
  const { done, failed } = act("apply", before);
  assert.equal(done, 1);
  assert.deepEqual(failed.map(row => row.label).sort(), ["Acme Lamp", "Another cake"]);
  assert.match(failed.find(row => row.label === "Another cake").error, /changed/);
  assert.deepEqual([store.item(1).available_ct, store.item(2).available_ct, store.types().length], [7, 9, 0]);
  const left = rows();
  assert.deepEqual(left.map(row => row.status).sort(), ["blocked", "stale"]);
  assert.deepEqual(batchPlan(left, new Set()).approve, []);
  assert.deepEqual(act("decline", left), { done: 2, failed: [] });
  assert.deepEqual(rows(), []);
  assert.equal(store.types().length, 0);
});

test("a failed write undoes only its own proposal", t => {
  const { db, store, stock, rows, act } = fixture(t);
  stock(1, 2, 3);
  db.exec("CREATE TRIGGER refuse BEFORE UPDATE ON inventory WHEN NEW.id=2 BEGIN SELECT RAISE(ABORT, 'private detail'); END");
  const { done, failed } = act("apply", rows());
  assert.deepEqual([done, failed.length, failed[0].error], [2, 1, "Could not save this change."]);
  assert.deepEqual([1, 2, 3].map(id => store.item(id).available_ct), [7, 4, 3]);
  assert.deepEqual(rows().map(row => row.label), ["Another cake"]);
});

test("competing proposals are left out until the user picks one", t => {
  const { store, call, stock, rows, act } = fixture(t);
  stock(1, 2);
  call("stock_propose", { changes: [{ id: 1, operation: "set", count: 20 }] });
  const list = rows();
  const rivals = competing(list);
  assert.equal(rivals.size, 2);
  const everything = batchPlan(list, new Set());
  assert.deepEqual([everything.approve.map(row => row.label), everything.skipped], [["Another cake"], 2]);
  assert.deepEqual(batchPlan(list, rivals).approve, []);
  const correction = list.find(row => row.stock.count[1] === 20);
  const { all, approve } = batchPlan(list, new Set([correction.key]));
  assert.deepEqual([all, approve], [false, [correction]]);
  act("apply", approve);
  assert.equal(store.item(1).available_ct, 20);
  assert.equal(rows().find(row => row.label === "Orchard Lights").status, "stale");
});

test("a list drawn before a review changed cannot decide it", t => {
  const { store, stock, rows, act } = fixture(t);
  stock(1, 2);
  const old = rows();
  act("decline", old.slice(0, 1));
  const { done, failed } = act("apply", old.slice(1));
  assert.deepEqual([done, failed.length], [0, 1]);
  assert.match(failed[0].error, /This review changed/);
  assert.equal(store.item(2).available_ct, 4);
  assert.throws(() => decideReviews(null, { action: "undo", reviews: [] }), /Invalid/);
  assert.throws(() => decideReviews(null, { ...batchBody("apply", old), after: {} }), /Invalid/);
});

test("show drafts can be declined in bulk but never approved from the list", () => {
  const draft = { id: "43214236-1234-4010-8822-123456789abc", name: "July" };
  const rows = inboxRows([draft, { id: "../bad" }], []);
  const { approve, decline } = batchPlan(rows, new Set());
  assert.deepEqual([approve.length, decline.map(row => row.draft)], [0, [draft.id]]);
  assert.deepEqual(batchBody("decline", decline).reviews, []);
});
