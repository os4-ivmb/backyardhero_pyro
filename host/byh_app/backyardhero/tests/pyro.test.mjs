import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { readLibraryIndex } from "../src/util/pyroLibrary.js";
import { localIndex } from "../src/util/pyroCache.js";
import { fetchCatalogRecords, resolveLibraryItem, publicProduct } from "../src/util/showImport/catalog.js";
import { inventoryTabs, inventoryTabFor, INV_TYPES } from "../src/constants.js";
import { singleShotTiming, inventoryDelay } from "../src/util/singleShot.js";
import { catalogRecordToInventoryPayload } from "../src/util/pyroImport.js";
import { effectFor } from "../src/util/simulation/scene.js";
import { computeInventoryUsage } from "../src/util/showInventoryUsage.js";
import { BaseShowConverter } from "../src/util/showImport/BaseShowConverter.js";

const id = "a".repeat(43);
const row = [id, "Evening", "CAKE_200G", "Example", 3];
const index = { version: 1, rows: [row] };
const effect = { version: 2, timeline: [{ id: "e1", at: 1, colors: ["#00ff00"], style: "ring" }] };

test("single shots are individual inventory items with their own type, stock and preview", () => {
  const grouped = Object.values(inventoryTabs).flatMap(tab => tab.types);
  assert.deepEqual(grouped.sort(), Object.keys(INV_TYPES).sort());
  assert.equal(inventoryTabFor("AERIAL_SHELL"), "artillery");
  for (const [type, style] of [["SINGLE_SHOT", "peony"], ["SINGLE_SHOT_ARTILLERY", "peony"],
    ["COMET", "comet"], ["MINE", "mine"]]) {
    assert.equal(inventoryTabFor(type), "singleShot");
    const item = { id: 5, name: "Purple", type, lift_delay: "1.25" };
    const auto = effectFor(item, {});
    assert.equal(auto.style, style);
    assert.equal(auto.shots, 1);
    assert.equal(auto.rise, style === "peony" ? 1.25 : 0);
    assert.equal(computeInventoryUsage([{ type, itemId: 5, multiple: 2 }], { 5: item }).get("5"), 2);
  }
});

test("single shots preserve timing, brand and visual in a private copy and a matched show cue", () => {
  const item = { name: "Purple", type: "SINGLE_SHOT_ARTILLERY", lift_delay: "1.25",
    youtube_link: "https://youtu.be/1k4ByEfhuxE", youtube_link_start_sec: "12",
    metadata: { manufacturer: "Example", simulation3d: effect }, available_ct: 3 };
  const product = publicProduct(item);
  const copy = catalogRecordToInventoryPayload({ ...product, id });
  assert.equal(copy.lift_delay, 1.25);
  assert.equal(copy.youtube_link_start_sec, 12);
  assert.equal(copy.metadata.manufacturer, "Example");
  assert.equal(copy.metadata.simulation3d.timeline[0].style, "ring");
  assert.equal(copy.available_ct, 0);
  assert.equal(copy.metadata.pack_shell_data, undefined);
  const show = BaseShowConverter.buildShowPayload({ conversion: { cues: [{ label: "Purple" }] },
    itemMatches: { Purple: 3 }, inventoryById: { 3: { ...copy, id: 3 } } });
  const [cue] = JSON.parse(show.display_payload);
  assert.equal(cue.delay, 1.25);
  assert.equal(cue.duration, 1);
  assert.equal(inventoryDelay({ type: "AERIAL_SHELL", lift_delay: 2, fuse_delay: 0.5 }), 2.5);
  assert.equal(inventoryDelay({ type: "AERIAL_SHELL", lift_delay: 2, fuse_delay: 0.5 }, { noFuseDelay: true }), 2);
  assert.equal(singleShotTiming({ ...item, lift_delay: "0" }).lift_delay, 0);
  assert.equal(singleShotTiming({ ...item, lift_delay: "" }).lift_delay, null);
  for (const lift_delay of [-1, "invalid", Infinity]) assert.throws(() => publicProduct({ ...item, lift_delay }));
  assert.throws(() => publicProduct({ ...item, youtube_link_start_sec: 1.2 }));
});

test("index rejects duplicate IDs, non-public extras, missing fields and unsupported versions", () => {
  for (const data of [{ version: 2, rows: [row] }, { version: 1, rows: [] }, { version: 1, rows: [row, row] },
    { version: 1, rows: [[...row, "extra"]] }, { version: 1, rows: [[id, "a", "GENERIC", "", 8]] },
    { version: 1, rows: [["../item", "a", "GENERIC", "", 0]] }]) assert.throws(() => readLibraryIndex(data));
  assert.deepEqual(readLibraryIndex(index), [{ id, fw_name: "Evening", type: "CAKE_200G", brand: "Example", has3d: true, hasVideo: true }]);
});

