import test from "node:test";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { colorName, itemDetails, planningContext, searchInventory, COLOR_NAMES } from "../src/util/agent/library.js";
import { checkDraft, draftToConversion } from "../src/util/agent/draft.js";
import { parseArguments, schemas } from "../src/util/agent/schema.js";
import { agentAccess, withAgentAccess } from "../src/util/agent/access.js";
import { connectInfo } from "../src/util/agent/connect.js";
import { BaseShowConverter } from "../src/util/showImport/BaseShowConverter.js";
import { TOOLS, handle, hostUrl } from "../../../mcp/byh-mcp.mjs";

const effect = (color) => JSON.stringify({ manufacturer: "Example", simulation3d: { version: 2, timeline: [{ id: "a", at: 0, style: "willow", colors: [color] }] } });
const inventory = [
  { id: 1, name: "Golden Arc", type: "CAKE_200G", duration: 10, available_ct: 4, unit_cost: 18, metadata: effect("#FFBC4B") },
  { id: 2, name: "Mystery", type: "CAKE_500G", duration: null, available_ct: 1, unit_cost: null, metadata: null },
  { id: 3, name: "Night Garden", type: "AERIAL_SHELL", fuse_delay: 2, lift_delay: 1, available_ct: 1, unit_cost: 5,
    metadata: JSON.stringify({ pack_shell_data: { shells: [{ number: 4, description: "Blue ring", colors: ["#55A1FF"], effects: ["RING"] }] } }) },
  { id: 4, name: "Visco", type: "FUSE", available_ct: 9 },
  { id: 5, name: "Sold Out", type: "CAKE_200G", duration: 9, available_ct: 0, unit_cost: 3, metadata: effect("#FFBC4B") },
];
const profiles = [{ inventory_id: 1, shot_timestamps: "[[0,500,null],[1000,1500,\"#ff0000\"]]" }];
const rx = (id, n, extra) => ({ id, label: id, type: "BKYD_TS_24_1", enabled: true, fixtures: null, cues_data: { [id]: Array.from({ length: n }, (_, i) => i + 1) }, ...extra });
const receivers = [rx("RX10", 8, { label: "Left" }), rx("RX9", 16), rx("RX1", 8, { enabled: false }),
  rx("RX2", 8, { fixtures: [] }), rx("B1", 4, { type: "BILUSOCN_433_TX_ONLY" })];
const cue = (over) => ({ item_id: 1, start_s: 5, receiver: "RX10", cue: 1, ...over });
const check = (cues, over) => checkDraft({ name: "Test", cues, ...over }, { inventory, receivers });
const search = (args) => searchInventory(inventory, profiles, parseArguments("inventory_search", args).data);

test("colors are grouped into the names an agent can search for", () => {
  const named = { "#FFBC4B": "gold", "#FFD700": "gold", "#FFA500": "orange", "#FFFF00": "yellow", "#FF0000": "red", "#8B0000": "red",
    "#0000FF": "blue", "#55A1FF": "blue", "#800080": "purple", "#FF6BBC": "pink", "#008000": "green", "#C0C0C0": "silver", "#FFFFFF": "white" };
  for (const [hex, name] of Object.entries(named)) assert.equal(colorName(hex), name, hex);
  assert.equal(colorName("nope"), null);
});

test("planning context lists only receivers the import flow can use", () => {
  const context = planningContext(inventory, profiles, receivers);
  assert.deepEqual(context.receivers.map((r) => [r.receiver, r.cues]), [["RX9", 16], ["RX10", 8]]);
  assert.equal(context.total_cue_slots, 24);
  assert.equal(context.inventory.FUSE, undefined);
  assert.deepEqual(context.inventory.CAKE_200G, { items: 2, items_in_stock: 1, on_hand: 4, with_timing: 1, unpriced: 0 });
});

test("only configured fixtures on enabled receivers offer the DMX option without adding cue slots", () => {
  const lights = rx("RX20", 8, { fixtures: [{ id: "private-light", address: 12, type: "example/par" }] });
  const base = planningContext(inventory, profiles, receivers);
  assert.equal(base.has_dmx_fixtures, false);
  assert.equal(planningContext([], [], [{ ...lights, enabled: false }]).has_dmx_fixtures, false);
  const context = planningContext(inventory, profiles, [...receivers, lights]);
  assert.deepEqual(context, { ...base, has_dmx_fixtures: true });
  assert.doesNotMatch(JSON.stringify(context), /private-light|example\/par/);
  assert.ok(parseArguments("draft_submit", { name: "Test", cues: [cue()], fixtures: [] }).errors);
});

