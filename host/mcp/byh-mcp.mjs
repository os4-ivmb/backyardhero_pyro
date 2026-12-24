#!/usr/bin/env node
// Backyard Hero MCP helper: a local agent launches this over stdio, and it
// passes a few narrow calls to the Backyard Hero host on this computer.
// It has no dependencies and no tool that changes shows, stock or hardware.
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { INVENTORY_TOOLS } from "./inventory-tools.mjs";
import { CORE_TOOLS, handleMessage } from "./protocol.mjs";

export const TOOLS = [...CORE_TOOLS, ...INVENTORY_TOOLS];

// Only this computer. Remote hosts are out of scope for the helper.
export function hostUrl(value = process.env.BYH_URL || "http://127.0.0.1:1776") {
  const url = new URL(value);
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
    throw new Error("BYH_URL must be an http address on this computer, such as http://127.0.0.1:1776.");
  }
  return url.origin;
}

// The packaged schema check exercises the local protocol without a running app.
// A local description cannot dispatch a tool. Live stdio always goes through
// the authenticated HTTP server, including initialize, tools/list and prompts.
export function handle(message, origin, getToken) {
  if (origin) return relay(message, origin, getToken);
  return handleMessage(message, TOOLS, null, () => ({ error: "Offline tool descriptions only." }));
}

async function relay(message, origin, getToken = () => process.env.BYH_MCP_TOKEN) {
  const failure = text => message?.id === undefined ? null :
    { jsonrpc: "2.0", id: message.id, error: { code: -32000, message: text } };
  try {
    const token = await getToken();
    const response = await fetch(hostUrl(origin) + "/api/mcp", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(30000),
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream",
        ...(token && { Authorization: "Bearer " + token }) },
      body: JSON.stringify(message),
    });
    if (response.status === 202) return null;
    const body = await response.json();
    if (response.status === 401 || response.status === 403) return failure(body.error);
    if (body?.jsonrpc !== "2.0") return failure("Backyard Hero could not process this request.");
    return body;
  } catch (err) {
    // The agent shows the reason. Its log also gets the detail from stderr.
    if (err.reason) {
      console.error(err.reason, err.detail || "");
      return failure(err.reason);
    }
    return failure("Backyard Hero is not running or the connection is unavailable. Check Settings → AI agents.");
  }
}

export async function serveStdio(origin, getToken) {
  const lines = createInterface({ input: process.stdin });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let reply;
    try {
      reply = await handle(JSON.parse(line), origin, getToken);
    } catch {
      reply = { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } };
    }
    if (reply) await new Promise(resolve => process.stdout.write(JSON.stringify(reply) + "\n", resolve));
  }
}

if (process.argv[1] && !process.argv[1].startsWith("-") && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  serveStdio(hostUrl(), () => process.env.BYH_MCP_TOKEN).catch(() => {
    console.error("Backyard Hero helper stopped.");
    process.exitCode = 1;
  });
}
