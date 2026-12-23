import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { handle } from "../../../mcp/byh-mcp.mjs";
import { showTools } from "../src/data/sqlite/mcpShows.js";
import { parseArguments } from "../src/util/agent/schema.js";

function fixture(t) {
  const db = new Database(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE Show (id INTEGER PRIMARY KEY, name TEXT, created_at TEXT, archived_at TEXT, duration REAL,
      audio_file TEXT, authorization_code TEXT, runtime_payload TEXT, protocol TEXT, display_payload TEXT,
      show_config TEXT, receiver_labels TEXT, show_receivers TEXT, receiver_locations TEXT);
    CREATE TABLE inventory (id INTEGER PRIMARY KEY, name TEXT, type TEXT, metadata TEXT);
    CREATE TABLE racks (id INTEGER PRIMARY KEY, show_id INTEGER, cells TEXT);
    INSERT INTO inventory VALUES (1, 'Night Sky', 'CAKE_500G', 'PRIVATE'), (2, 'Stars', 'AERIAL_SHELL', 'PRIVATE');
  `);
  const add = (name, cues, options = {}) => db.prepare(`INSERT INTO Show VALUES
    (NULL, @name, @created, @archived, 100, @audio, 'PRIVATE', 'PRIVATE', 'PRIVATE', @payload,
      @config, @labels, @receivers, @locations)`).run({
    name, created: "2026-06-01", archived: null, audio: null, payload: JSON.stringify(cues),
    config: null, labels: null, receivers: null, locations: null, ...options,
  }).lastInsertRowid;
  const call = (name, args) => {
    const parsed = parseArguments(name, args);
    assert.equal(parsed.errors, undefined);
    return showTools[name](db, parsed.data);
  };
  return { db, add, search: args => call("show_search", args), details: (show_id, args) => call("show_details", { show_id, ...args }) };
}

test("both show tools are read-only, bounded and discoverable from the design guide", async () => {
  const { result } = await handle({ id: 1, method: "tools/list" });
  for (const name of Object.keys(showTools)) {
    const tool = result.tools.find(tool => tool.name === name);
    assert.deepEqual(tool.annotations, { readOnlyHint: true, openWorldHint: false });
    assert.ok(parseArguments(name, { show_id: 1, raw: true }).errors);
    assert.ok(parseArguments(name, { offset: -1 }).errors);
  }
  for (const args of [{}, { show_id: 0 }, { show_id: "1" }, { show_id: 1, limit: 101 }]) {
    assert.ok(parseArguments("show_details", args).errors);
  }
  for (const args of [{ limit: 26 }, { query: "a".repeat(201) }, { archived: 1 }]) {
    assert.ok(parseArguments("show_search", args).errors);
  }
  const guide = await handle({ id: 2, method: "prompts/get", params: { name: "show_design" } });
  assert.match(guide.result.messages[0].content.text, /review prior shows with show_search and show_details/i);
});

test("search includes archived shows, matches names literally and paginates deterministically", t => {
  const { db, add, search, details } = fixture(t);
  assert.deepEqual(search(), { total: 0, shows: [], next_offset: null });
  const old = add("100% Gold", [{ type: "GENERIC", zone: "X" }], { created: "2025-01-01", archived: "2025-02-01" });
  const first = add("Solstice", []);
  const last = add("Gold finale", [], { audio: "/PRIVATE.mp3" });
  db.pragma("query_only = ON");
  const page = search({ limit: 2 });
  assert.equal(page.total, 3);
  assert.deepEqual(page.shows.map(s => s.show_id), [last, first]);
  assert.equal(page.next_offset, 2);
  assert.equal(page.shows[0].has_audio, true);
  assert.doesNotMatch(JSON.stringify(page), /PRIVATE/);
  const rest = search({ offset: page.next_offset });
  assert.equal(rest.next_offset, null);
  assert.equal(rest.shows[0].show_id, old);
  assert.deepEqual(search({ query: " GOLD ", archived: true }), { ...rest, total: 1 });
  assert.equal(search({ query: "%" }).total, 1);
  assert.equal(search({ query: "' OR 1=1 --" }).total, 0);
  assert.equal(search({ archived: false }).total, 2);
  assert.deepEqual(search({ offset: 20 }).shows, []);
  assert.equal(details(old).archived, true);
  assert.match(details(999).error, /not found/i);
});

test("paged cues keep whole-show patterns, omit private fields and orient the line toward the audience", t => {
  const { db, add, details } = fixture(t);
  const cue = { type: "CAKE_500G", itemId: "1", zone: "A", startTime: "10", duration: "4", target: 42,
    name: "Blue echo", delay: 17, launchAngle: 88, other: "PRIVATE" };
  const id = add("Night", [
    { type: "AERIAL_SHELL", itemId: 2, shellNumber: 7, zone: "B", startTime: 99, multiple: 3 },
    cue, { ...cue, zone: "B" }, { ...cue, startTime: 0, zone: "C" },
    { type: "DMX", dmx: { secret: "PRIVATE" } }, { type: "CONTROL", control: "PRIVATE" },
  ], {
    audio: '{"path":"/PRIVATE.mp3"}', config: '{"fireKey":{"code":"PRIVATE"}}',
    labels: '{"A":"Legacy","B":"East"}', receivers: '[{"id":"A","label":"West","fixtures":["PRIVATE"]}]',
    locations: JSON.stringify({ _meta: { address: "PRIVATE" }, _audience: { lat: 45.002, lng: -122 },
      A: { lat: 45, lng: -122.001 }, B: { lat: 45, lng: -121.999 }, stale: { lat: 20, lng: -30 } }),
  });
  db.pragma("query_only = ON");
  const result = details(id, { limit: 2 });
  assert.equal(result.cue_count, 4);
  assert.equal(result.receiver_count, 3);
  assert.deepEqual(result.receivers, [
    { receiver: "B", label: "East", audience_x: -1, cue_count: 2 },
    { receiver: "A", label: "West", audience_x: 1, cue_count: 1 },
    { receiver: "C", label: null, audience_x: null, cue_count: 1 },
  ]);
  assert.deepEqual(result.cue_starts_by_tenth, [1, 2, 0, 0, 0, 0, 0, 0, 0, 1]);
  assert.deepEqual(result.frequent_items.map(i => [i.name, i.cue_count]), [["Night Sky", 3], ["Stars", 1]]);
  assert.deepEqual(result.cues.map(c => c.start_s), [0, 10]);
  assert.deepEqual(result.cues[1], { name: "Blue echo", item_id: 1, receiver: "A", type: "CAKE_500G", start_s: 10, duration_s: 4 });
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|authorization|runtime|target|delay|fireKey|lat"|lng"|122\.001|launchAngle/);
  const end = details(id, { offset: result.next_offset });
  assert.deepEqual(end.frequent_items, result.frequent_items);
  assert.equal(end.cues[1].multiple, 3);
  assert.equal(end.cues[1].shell_number, 7);
  assert.equal(end.next_offset, null);
});

test("manual shows use saved step order and do not invent positions, timing or missing product names", t => {
  const { add, details } = fixture(t);
  const id = add("Sequence", [
    { type: "GENERIC", startTime: 0, stepId: "last", name: "Closing" },
    { type: "COMET", startTime: 50, stepId: "first", zone: "A", itemId: 77, name: "Opening" },
  ], {
    config: '{"showType":"manual_sequence","steps":[{"id":"first"},{"id":"last"}]}',
    locations: '{"A":{"lat":10,"lng":12}}',
  });
  const result = details(id);
  assert.equal(result.duration_s, null);
  assert.equal(result.cue_starts_by_tenth, null);
  assert.equal(result.receivers[0].audience_x, null);
  assert.equal(result.frequent_items[0].name, null);
  assert.deepEqual(result.cues.map(c => [c.name, c.step, c.start_s]), [["Opening", 1, undefined], ["Closing", 2, undefined]]);
});

test("rack and fused cues count linked products once per cue and never return their raw configuration", t => {
  const { db, add, details } = fixture(t);
  const id = add("Mixed", [
    { type: "RACK_SHELLS", rackId: 5, rackCells: ["0_0"], fireableItem: { private: "PRIVATE" } },
    { type: "RACK_SHELLS", fireableItem: { cellData: { shellId: "2", shellNumber: 4, fuse: "PRIVATE" } } },
    { type: "FUSED_LINE", steps: [{ itemId: 1, segmentId: "blue" },
      { fusedShellLine: { shells: [{ id: 2 }, { id: 2 }], other: "PRIVATE" } }] },
    { type: "FUSED_AERIAL_LINE", shells: Array.from({ length: 17 }, () => ({ itemId: 2 })) },
  ]);
  db.prepare("INSERT INTO racks VALUES (5, ?, ?)").run(id, '{"0_0":{"shellId":2,"shellNumber":3,"extra":"PRIVATE"}}');
  const result = details(id);
  assert.deepEqual(result.frequent_items.map(i => [i.item_id, i.cue_count]), [[2, 4], [1, 1]]);
  assert.deepEqual(result.cues[0].parts, [{ item_id: 2, shell_number: 3 }]);
  assert.deepEqual(result.cues[1].parts, [{ item_id: 2, shell_number: 4 }]);
  assert.deepEqual(result.cues[2].parts[0], { item_id: 1, segment_id: "blue" });
  assert.equal(result.cues[3].parts.length, 12);
  assert.equal(result.cues[3].part_count, 17);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|rackCells|cellData/);
});

test("a damaged display payload cannot hide other saved shows or leak its contents", t => {
  const { add, search, details } = fixture(t);
  add("Empty", []);
  const id = add("Unreadable", [], { payload: "[PRIVATE" });
  assert.deepEqual(search().shows.map(s => s.cue_count), [null, 0]);
  assert.match(details(id).error, /unreadable/);
  assert.doesNotMatch(JSON.stringify(details(id)), /PRIVATE/);
});