test("search filters on known values, skips empty stock and pages", () => {
  assert.deepEqual(search({}).items.map((i) => i.item_id), [1, 2, 3]);
  assert.deepEqual(search({ min_on_hand: 0, colors: ["gold"] }).items.map((i) => i.item_id), [1, 5]);
  assert.deepEqual(search({ duration_s: [1, 60] }).items.map((i) => i.item_id), [1]);
  assert.deepEqual(search({ max_unit_cost: 100 }).items.map((i) => i.item_id), [1, 3]);
  assert.deepEqual(search({ query: "blue RING" }).items.map((i) => i.item_id), [3]);
  assert.deepEqual(search({ has_timing: true }).items.map((i) => i.shot_count), [2]);
  const page = search({ limit: 2 });
  assert.deepEqual([page.total, page.items.length, page.next_offset], [3, 2, 2]);
  assert.equal(search({ limit: 2, offset: 2 }).next_offset, null);
});

test("details return timing, effects and shells, and name missing items", () => {
  const { items, missing_item_ids: missing } = itemDetails(inventory, profiles, [1, 3, 99]);
  assert.deepEqual(items[0].timing.windows_ms, [[0, 500], [1000, 1500, "#ff0000"]]);
  assert.equal(items[0].effects.blocks[0].style, "willow");
  assert.equal(items[1].shells[0].number, 4);
  assert.deepEqual(missing, ["99"]);
});

test("agent video references expose only a video ID and timing data", () => {
  const item = { ...inventory[0], youtube_link: "https://www.youtube.com/watch?v=abcdefghijk&private=ignored",
    youtube_link_start_sec: 12, metadata: JSON.stringify({ simulationVideo: { videoId: "abcdefghijk", offset: 0.25 } }) };
  const lookup = row => itemDetails([row], [], [item.id]).items[0].video;
  assert.deepEqual(lookup(item), { youtube_id: "abcdefghijk", start_s: 12, offset_s: 0.25 });
  assert.equal(lookup({ ...item, youtube_link: "/private/clip.mp4" }), undefined);
});

test("a draft that fits reports slots, cost and stock", () => {
  const { ok, errors, summary, resolutions } = check([cue({ multiple: 2 }), cue({ cue: 2, item_id: 2, receiver: "left" })].map((c) => ({ ...c, receiver: "left" })));
  assert.deepEqual(errors, []);
  assert.ok(ok);
  assert.deepEqual(resolutions, { left: "RX10" });
  assert.equal(summary.cue_slots_used, 2);
  assert.equal(summary.cue_slots_available, 8);
  assert.equal(summary.known_cost, 36);
  assert.equal(summary.unpriced_cues, 1);
  assert.deepEqual(summary.stock[0], { item_id: 1, name: "Golden Arc", used: 2, on_hand: 4 });
});

test("every problem in a draft is reported at once", () => {
  const { ok, errors } = check([
    cue({ multiple: 3 }), cue({ multiple: 2 }), cue({ cue: 9 }), cue({ item_id: 99, cue: 3 }),
    cue({ item_id: 4, cue: 4 }), cue({ item_id: 3, cue: 5, shell_number: 7 }), cue({ item_id: 2, receiver: "Roof", cue: 1 }),
    cue({ item_id: 3, receiver: "Left", cue: 6 }),
  ]);
  assert.equal(ok, false);
  assert.deepEqual(new Set(errors.map((e) => e.code)), new Set(["SLOT_CONFLICT", "CUE_OUT_OF_RANGE", "UNKNOWN_ITEM",
    "UNKNOWN_SHELL", "UNKNOWN_RECEIVER", "DUPLICATE_RECEIVER", "STOCK_SHORT"]));
  const short = errors.find((e) => e.code === "STOCK_SHORT");
  assert.deepEqual([short.needed, short.on_hand, short.short_by, short.cue_indexes], [6, 4, 2, [0, 1, 2]]);
});

