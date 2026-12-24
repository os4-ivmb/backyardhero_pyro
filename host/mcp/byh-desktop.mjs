// Stdio helper for an agent paired with the desktop app.
//
// On Windows, Electron always reports stdin as closed in an app process, so
// a helper running there exits before its first request and shows no error.
// Agents on Windows start this file with ELECTRON_RUN_AS_NODE=1, which reads
// stdin normally. The OS key store needs an app process, so a short-lived
// one reads the key (see desktop/src/agentHelper.js).
import { execFile } from "node:child_process";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { serveStdio } from "./byh-mcp.mjs";

const ORIGIN = "http://127.0.0.1:1776";

export function serveDesktop(base, readToken, origin = ORIGIN) {
  return serveStdio(origin, async () => {
    // Avoid sending a credential to a different service using the app port
    // while BYH is closed. Re-read both files after restarts and rotations.
    const instance = await readFile(path.join(base, "run", "agent-instance"), "utf8");
    const who = await fetch(origin + "/api/whoami", { redirect: "error", signal: AbortSignal.timeout(4000) });
    if (!who.ok || !instance || (await who.json()).instance !== instance) throw new Error("Wrong host");
    return readToken();
  });
}

async function askApp(id) {
  const { ELECTRON_RUN_AS_NODE, ...env } = process.env;
  const { stdout } = await promisify(execFile)(process.execPath, ["--byh-mcp-key", id],
    { env, windowsHide: true, timeout: 20000 });
  const [token] = stdout.match(/byh_[A-Za-z0-9_-]{43}/) || [];
  if (!token) throw new Error("No key");
  return token;
}

// Starting an app process takes a moment, so ask again only when the key file
// changes. A revoked connection has no file.
export function keyReader(base, id, ask = askApp) {
  let token, saved;
  return async () => {
    const { mtimeMs } = await stat(path.join(base, "agent-keys", id));
    if (!token || mtimeMs !== saved) {
      token = await ask(id);
      saved = mtimeMs;
    }
    return token;
  };
}

if (process.argv[1] && !process.argv[1].startsWith("-") && await realpath(process.argv[1]).catch(() => null) === await realpath(fileURLToPath(import.meta.url))) {
  const [id, base] = process.argv.slice(2);
  serveDesktop(base, keyReader(base, id)).catch(() => {
    console.error("Backyard Hero helper stopped.");
    process.exitCode = 1;
  });
}
