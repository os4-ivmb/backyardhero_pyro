import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { connectionStore, isManager } from "../src/util/agent/connections.js";
import { permissions, permits } from "../src/util/agent/permissions.js";
import { serveMcp } from "../src/util/agent/http.js";
import { handle, TOOLS } from "../../../mcp/byh-mcp.mjs";

function fixture(t) {
  const db = new Database(":memory:");
  t.after(() => db.close());
  const store = connectionStore(db);
  const manage = (action, opts) => store.manage({ action, ...opts });
  const access = enabled => manage("access", { enabled });
  const create = (name, scopes) => manage("create", { name, scopes, client: "codex" });
  const auth = token => store.authenticate(token && "Bearer " + token);
  return { db, store, auth, manage, access, create };
}

test("management requires its own private key and access defaults fail closed", t => {
  const { db, access, create, manage, auth } = fixture(t);
  assert.deepEqual(manage("list"), { enabled: false, required: true, connections: [] });
  assert.ok(create("Disabled", ["inventory"]).error);
  assert.equal(auth().status, 403);
  access(true);
  assert.equal(auth().status, 401);
  const { id, token } = create("Test", ["inventory"]);
  assert.match(token, /^byh_[-A-Za-z0-9_]{43}$/);
  assert.equal(auth(token).id, id);
  assert.ok(!JSON.stringify(manage("list")).includes(token));
  assert.ok(!JSON.stringify(manage("list")).includes("digest"));
  assert.ok(!db.serialize().includes(Buffer.from(token)));
  assert.equal(isManager("Bearer " + token, "private"), false);
  assert.equal(isManager("Bearer undefined"), false);
  assert.equal(isManager("Bearer private", "private"), true);
  assert.equal(isManager(undefined, "private"), false);
  assert.ok(create("test", ["inventory"]).error);
  for (const scopes of [[], ["unexpected"], ["drafts"], ["inventory", "inventory"], ["changes"]]) {
    assert.ok(create("Bad", scopes).error);
  }
  assert.ok(manage("authentication", { required: "false" }).error);
  assert.ok(manage("edit", { id, scopes: ["inventory"], name: "test", paused: true }).error);
});

test("authentication is independent of global access and explicit credentials never fall back to anonymous", t => {
  const { db, access, create, manage, auth } = fixture(t);
  access(true);
  const { id, token } = create("Local", ["shows"]);
  manage("authentication", { required: false });
  assert.equal(auth().id, "local");
  assert.deepEqual(auth().scopes, Object.keys(permissions));
  assert.deepEqual(auth(token).scopes, ["shows"]);
  assert.equal(auth("wrong").status, 401);
  manage("pause", { id, paused: true });
  assert.equal(auth(token).status, 403);
  assert.equal(auth().id, "local");
  access(false);
  assert.equal(auth().status, 403);
  assert.equal(auth(token).status, 403);
  access(true);
  assert.equal(connectionStore(db).authenticate().id, "local");
  manage("authentication", { required: true });
  assert.equal(auth().status, 401);
  assert.equal(auth(token).status, 403);
  manage("pause", { id, paused: false });
  assert.equal(auth(token).id, id);
});

test("editing, rotating, disabling and revoking take effect on the next request", t => {
  const { access, auth, create, manage } = fixture(t);
  access(true);
  const { token, id } = create("One", ["inventory"]);
  const other = create("Two", ["shows"]);
  assert.deepEqual(auth(token).scopes, ["inventory"]);
  assert.ok(manage("list").connections[0].last_used);
  manage("edit", { id, name: "Changed", scopes: ["shows"] });
  assert.deepEqual(auth(token).scopes, ["shows"]);
  const rotated = manage("rotate", { id });
  assert.equal(rotated.connections[0].last_used, null);
  assert.notEqual(rotated.token, token);
  assert.equal(auth(token).status, 401);
  assert.equal(auth(rotated.token).id, id);
  access(false);
  assert.equal(auth(rotated.token).status, 403);
  access(true);
  assert.equal(auth(rotated.token).id, id);
  manage("revoke", { id });
  assert.equal(auth(rotated.token).status, 401);
  assert.equal(auth(other.token).id, other.id);
  assert.ok(manage("rotate", { id }).error);
});