test("a planned receiver is checked against its stated size and left for the user to map", () => {
  const planned = { receivers: [{ receiver: "Roof", cues: 8 }] };
  const good = check([cue({ receiver: "Roof" })], planned);
  assert.ok(good.ok);
  assert.deepEqual(good.summary.receivers_to_map, ["Roof"]);
  assert.deepEqual(good.resolutions, { Roof: "" });
  assert.equal(check([cue({ receiver: "Roof", cue: 9 })], planned).errors[0].code, "CUE_OUT_OF_RANGE");
});

test("a reviewed draft becomes a show by item id, even when names repeat", () => {
  const twins = Object.fromEntries([{ ...inventory[0], id: 1 }, { ...inventory[0], id: 7, duration: 20 }, inventory[2]].map((i) => [i.id, i]));
  const conversion = draftToConversion({ name: "Test", cues: [
    cue({ item_id: 7, multiple: 2 }), cue({ item_id: 1, cue: 10, receiver: "RX9" }), cue({ item_id: 3, cue: 2, shell_number: 4 }),
  ] }, twins);
  assert.deepEqual(conversion.receivers.map((r) => [r.key, r.neededCues]), [["RX9", 16], ["RX10", 8]]);
  const build = (inventoryById) => BaseShowConverter.buildShowPayload({
    conversion, resolutions: { RX9: "RX9", RX10: "RX10" }, name: "Test", authorization_code: "x", protocol: "p",
    itemMatches: { "Golden Arc": 1 }, inventoryById, audioFile: { tracks: [] },
  });
  const show = build(twins);
  const items = JSON.parse(show.display_payload);
  assert.deepEqual(items.map((i) => [i.itemId, i.duration, i.multiple, i.shellNumber]), [[7, 20, 2, undefined], [1, 10, undefined, undefined], [3, 1, undefined, 4]]);
  assert.equal(items[2].delay, 3);
  assert.equal(items[2].name, "Night Garden #4");
  assert.ok(items.every((i) => i.importSource === "agent"));
  assert.deepEqual(show.audioFile, { tracks: [] });
  assert.throws(() => build({ 1: twins[1] }), /no longer in your inventory/);
});

test("the helper describes exactly the arguments the host accepts", () => {
  assert.deepEqual(TOOLS.map((t) => t.name), Object.keys(schemas));
  const unwrap = (s) => { while (s.def?.innerType) s = s.def.innerType; return s; };
  const compare = (json, zod, at) => {
    zod = unwrap(zod);
    if (json.type === "array" && zod.element) return compare(json.items, zod.element, `${at}[]`);
    if (json.type !== "object") return;
    assert.deepEqual(Object.keys(json.properties).sort(), Object.keys(zod.shape).sort(), at);
    for (const [key, value] of Object.entries(json.properties)) {
      assert.equal((json.required || []).includes(key), !zod.shape[key].safeParse(undefined).success, `${at}.${key} required`);
      compare(value, zod.shape[key], `${at}.${key}`);
    }
  };
  for (const tool of TOOLS) compare(tool.inputSchema, schemas[tool.name], tool.name);
  assert.deepEqual(TOOLS[1].inputSchema.properties.colors.items.enum, COLOR_NAMES);
  assert.equal(parseArguments("draft_submit", { name: "x", cues: [cue({ cue: 0 })] }).errors[0].path, "cues.0.cue");
});

