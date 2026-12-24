import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { inventoryStore } from "../src/data/sqlite/mcpInventory.js";
import { permits } from "../src/util/agent/permissions.js";
import { inventoryTool, inventoryToolDefinitions } from "../src/util/mcp/inventory/index.js";
import { decideReview, reviewSummary } from "../src/util/mcp/inventory/reviews.js";
import { revision } from "../src/util/mcp/inventory/read.js";

function fixture(t) {
  const db = new Database(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE inventory (id INTEGER PRIMARY KEY, name TEXT, type TEXT, available_ct INTEGER DEFAULT 0,
      unit_cost REAL CHECK(unit_cost IS NULL OR unit_cost >= 0), metadata TEXT, image TEXT);
    CREATE TABLE DmxDeviceTypes (id TEXT PRIMARY KEY, data TEXT);
    INSERT INTO inventory VALUES
      (1,'Orchard Lights','CAKE_500G',2,30,'{"library":{"receipt":"KEEP_PRIVATE"}}','a.png'),
      (2,'Night Shells','AERIAL_SHELL',96,2.5,NULL,NULL),
      (3,'Big Compound','COMPOUND_CAKE',1,200,NULL,NULL),
      (4,'No Cost','CAKE_200G',5,NULL,NULL,NULL),
      (5,'Blank Count','CAKE_200G','',NULL,NULL,NULL),
      (6,'Red Visco','FUSE',0,NULL,NULL,NULL);
  `);
  const store = inventoryStore(db);
  const propose = (changes, document) => inventoryTool(db, "stock_propose", { changes: [changes].flat(), document });
  const open = ({ change_id }) => reviewSummary(store, store.read(change_id), true);
  const decide = (page, indices = [0], action = "apply") =>
    decideReview(db, page.change_id, { revision: page.revision, action, indices });
  return { db, store, propose, open, decide };
}

const cases = (id, quantity_ordered, pieces_each, price, extra) => ({ id, operation: "receive", quantity_ordered,
  ordered_as: "case", pieces_each, packing_source: "Order", ...(price != null && { price }), ...extra });
const pieces = (id, quantity_ordered, price, extra) => ({ id, operation: "receive", quantity_ordered,
  ordered_as: "piece", ...(price != null && { price }), ...extra });

test("cases are broken into items and cost is averaged only after approval", t => {
  const { store, propose, open, decide } = fixture(t);
  const before = store.item(1);
  const queued = propose([
    cases(1, 2, 4, 100, { packing: "1/4", line_total: 200 }),
    cases(2, 1, 96, 192, { packing: "4/24" }),
  ], "Order 1042");
  const [cake, shells] = queued.items;
  assert.deepEqual([cake.stock.received, cake.stock.received_unit_cost], [8, 25]);
  assert.deepEqual([cake.stock.count_after, cake.stock.unit_cost_after], [10, 26]); // (2×30 + 8×25) / 10
  assert.deepEqual([shells.stock.count_after, shells.stock.unit_cost_after], [192, 2.25]);
  assert.deepEqual([cake.warnings, shells.warnings], [[], []]);
  assert.deepEqual(store.item(1), before);
  const page = open(queued);
  assert.equal(page.items[0].stock.document, "Order 1042");
  assert.doesNotMatch(JSON.stringify([queued, page]), /KEEP_PRIVATE|a\.png/);
  decide(page, [0, 1]);
  assert.deepEqual(store.item(1), { ...before, available_ct: 10, unit_cost: 26 });
  assert.equal(store.item(2).available_ct, 192);
  assert.throws(() => decide(open(queued)), /pending/);
});

test("one inner box and split lines of the same item add up", t => {
  const { propose } = fixture(t);
  const { items } = propose([
    cases(2, 1, 96, 192, { packing: "4/24" }),
    { ...cases(2, 2, 24, 60, { packing: "4/24" }), ordered_as: "box" },
  ]);
  assert.equal(items.length, 1);
  assert.deepEqual(items[0].warnings, []);
  assert.equal(items[0].stock.received, 144);
  assert.equal(items[0].stock.count_after, 240);
  assert.equal(items[0].stock.unit_cost_after, 2.3); // (96×2.5 + 192 + 120) / 240
});

test("a 3/1 compound is one item and a compound case is questioned", t => {
  const { propose } = fixture(t);
  const [one] = propose(pieces(3, 1, 220, { packing: "3/1" })).items;
  assert.deepEqual([one.stock.count_after, one.stock.unit_cost_after, one.warnings], [2, 210, []]);
  assert.match(propose(cases(3, 1, 3, 220, { packing: "3/1" })).items[0].warnings.join(" "), /one item/);
});

test("missing prices, costs and counts never average as zero", t => {
  const { propose } = fixture(t);
  const get = input => propose(input).items[0];
  const unpriced = get(pieces(1, 3));
  assert.deepEqual([unpriced.stock.count_after, unpriced.stock.unit_cost_after], [5, 30]);
  assert.match(unpriced.warnings.join(" "), /no price/);
  const uncosted = get(pieces(4, 5, 12));
  assert.deepEqual([uncosted.stock.count_after, uncosted.stock.unit_cost_after], [10, 12]);
  assert.match(uncosted.warnings.join(" "), /no saved cost/);
  const blank = get(pieces(5, 1, 9));
  assert.deepEqual([blank.stock.count_after, blank.stock.unit_cost_after, blank.warnings], [1, 9, []]);
  const partial = get([pieces(1, 2, 20), pieces(1, 6)]);
  assert.deepEqual([partial.stock.count_after, partial.stock.unit_cost_after], [10, 25]);
  assert.match(partial.warnings.join(" "), /Some lines have no price/);
});

test("likely case and price mistakes reach the agent and the reviewer", t => {
  const { propose } = fixture(t);
  const warn = input => propose(input).items[0].warnings.join(" ");
  assert.match(warn(cases(2, 1, 4, 192, { packing: "4/24" })), /usually means 96.*\$48\.00 each/);
  assert.match(warn(cases(2, 1, 96, 2, { packing: "4/24", line_total: 192 })), /line total/);
  assert.match(warn(pieces(2, 4, 60)), /one by one/);
  assert.equal(warn(cases(1, 1, 4, 120, { packing: "4/1" })), "");
});

test("ambiguous or mixed requests are refused before anything is queued", t => {
  const { store, propose } = fixture(t);
  const refused = (input, message) => assert.throws(() => propose(input), message);
  refused({ id: 1, operation: "receive", quantity_ordered: 2 }, /Ask the user/);
  refused({ id: 1, operation: "receive", quantity_ordered: 2, ordered_as: "case" }, /ask the user/);
  refused(cases(1, 1, 4, 100, { packing_source: undefined }), /packing_source/);
  refused(pieces(1, 1, 10, { pieces_each: 4 }), /a piece is one item/);
  refused(pieces(1, 1, 10, { count: 4 }), /works out/);
  refused(pieces(6, 1, 10), /fuse/);
  refused(pieces(99, 1, 10), /not found/);
  refused({ id: 1, operation: "set" }, /supply count or unit_cost/);
  refused({ id: 1, operation: "set", count: 3, price: 4 }, /use receive/);
  refused([{ id: 1, operation: "set", count: 3 }, pieces(1, 1, 10)], /on its own/);
  refused(pieces(1, 1, 10, { expected_revision: "old" }), /changed/);
  refused(pieces(1, 1.5, 10), /int/i);
  refused(pieces(1, 1, -1), /0/);
  assert.deepEqual(store.pending(), []);
});

test("set corrects a count or cost and leaves the other alone", t => {
  const { store, propose, open, decide } = fixture(t);
  decide(open(propose({ id: 1, operation: "set", count: 0, expected_revision: revision(store.item(1)) })));
  assert.deepEqual([store.item(1).available_ct, store.item(1).unit_cost], [0, 30]);
  decide(open(propose({ id: 1, operation: "set", unit_cost: 28.5 })));
  assert.deepEqual([store.item(1).available_ct, store.item(1).unit_cost], [0, 28.5]);
});

test("stock used while the review is open is never overwritten", t => {
  const { db, store, propose, open, decide } = fixture(t);
  const queued = propose([pieces(1, 1, 30), pieces(4, 1, 30)]);
  const page = open(queued);
  db.exec("UPDATE inventory SET available_ct=1 WHERE id=1");
  assert.equal(open(queued).items[0].status, "stale");
  assert.throws(() => decide(page, [0, 1]), /changed/);
  assert.equal(store.item(4).available_ct, 5);
  decide(page, [1]);
  assert.deepEqual([store.item(1).available_ct, store.item(4).available_ct], [1, 6]);
});

test("the tool explains orders within client limits and follows the inventory proposal permission", () => {
  const { description, inputSchema } = inventoryToolDefinitions().find(tool => tool.name === "stock_propose");
  // Claude Code cuts off longer tool descriptions.
  assert.ok(description.length <= 2048, String(description.length));
  for (const text of [/ORDERED quantity/, /1\/4 is 1 case of 4/, /4\/24.*96/, /3\/1.*ONE item/, /search the web/, /Ask the user/]) {
    assert.match(description, text);
  }
  assert.match(inputSchema.properties.changes.items.properties.price.description, /ONE ordered quantity/);
  assert.ok(permits(["inventory", "changes"], "stock_propose"));
  assert.ok(!permits(["inventory"], "stock_propose"));
  assert.ok(!permits(["changes"], "stock_propose"));
});
