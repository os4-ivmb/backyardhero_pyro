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

async function callTool(origin, name, args) {
  let response;
  try {
    response = await fetch(`${origin}/api/agent`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(30000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tool: name, arguments: args }),
    });
  } catch (error) {
    const reason = error.name === "TimeoutError" ? "did not answer in time" : "is not running";
    return { error: `Backyard Hero ${reason} at ${origin}. Ask the user to open it, then try again.` };
  }
  const body = await response.json().catch(() => null);
  if (!body) return { error: `Backyard Hero at ${origin} does not support this helper. It may need an update.` };
  return body;
}

export function handle(message, origin) {
  return handleMessage(message, TOOLS, origin, (name, args) => callTool(origin, name, args));
}

function main() {
  const origin = hostUrl();
  const send = (message) => message && process.stdout.write(`${JSON.stringify(message)}\n`);
  createInterface({ input: process.stdin }).on("line", async (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    }
    send(await handle(message && typeof message === "object" ? message : {}, origin));
  });
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
