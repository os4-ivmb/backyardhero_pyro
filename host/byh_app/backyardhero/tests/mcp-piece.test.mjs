import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { inventoryStore } from "../src/data/sqlite/mcpInventory.js";
import { itemDetails } from "../src/util/agent/library.js";
import { inventoryTool } from "../src/util/mcp/inventory/index.js";
import { revision } from "../src/util/mcp/inventory/read.js";
import { decideReview, reviewSummary } from "../src/util/mcp/inventory/reviews.js";
import { renderShotProfile } from "../src/util/simulation/itemScene.js";
import { videoReference } from "../src/util/simulation/video.js";

// The second burst appears before the first. The profile should still show
// launch order and use piece-relative times, independent of the video offset.
const simulation3d = { version: 2, timeline: [
  { id: "a", at: 0, style: "spider", liftDelay: 1.21, colors: ["#00ff00"] },
  { id: "b", at: 0.5, style: "spider", liftDelay: 0.1, colors: ["#ffffff"] },
  { id: "c", at: 1.66, style: "spider", liftDelay: 1.21, colors: ["#ff0000"] },
] };
const windows = [[0, 2710, "#00ff00"], [500, 2100, "#ffffff"], [1660, 4370, "#ff0000"]];
const cake = {
  operation: "create", name: "Orchard Lights", type: "CAKE_200G", manufacturer: "Test Co",
  video: { youtube_id: "abcdefghijk", start_s: 12 }, simulation3d,
};

