import test from "node:test";
import assert from "node:assert/strict";
import { itemGaps, lightGaps, planHubUpload, runHubUpload } from "../src/util/hubUpload.js";
import { isLibraryCopy, publicProduct } from "../src/util/showImport/catalog.js";
import { catalogRecordToInventoryPayload } from "../src/util/pyroImport.js";

const effect = { version: 2, timeline: [{ id: "e1", at: 1, colors: ["#00ff00"], style: "ring" }] };
const video = "https://youtu.be/1k4ByEfhuxE";
const cake = { id: 1, name: "Evening", type: "CAKE_200G", duration: 30, image: "https://example.com/a.jpg",
  youtube_link: video, metadata: { simulation3d: effect } };
const light = { id: "a/b", manufacturer: "A", model: "B", kind: "other", modes: [{ name: "4ch",
  channels: [{ name: "Red", does: "r", rest: 0, ranges: [] }], groups: [{ id: "g1", name: "Dim", type: "level", channel: 1 }] }] };

test("a cake needs timing, a saved 3D preview and a video, but photos are optional", () => {
  assert.deepEqual(itemGaps(cake), []);
  assert.deepEqual(itemGaps({ ...cake, metadata: JSON.stringify(cake.metadata) }), []);
  for (const duration of [null, "", 0, "x"]) assert.deepEqual(itemGaps({ ...cake, duration }), ["a duration"]);
  for (const metadata of [null, "{}", { simulation3d: { version: 2, timeline: [] } }]) {
    assert.deepEqual(itemGaps({ ...cake, metadata }), ["a 3D preview"]);
  }
  for (const image of [undefined, null, "", " "]) assert.deepEqual(itemGaps({ ...cake, image }), []);
  for (const youtube_link of [null, "https://example.com/v", "https://youtu.be/short"]) {
    assert.deepEqual(itemGaps({ ...cake, youtube_link }), ["a YouTube video"]);
  }
  assert.match(itemGaps({ ...cake, type: "MINE", youtube_link_start_sec: 1.5 })[0], /Video start/);
});

test("a fractional video start is shared as whole seconds, which is all the library accepts", () => {
  assert.equal(publicProduct({ ...cake, youtube_link_start_sec: 12.5 }).youtube_link_start_sec, 12);
  assert.equal(publicProduct({ ...cake, youtube_link_start_sec: "" }).youtube_link_start_sec, undefined);
});

test("sections, single shots and shell packs each need their own timing and preview", () => {
  const segments = [{ id: "s1", duration: 5, simulation3d: effect }, { id: "s2", duration: 5 }];
  assert.deepEqual(itemGaps({ ...cake, metadata: { segments } }), ["a 3D preview"]);
  assert.deepEqual(itemGaps({ ...cake, metadata: { segments: segments.map(s => ({ ...s, simulation3d: effect })) } }), []);
  assert.deepEqual(itemGaps({ ...cake, metadata: { simulation3d: effect, segments: [{ id: "s1" }, { id: "s2" }] } }), ["a duration for every section"]);

  const single = { ...cake, type: "COMET", duration: null };
  assert.deepEqual(itemGaps(single), ["a duration"]);
  assert.deepEqual(itemGaps({ ...single, lift_delay: 0 }), []);

  const shells = [{ number: 1, simulation3d: effect }, { number: 2 }];
  const pack = { ...cake, type: "AERIAL_SHELL", duration: null, lift_delay: 0, metadata: { pack_shell_data: { shells } } };
  assert.deepEqual(itemGaps(pack), ["a lift delay", "a 3D preview for every shell"]);
  shells[1].simulation3d = effect;
  assert.deepEqual(itemGaps({ ...pack, lift_delay: 2 }), []);
});

test("a light needs named channels and groups in every mode", () => {
  assert.deepEqual(lightGaps(light), []);
  const [mode] = light.modes;
  const second = (change) => lightGaps({ ...light, modes: [mode, { ...mode, name: "8ch", ...change }] });
  assert.deepEqual(second({ groups: [] }), ["channel groups in 8ch"]);
  assert.deepEqual(second({ channels: [{ name: "", does: "other", rest: 0 }] }), ["a name or function for every channel in 8ch"]);
  assert.match(second({ channels: [] })[0], /8ch has no channels/);
  assert.match(lightGaps({ ...light, modes: [] })[0], /at least one mode/);
});

test("the upload leaves out fuses and incomplete items, and reports the rest", async () => {
  const plan = planHubUpload([
    { ...cake, image: "" },
    { id: 2, name: "Fast fuse", type: "FUSE" },
    { ...cake, id: 3, duration: 0 },
  ], [light]);
  assert.deepEqual(plan.ready.map(e => e.key), ["item:1", "light:a/b"]);
  assert.deepEqual(plan.incomplete.map(e => [e.key, e.gaps]), [["item:3", ["a duration"]]]);

  const sent = [];
  const api = {
    isCopy: async item => item.name === "Imported",
    shareItem: async item => { sent.push(item.name); return { created: item.name !== "Again" }; },
    shareLight: async (type, tested) => { sent.push([type.id, tested]); return { created: true }; },
  };
  const item = (id, change) => ({ key: `item:${id}`, kind: "item", name: String(id), item: { ...cake, id, ...change } });
  const entries = [...plan.ready, item(4, { name: "Again" }), item(5, { name: "Imported" }),
    // Never sent, even when a caller skips the plan.
    item(6, { duration: 0 }), item(7, { type: "FUSE" })];
  const result = await runHubUpload(entries, { api, pause: 0, tested: new Set(["light:a/b"]) });
  assert.deepEqual(sent, ["Evening", ["a/b", true], "Again"]);
  assert.deepEqual([result.added, result.existing, result.failed.map(f => f.key), result.left], [2, 2, ["item:6", "item:7"], 0]);
});

test("one rejection does not stop the upload, a lost sign-in or a stop does", async () => {
  const entries = [1, 2, 3].map(id => ({ key: `item:${id}`, kind: "item", name: String(id), item: { ...cake, id } }));
  const run = (status, options) => {
    let n = 0;
    return runHubUpload(entries, { pause: 0, ...options, api: { isCopy: async () => false, shareItem: async () => {
      n += 1;
      if (n === 2) throw Object.assign(new Error("No."), { status });
      return { created: true };
    } } });
  };
  assert.deepEqual(await run(409), { added: 2, existing: 0, failed: [{ key: "item:2", name: "2", error: "No." }], left: 0, error: null });
  for (const status of [401, 503, undefined]) {
    assert.deepEqual(await run(status), { added: 1, existing: 0, failed: [], left: 2, error: "No." });
  }
  let calls = 0;
  assert.equal((await run(409, { stopped: () => calls++ > 0 })).left, 2);
});

test("an unchanged import is recognized as the library's own entry", async (t) => {
  const id = "a".repeat(43);
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const entry = { id, ...publicProduct(cake), yt_url: "https://www.youtube.com/watch?v=1k4ByEfhuxE" };
  globalThis.fetch = async () => Response.json(entry);
  const copy = { ...catalogRecordToInventoryPayload(entry), youtube_link: video, image: cake.image };
  assert.equal(await isLibraryCopy(copy), true);
  assert.equal(await isLibraryCopy({ ...copy, duration: 31 }), false);
  assert.equal(await isLibraryCopy(cake), false);
  globalThis.fetch = async () => Response.json({ error: "gone" }, { status: 404 });
  await assert.rejects(isLibraryCopy(copy), { status: 404 });
});