test("the grant filters tool discovery, prompt discovery and direct calls", async t => {
  const { create, manage, store, access } = fixture(t);
  access(true);
  const { token, id } = create("Show reader", ["shows"]);
  let calls = 0;
  async function request(method, params, header = "Bearer " + token, remoteAddress = "127.0.0.1") {
    const req = {
      method: "POST", socket: { remoteAddress }, body: { id: 1, jsonrpc: "2.0", method, params },
      headers: { host: "localhost", "content-type": "application/json", authorization: header },
    };
    const res = {
      setHeader() {}, status(status) { this.code = status; return this; }, json(data) { this.data = data; },
    };
    await serveMcp(req, res, {
      tools: TOOLS, authenticate: store.authenticate,
      invoke: (name, args, client) => { ++calls; return { name, id: client.id }; },
    });
    return res;
  }
  for (const tool of TOOLS) assert.ok(permits(Object.keys(permissions), tool.name), tool.name);
  assert.equal(permits(Object.keys(permissions), "unknown"), false);
  assert.equal((await request("initialize", {}, null)).code, 401);
  assert.deepEqual((await request("tools/list")).data.result.tools.map(t => t.name), ["show_search", "show_details"]);
  assert.deepEqual((await request("prompts/list")).data.result.prompts, []);
  assert.ok((await request("prompts/get", { name: "show_design" })).data.error);
  for (const name of ["inventory_search", "dmx_propose", "draft_submit", "change_status"]) {
    assert.equal((await request("tools/call", { name })).code, 403);
  }
  assert.equal(calls, 0);
  assert.equal(JSON.parse((await request("tools/call", { name: "show_search" })).data.result.content[0].text).id, id);
  assert.equal(calls, 1);
  manage("authentication", { required: false });
  assert.equal((await request("tools/list", {}, undefined, "192.0.2.50")).code, 403);
  manage("revoke", { id });
  assert.equal((await request("tools/list")).code, 401);
});

test("local development bootstraps a private management key and Electron never falls back to it", async t => {
  const { managerKey } = await import("../src/util/agent/manager.js");
  const fs = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const directory = fs.mkdtempSync(join(tmpdir(), "byh-manager-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  assert.equal(managerKey(directory, { BYH_DESKTOP: "1" }), null);
  assert.equal(managerKey(directory, { BYH_MCP_ADMIN_TOKEN: "configured" }), "configured");
  assert.deepEqual(fs.readdirSync(directory), []);
  const first = managerKey(directory, {});
  assert.equal(first.length, 43);
  assert.equal(managerKey(directory, {}), first);
  assert.equal(managerKey(directory, { BYH_DESKTOP: "1" }), null);
  if (process.platform !== "win32") assert.equal(fs.statSync(join(directory, "agent-manager.key")).mode & 0o777, 0o600);
});

test("stdio uses the current key for discovery and execution without following redirects", async t => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const message = JSON.parse(options.body);
    requests.push({ url, options });
    if (options.headers.Authorization === "Bearer revoked") {
      return Response.json({ error: "Pair this client again." }, { status: 401 });
    }
    return Response.json({ jsonrpc: "2.0", id: message.id, result: { tools: [] } });
  });
  const origin = "http://127.0.0.1:1777";
  let token = "initial";
  const send = method => handle({ jsonrpc: "2.0", id: 1, method }, origin, () => token);
  await send("initialize");
  token = "rotated";
  assert.deepEqual((await send("tools/list")).result.tools, []);
  token = "revoked";
  assert.match((await send("tools/call")).error.message, /pair/i);
  token = undefined;
  await send("ping");
  assert.deepEqual(requests.map(r => r.options.headers.Authorization),
    ["Bearer initial", "Bearer rotated", "Bearer revoked", undefined]);
  for (const { url, options } of requests) {
    assert.equal(url, origin + "/api/mcp");
    assert.equal(options.redirect, "error");
    assert.doesNotMatch(options.body, /initial"|rotated|revoked|Bearer/);
  }
});

test("losing proposal permissions also blocks the corresponding review status", async t => {
  const { inventoryTool } = await import("../src/util/mcp/inventory/index.js");
  const db = new Database(":memory:");
  t.after(() => db.close());
  const { inventoryStore } = await import("../src/data/sqlite/mcpInventory.js");
  db.exec("CREATE TABLE inventory (id INTEGER PRIMARY KEY); CREATE TABLE DmxDeviceTypes (data TEXT)");
  const { id: reviewId } = inventoryStore(db).enqueue("one", "dmx_propose", []);
  const status = (client, grant) => inventoryTool(db, "change_status", { change_id: reviewId }, client, ["inventory", grant]);
  assert.equal(status("one", "dmx").change_id, reviewId);
  assert.throws(() => status("one", "changes"), /not found/);
  assert.throws(() => status("two", "dmx"), /not found/);
});