test("refresh is atomic, cached, coalesced and offline-safe", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pyro-index-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const offline = async () => { throw new Error("offline"); };
  await assert.rejects(localIndex(root, false, offline), /offline/);
  let downloads = 0;
  const download = async (url, options) => {
    assert.equal(url, process.env.BYH_PYRO_INDEX_URL || "https://download.backyard-hero.com/download/pyro/index-v1.json");
    assert.equal(options.headers, undefined);
    assert.equal(options.redirect, "error");
    downloads++;
    return Response.json(index);
  };
  await Promise.all([localIndex(root, false, download), localIndex(root, false, download)]);
  assert.equal(downloads, 1);
  assert.equal((await localIndex(root, false, offline)).stale, undefined);
  assert.equal((await localIndex(root, true, async () => Response.json({ rows: [] }))).stale, true);
  assert.deepEqual((await localIndex(root, true, offline)).rows, index.rows);
  const replacement = { version: 1, rows: [[id, "Edited", "GENERIC", "", 0]] };
  assert.deepEqual((await localIndex(root, true, async () => Response.json(replacement))).rows, replacement.rows);
});

test("both importers must fetch the exact detail before creating a private copy", async t => {
  const item = { name: "Evening", type: "CAKE_200G", unit_cost: 85, available_ct: 10, image: "/private",
    duration: "10", youtube_link: "https://youtu.be/1k4ByEfhuxE", youtube_link_start_sec: 3,
    metadata: JSON.stringify({ manufacturer: "Example", privateNotes: "private", simulation3d: effect,
      segments: [{ id: "s1", name: "Stage", duration: 10, simulationRange: { startId: "e1", private: 1 }, notes: "private" }] }) };
  const product = publicProduct(item);
  assert.doesNotMatch(JSON.stringify(product), /private|unit_cost|available_ct|image/);
  const calls = [];
  let response = Response.json({ ...product, id });
  t.mock.method(globalThis, "fetch", async url => {
    calls.push(url);
    return url === "/api/catalog" ? Response.json(index) : response;
  });
  const [record] = await fetchCatalogRecords();
  assert.deepEqual(calls, ["/api/catalog"]);
  const payload = await resolveLibraryItem(record);
  assert.equal(calls[1], "/api/catalog/item?id=" + id);
  assert.equal(payload.metadata.pyroLibraryId, id);
  assert.equal(payload.metadata.manufacturer, "Example");
  assert.equal(payload.metadata.simulation3d.timeline[0].style, "ring");
  assert.deepEqual(payload.metadata.segments[0].simulationRange, { startId: "e1" });
  assert.equal(payload.youtube_link_start_sec, 3);
  assert.equal(payload.available_ct, 0);
  response = Response.json({ ...product, id: "z".repeat(43) });
  await assert.rejects(resolveLibraryItem(record), /Refresh/);
  response = Response.json({ error: "Unauthorized" }, { status: 401 });
  await assert.rejects(resolveLibraryItem(record), /Settings/);
  response = Response.json({ error: "Removed" }, { status: 404 });
  await assert.rejects(resolveLibraryItem(record), /Removed/);
});

test("inventory and cue imports acknowledge only a saved item, with a retryable private receipt", async t => {
  const { importLibraryItem } = await import("../src/util/showImport/catalog.js");
  const [record] = readLibraryIndex(index);
  const order = [];
  const receipt = "a".repeat(32) + "." + "b".repeat(64);
  const response = { pulls: 1, up: 0, down: 0, pulled: true, vote: 0 };
  let offline = false;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url === "/api/catalog/item?id=" + id) {
      order.push("detail");
      return Response.json({ ...record, receipt });
    }
    order.push("pull");
    assert.equal(url, "/api/catalog/item?feedback=1");
    assert.equal(options.method, "POST");
    assert.deepEqual(JSON.parse(options.body), { action: "pull", id, receipt });
    if (offline) throw new Error("offline");
    return Response.json(response);
  });
  const save = async payload => {
    order.push("save");
    assert.equal(payload.metadata.pyroPullReceipt, receipt);
    assert.doesNotMatch(JSON.stringify(publicProduct(payload)), /receipt|pyroPull|pyroLibraryId|bbbbbbbb/i);
    return { ...payload, id: 72 };
  };
  await assert.rejects(importLibraryItem(record, async () => { throw new Error("save failed"); }), /save failed/);
  await assert.rejects(importLibraryItem(record, async () => ({})), /Could not add/);
  assert.deepEqual(order, ["detail", "detail"]);
  order.length = 0;
  assert.deepEqual((await importLibraryItem(record, save)).stats, response);
  assert.deepEqual(order, ["detail", "save", "pull"]);
  order.length = 0;
  offline = true;
  const retry = await importLibraryItem(record, save);
  assert.equal(retry.created.id, 72);
  assert.equal(retry.stats, null);
  assert.deepEqual(order, ["detail", "save", "pull"]);
});