test("the helper only talks to this computer and answers the MCP handshake", async () => {
  assert.equal(hostUrl("http://localhost:1776/x"), "http://localhost:1776");
  for (const bad of ["http://192.168.1.5:1776", "https://example.com", "http://127.0.0.1.example.com"]) assert.throws(() => hostUrl(bad));
  const hello = await handle({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18" } });
  assert.equal(hello.result.protocolVersion, "2025-06-18");
  assert.equal(await handle({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
  assert.equal((await handle({ jsonrpc: "2.0", id: 1, method: "nope" })).error.code, -32601);
  const down = await handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "planning_context" } }, "http://127.0.0.1:1");
  assert.equal(down.error.code, -32000);
  assert.match(down.error.message, /not running/);
});

test("agent access is off until it is turned on, and keeps other settings", () => {
  assert.equal(agentAccess({}), false);
  assert.equal(agentAccess({ system: { agent_access: "true" } }), false);
  const on = withAgentAccess({ system: { dongle_port: "COM3" } }, true);
  assert.equal(agentAccess(on), true);
  assert.equal(on.system.dongle_port, "COM3");
  assert.equal(agentAccess(withAgentAccess(on, false)), false);
});

test("installed apps use HTTP for both CLIs and the bundled runtime for Claude Desktop", () => {
  const execPath = "/Applications/Bob's Apps/Backyard Hero.app/Contents/MacOS/Backyard Hero";
  const helper = "/Applications/Bob's Apps/Backyard Hero.app/Contents/Resources/mcp/byh-mcp.mjs";
  const info = connectInfo({ env: { BYH_MCP_HELPER: helper }, execPath, platform: "darwin" });
  assert.equal(info.bundled && !info.temporary, true);
  assert.deepEqual(JSON.parse(info.json).mcpServers["backyard-hero"],
    { command: execPath, args: [helper], env: { ELECTRON_RUN_AS_NODE: "1" } });
  if (process.platform !== "win32") {
    const words = execFileSync("sh", ["-c", `claude() { printf '%s\\n' "$@"; }; ${info.claudeCode}`], { encoding: "utf8" });
    assert.deepEqual(words.trim().split("\n"), ["mcp", "add", "--transport", "http", "--scope", "user", "backyard-hero",
      "http://127.0.0.1:1776/api/mcp"]);
  }
  const win = connectInfo({ env: { BYH_MCP_HELPER: "C:\\Apps\\Backyard Hero\\resources\\launcher\\agent_launch.py",
    PYTHON_PATH: "C:\\Apps\\Backyard Hero\\resources\\python\\python.exe" },
    execPath: "C:\\Apps\\Backyard Hero\\Backyard Hero.exe", platform: "win32" });
  assert.equal(win.codex, "codex mcp add backyard-hero --url http://127.0.0.1:1776/api/mcp");
  assert.equal(win.claudeCode, info.claudeCode);
  assert.equal(win.codex, info.codex);
  assert.deepEqual(JSON.parse(win.json).mcpServers["backyard-hero"], {
    command: "C:\\Apps\\Backyard Hero\\resources\\python\\python.exe",
    args: ["-ISB", "C:\\Apps\\Backyard Hero\\resources\\launcher\\agent_launch.py", "--manual"], env: {},
  });
});

test("a path that will not last is never offered", () => {
  const at = (execPath, extra) => connectInfo({ env: { BYH_MCP_HELPER: "/x/byh-mcp.mjs", ...extra }, execPath, platform: "darwin" });
  assert.equal(at("/Volumes/Backyard Hero 0.42.18/Backyard Hero.app/Contents/MacOS/Backyard Hero").temporary, true);
  assert.equal(at("/private/var/folders/a/T/AppTranslocation/B/d/Backyard Hero.app/Contents/MacOS/Backyard Hero").temporary, true);
  assert.equal(at("/tmp/.mount_x/byh", { APPIMAGE: "/home/a/byh.AppImage" }).bundled, false);
  for (const info of [at("/Volumes/Backyard Hero/app"), at("/x", { APPIMAGE: "yes" }), connectInfo({ env: {} })]) {
    assert.equal(info.json, undefined);
    assert.equal(info.url, "http://127.0.0.1:1776/api/mcp");
    assert.equal(info.codex, "codex mcp add backyard-hero --url " + info.url);
    assert.equal(info.claudeCode, "claude mcp add --transport http --scope user backyard-hero " + info.url);
  }
});

test("commands use the local app port, including Docker's local relay", () => {
  for (const origin of ["http://127.0.0.1:1777", "http://localhost:3000", "http://[::1]:1776"]) {
    const info = connectInfo({ origin, env: {} });
    assert.equal(info.url, origin + "/api/mcp");
    assert.ok(info.codex.includes(info.url));
    assert.ok(info.claudeCode.includes(info.url));
    assert.ok(!JSON.stringify(info).includes(".mjs"));
  }
  assert.deepEqual(connectInfo({ origin: null, env: { BYH_MCP_HELPER: "/private/helper" } }), { url: null });
});

test("Docker settings on the shared port expose only the host-local URL", () => {
  const info = connectInfo({ origin: null, env: { BYH_DEV_LOOPBACK: "1", BYH_MCP_HELPER: "/private/helper" } });
  assert.equal(info.url, "http://127.0.0.1:1777/api/mcp");
  assert.equal(info.json, undefined);
  assert.equal(info.bundled, false);
  assert.equal(info.codex, "codex mcp add backyard-hero --url " + info.url);
  assert.equal(info.claudeCode, "claude mcp add --transport http --scope user backyard-hero " + info.url);
});
