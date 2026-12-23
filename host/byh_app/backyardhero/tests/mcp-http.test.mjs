import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { serveMcp } from "../src/util/agent/http.js";
import { CORE_TOOLS, PROTOCOLS } from "../src/util/agent/protocol.mjs";
import { inventoryToolDefinitions } from "../src/util/mcp/inventory/index.js";

const tools = [...CORE_TOOLS, ...inventoryToolDefinitions()];
const rpc = (method, params, id = 1) => ({ jsonrpc: "2.0", id, method, params });
const call = (name, args) => rpc("tools/call", { name, arguments: args });

async function request(body, {
  method = "POST", headers, socket, enabled = async () => true,
  invoke = async name => assert.fail(`Unexpected tool dispatch: ${name}`),
} = {}) {
  const req = {
    method, body, socket: { remoteAddress: "127.0.0.1", ...socket },
    headers: { host: "127.0.0.1:1776", "content-type": "application/json; charset=utf-8",
      accept: "application/json, text/event-stream", ...headers },
  };
  const reply = { headers: {} };
  const res = {
    setHeader(name, value) { reply.headers[name.toLowerCase()] = value; },
    status(code) { reply.status = code; return this; },
    json(value) { reply.body = value; },
    end() { reply.body = null; },
  };
  await serveMcp(req, res, { enabled, tools, invoke });
  assert.equal(reply.headers["cache-control"], "no-store");
  assert.equal(reply.headers["mcp-session-id"], undefined);
  return reply;
}

test("bundled stdio and host HTTP use identical MCP protocol implementations", () => {
  const source = path => readFileSync(new URL(path, import.meta.url), "utf8");
  assert.equal(source("../../../mcp/protocol.mjs"), source("../src/util/agent/protocol.mjs"));
});

test("HTTP initialization negotiates versions without creating a session", async () => {
  for (const protocolVersion of [...PROTOCOLS, "unknown"]) {
    const { status, body } = await request(rpc("initialize", { protocolVersion }, 0));
    assert.equal(status, 200);
    assert.equal(body.jsonrpc, "2.0");
    assert.equal(body.id, 0);
    assert.equal(body.result.serverInfo.name, "backyard-hero");
    assert.deepEqual(body.result.capabilities, { tools: {} });
    assert.equal(body.result.protocolVersion, protocolVersion === "unknown" ? PROTOCOLS[0] : protocolVersion);
  }
  const headers = { "mcp-protocol-version": PROTOCOLS[0] };
  const ping = await request(rpc("ping", {}, "probe"), { headers });
  assert.deepEqual(ping.body, { jsonrpc: "2.0", id: "probe", result: {} });
  for (const message of [
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", method: "tools/call", params: { name: "draft_submit" } },
    { jsonrpc: "2.0", id: 1, result: {} },
  ]) {
    const reply = await request(message, { headers });
    assert.equal(reply.status, 202);
    assert.equal(reply.body, null);
  }
});

test("discovery includes core and inventory tools but never an approval action", async () => {
  const { status, body } = await request(rpc("tools/list"));
  assert.equal(status, 200);
  assert.deepEqual(body.result.tools, tools);
  const names = tools.map(t => t.name);
  assert.equal(new Set(names).size, names.length);
  for (const name of ["inventory_search", "draft_submit", "shell_pack_propose", "change_status"]) {
    assert.ok(names.includes(name));
  }
  assert.ok(!names.some(name => /apply|approve|decide|decline/.test(name)));
  for (const name of ["inventory_approve", "unknown_tool", "constructor"]) {
    const reply = await request(call(name));
    assert.equal(reply.status, 200);
    assert.equal(reply.body.error.code, -32602);
  }
  assert.equal((await request(rpc("unknown/method"))).body.error.code, -32601);
});

test("new clients discover the product research, shot timing and manual workflows", async () => {
  const init = await request(rpc("initialize"));
  assert.match(init.body.result.instructions, /except fuse.*watch.*exact product/i);
  const list = await request(rpc("tools/list"));
  const byName = Object.fromEntries(list.body.result.tools.map(t => [t.name, t]));
  assert.match(byName.shell_pack_propose.description, /video.*average.*5 seconds.*numbered descriptions.*box photos/i);
  assert.match(byName.dmx_propose.description, /manual.*asking.*complete channel map/i);
  assert.match(byName.piece_propose.description, /watch.*video.*colored shot timings/i);
  assert.match(byName.visual_propose.description, /video.*piece_propose.*preserve/i);
  assert.deepEqual(byName.piece_propose.inputSchema.required, ["operation", "video", "simulation3d"]);
});