function fixture(t) {
  const db = new Database(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE inventory (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, duration REAL,
      fuse_delay REAL, lift_delay REAL, burn_rate REAL, color TEXT, available_ct INTEGER DEFAULT 0,
      youtube_link TEXT, image TEXT, youtube_link_start_sec INTEGER, metadata TEXT,
      source TEXT DEFAULT 'user_created', unit_cost REAL);
    CREATE TABLE inventoryFiringProfile (
      id INTEGER PRIMARY KEY, inventory_id INTEGER NOT NULL UNIQUE REFERENCES inventory(id) ON DELETE CASCADE,
      youtube_link TEXT NOT NULL, youtube_link_start_sec INTEGER NOT NULL, shot_timestamps TEXT NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL);
    CREATE TABLE DmxDeviceTypes (id TEXT PRIMARY KEY, data TEXT);
    CREATE TABLE Show (id INTEGER PRIMARY KEY, display_payload TEXT);
    CREATE TABLE racks (id INTEGER PRIMARY KEY, show_id INTEGER, cells TEXT);
  `);
  const store = inventoryStore(db);
  const profile = id => db.prepare("SELECT * FROM inventoryFiringProfile WHERE inventory_id=?").get(id);
  const propose = input => inventoryTool(db, "piece_propose", input);
  const open = ({ change_id }) => reviewSummary(store, store.read(change_id), true);
  const decide = (page, action = "apply") =>
    decideReview(db, page.change_id, { revision: page.revision, action, indices: [0] });
  const save = input => decide(open(propose(input))).items[0].record_id;
  return { db, store, profile, propose, open, decide, save };
}

test("a video-backed cake review stores the approved render and the same colored shot windows", t => {
  const { db, store, profile, propose, open, decide } = fixture(t);
  const queued = propose(cake);
  assert.deepEqual(queued.items[0].shot_profile, { action: "create", count: 3, end_ms: 4370 });
  assert.equal(propose(cake).change_id, queued.change_id);
  const page = open(queued);
  assert.deepEqual(page.items[0].shot_profile.windows_ms, windows);
  assert.deepEqual([...store.list()], []);
  assert.equal(db.prepare("SELECT count(*) FROM inventoryFiringProfile").pluck().get(), 0);

  const id = decide(page).items[0].record_id;
  const item = store.item(id);
  assert.equal(item.available_ct, 0);
  assert.equal(item.source, "user_created");
  assert.equal(JSON.parse(item.metadata).manufacturer, cake.manufacturer);
  assert.equal(item.duration, 4.37);
  assert.deepEqual(videoReference(item), { videoId: cake.video.youtube_id, start: 12, offset: 0 });
  const saved = profile(id);
  assert.deepEqual(JSON.parse(saved.shot_timestamps), windows);
  assert.deepEqual(renderShotProfile(item), windows);
  const [detail] = itemDetails([item], [saved], [id]).items;
  assert.deepEqual(detail.timing.windows_ms, windows);
  assert.deepEqual(detail.video, { ...cake.video, offset_s: 0 });
  assert.match(propose(cake).items[0].blockers.join(" "), /already uses/);
});

test("repeats expand to individual colors and a concurrent fountain determines the last fade", t => {
  const { profile, propose, open, decide } = fixture(t);
  const queued = propose({ ...cake, type: "CAKE_FOUNTAIN", simulation3d: { version: 2, timeline: [
    { id: "f", style: "fountain", at: 0, duration: 8.125, height: 5, colors: ["#ffaa00"] },
    { ...simulation3d.timeline[0], at: 1, colors: ["#00ff00", "#ff0000"], multiFire: { count: 2, firePeriod: 0.375 } },
  ] } });
  assert.deepEqual(queued.items[0].shot_profile, { action: "create", count: 3, end_ms: 8125 });
  const id = decide(open(queued)).items[0].record_id;
  assert.deepEqual(JSON.parse(profile(id).shot_timestamps), [
    [0, 8125, "#ffaa00"], [1000, 3710, "#00ff00"], [1375, 4085, "#ff0000"],
  ]);
});

test("declining a piece leaves neither an inventory item nor a profile", t => {
  const { db, store, propose, open, decide } = fixture(t);
  const page = open(propose(cake));
  assert.equal(decide(page, "decline").items[0].status, "declined");
  assert.deepEqual([...store.list()], []);
  assert.equal(db.prepare("SELECT count(*) FROM inventoryFiringProfile").pluck().get(), 0);
  assert.throws(() => decide(page), /changed|pending/);
});

test("a single shot keeps its simulation and delay without creating a cake profile or saving the source note", t => {
  const { store, profile, propose, open, decide } = fixture(t);
  const single = { operation: "create", name: "Single", type: "SINGLE_SHOT", lift_delay: 1.21,
    video: { source: "User clip 42" }, simulation3d: { version: 2, timeline: [simulation3d.timeline[0]] } };
  const queued = propose(single);
  assert.ok(!queued.items[0].shot_profile);
  assert.doesNotMatch(JSON.stringify(queued), /User clip 42/);
  const page = open(queued);
  assert.match(JSON.stringify(page), /User clip 42/);
  const id = decide(page).items[0].record_id;
  const item = store.item(id);
  assert.equal(item.lift_delay, 1.21);
  assert.equal(item.color, "#00ff00");
  assert.equal(JSON.parse(item.metadata).simulation3d.timeline[0].style, "spider");
  assert.doesNotMatch(JSON.stringify(item), /User clip 42/);
  assert.equal(profile(id), undefined);
});

test("piece proposals reject missing evidence, invalid visuals and unrelated writes before queuing", t => {
  const { store, propose } = fixture(t);
  for (const patch of [
    { video: undefined }, { video: {} }, { video: { source: " " } }, { video: { youtube_id: "bad" } },
    { video: { ...cake.video, start_s: -1 } }, { simulation3d: undefined },
    { simulation3d: { version: 2, timeline: [] } }, { simulation3d: { version: 1, ...simulation3d.timeline[0] } },
    { type: "FUSE" }, { type: "AERIAL_SHELL" }, { type: "SINGLE_SHOT" },
    { type: "SINGLE_SHOT", simulation3d: { version: 2, timeline: [
      { ...simulation3d.timeline[0], multiFire: { count: 2, firePeriod: 0.5 } },
    ] } },
    { type: "DMX" }, { lift_delay: 1 }, { available_ct: 4 }, { shot_timestamps: windows },
    { metadata: { private: true } }, { operation: "update" },
  ]) assert.throws(() => propose({ ...cake, ...patch }), JSON.stringify(patch));
  assert.deepEqual(store.pending(), []);
  assert.deepEqual([...store.list()], []);
});

test("profile and custom visual replacement require separate opt-ins and preserve unrelated data", t => {
  const { db, store, profile, propose, open, decide, save } = fixture(t);
  const id = save(cake);
  db.prepare(`UPDATE inventory SET available_ct=7, image='private.png',
    metadata=json_set(metadata,'$.library.receipt','PRIVATE_RECEIPT') WHERE id=?`).run(id);
  const before = store.item(id);
  const update = { operation: "update", id, expected_revision: revision(before),
    video: { youtube_id: "zzzzzzzzzzz", start_s: 1 },
    simulation3d: { version: 2, timeline: [simulation3d.timeline[0]] } };
  assert.throws(() => propose({ ...update, expected_revision: "old" }), /changed/);
  assert.throws(() => propose({ ...update, name: "Rename" }), /product fields/);
  for (const flag of ["replace_profile", "replace_existing"]) {
    const page = open(propose({ ...update, [flag]: true }));
    assert.ok(page.items[0].blockers.length);
    assert.throws(() => decide(page));
    assert.deepEqual(store.item(id), before);
    assert.deepEqual(JSON.parse(profile(id).shot_timestamps), windows);
  }
  const queued = propose({ ...update, replace_existing: true, replace_profile: true });
  const page = open(queued);
  assert.doesNotMatch(JSON.stringify([queued, page]), /PRIVATE_RECEIPT|private\.png/);
  assert.equal(queued.items[0].shot_profile.action, "replace");
  assert.equal(decide(page).items[0].record_id, id);
  const after = store.item(id);
  assert.equal(after.available_ct, 7);
  assert.equal(after.image, before.image);
  assert.equal(JSON.parse(after.metadata).library.receipt, "PRIVATE_RECEIPT");
  assert.deepEqual(videoReference(after), videoReference(before));
  assert.deepEqual(JSON.parse(profile(id).shot_timestamps), [windows[0]]);
  assert.deepEqual(renderShotProfile(after), [windows[0]]);
});

test("editing shot timestamps in place invalidates a pending piece review", t => {
  const { db, store, profile, propose, open, decide, save } = fixture(t);
  const id = save(cake);
  const before = store.item(id);
  const queued = propose({ operation: "update", id, video: cake.video,
    simulation3d, replace_profile: true, replace_existing: true });
  const page = open(queued);
  const edited = JSON.stringify([[0, 1234, "#eeffee"]]);
  db.prepare("UPDATE inventoryFiringProfile SET shot_timestamps=? WHERE inventory_id=?").run(edited, id);
  assert.equal(open(queued).items[0].status, "stale");
  assert.throws(() => decide(page), /changed/);
  assert.equal(profile(id).shot_timestamps, edited);
  assert.deepEqual(store.item(id), before);
});

test("a new manual profile supersedes a pending update to an unprofiled item", t => {
  const { db, store, profile, propose, open, decide } = fixture(t);
  const id = db.prepare("INSERT INTO inventory (type,name,duration) VALUES (?,?,?)")
    .run(cake.type, cake.name, 7).lastInsertRowid;
  const queued = propose({ operation: "update", id, video: cake.video, simulation3d });
  assert.equal(queued.items[0].shot_profile.action, "create");
  const page = open(queued);
  db.prepare(`INSERT INTO inventoryFiringProfile (inventory_id,youtube_link,youtube_link_start_sec,shot_timestamps)
    VALUES (?,'',0,'[[0,900]]')`).run(id);
  assert.equal(open(queued).items[0].status, "stale");
  assert.throws(() => decide(page), /changed/);
  assert.equal(profile(id).shot_timestamps, "[[0,900]]");
  assert.equal(store.item(id).metadata, null);
});

test("a failed profile insert rolls back the item and keeps its review pending", t => {
  const { db, store, propose, open, decide } = fixture(t);
  const queued = propose(cake);
  const page = open(queued);
  db.exec(`CREATE TRIGGER fail_profile BEFORE INSERT ON inventoryFiringProfile
    BEGIN SELECT RAISE(ABORT, 'profile write failed'); END`);
  assert.throws(() => decide(page), /profile write failed/);
  assert.deepEqual([...store.list()], []);
  assert.equal(open(queued).items[0].status, "pending");
  db.exec("DROP TRIGGER fail_profile");
  assert.equal(decide(page).items[0].status, "applied");
});