test("a tool call forwards only its arguments and returns MCP text content", async () => {
  const args = { query: "blue ring", min_on_hand: 0 };
  const result = { items: [{ item_id: 5, matching_shell_numbers: [4] }] };
  const reply = await request(call("inventory_search", args), {
    invoke: async (name, input) => {
      assert.equal(name, "inventory_search");
      assert.deepEqual(input, args);
      return result;
    },
  });
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body.result, { isError: false, content: [{ type: "text", text: JSON.stringify(result) }] });
  for (const failure of [{ status: "rejected", errors: ["Unknown item"] }, { error: "Invalid arguments" }]) {
    const failed = await request(call("draft_submit"), { invoke: async () => failure });
    assert.equal(failed.status, 200);
    assert.equal(failed.body.result.isError, true);
    assert.deepEqual(JSON.parse(failed.body.result.content[0].text), failure);
  }
});

test("review links use the local socket and host, ignoring proxy header values", async () => {
  for (const [host, remoteAddress, encrypted] of [
    ["localhost:1818", "::ffff:127.0.0.1", false], ["[::1]:1844", "::1", true],
  ]) {
    const origin = (encrypted ? "https://" : "http://") + host;
    const reply = await request(call("shell_pack_propose", { operation: "create", pack_size: 4, shells: [] }), {
      socket: { remoteAddress, encrypted },
      headers: { host, origin, "x-forwarded-host": "other.invalid", "x-forwarded-proto": "http" },
      invoke: async () => ({ change_id: "pack-1", review_path: "/inventory-review/pack-1" }),
    });
    assert.equal(reply.status, 200);
    assert.deepEqual(JSON.parse(reply.body.result.content[0].text), {
      change_id: "pack-1", review_url: origin + "/inventory-review/pack-1",
    });
  }
});

test("disabling agent access after initialization blocks discovery and calls immediately", async () => {
  let active = true;
  const enabled = async () => active;
  assert.equal((await request(rpc("initialize"), { enabled })).status, 200);
  active = false;
  for (const message of [rpc("initialize"), rpc("tools/list"), call("planning_context"), call("visual_propose")]) {
    const reply = await request(message, { enabled });
    assert.equal(reply.status, 403);
    assert.match(reply.body.error, /access is off/i);
  }
});

test("nonlocal peers, untrusted hosts and mismatched browser origins cannot invoke tools", async () => {
  for (const options of [
    { socket: { remoteAddress: "192.0.2.5" }, headers: { "x-forwarded-for": "127.0.0.1" } },
    { socket: { remoteAddress: undefined } },
    ...[undefined, "localhost.invalid", "127.0.0.1@other.invalid", "localhost:0", "[::1]:65536"]
      .map(host => ({ headers: { host } })),
    ...["null", "https://other.invalid", "http://127.0.0.1:8888", "https://127.0.0.1:1776"]
      .map(origin => ({ headers: { origin } })),
  ]) {
    const reply = await request(call("planning_context"), options);
    assert.equal(reply.status, 403, JSON.stringify(options));
  }
});

test("HTTP rejects unsupported methods, request media, response media and protocol versions", async () => {
  for (const method of ["GET", "DELETE"]) {
    const reply = await request(null, { method, headers: { accept: "text/event-stream" } });
    assert.equal(reply.status, 405);
    assert.equal(reply.headers.allow, "POST");
    assert.equal(reply.body, null);
  }
  for (const [headers, status] of [
    [{ "content-type": undefined }, 415], [{ "content-type": "text/plain" }, 415],
    [{ accept: "text/event-stream" }, 406], [{ "mcp-protocol-version": "unknown" }, 400],
  ]) assert.equal((await request(call("inventory_search"), { headers })).status, status);
});

test("malformed messages and parameters never reach the tool dispatcher", async () => {
  for (const body of [null, [rpc("ping")], { jsonrpc: "1.0", method: "ping", id: 1 }, rpc("ping", {}, null), rpc(42)]) {
    const reply = await request(body);
    assert.equal(reply.status, 400);
    assert.equal(reply.body.error.code, -32600);
    assert.equal(reply.body.id, null);
  }
  for (const body of [rpc("tools/call", []), rpc("tools/call", {}), call("inventory_details", [])]) {
    const reply = await request(body);
    assert.equal(reply.status, 200);
    assert.equal(reply.body.error.code, -32602);
  }
});
