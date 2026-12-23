import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Electron supplies a fresh private key to its child server on every launch.
// A standalone browser instead proves access to the host's config directory.
// Never return the key over HTTP, even on the local relay.
export function managerKey(directory, env = process.env) {
  if (env.BYH_MCP_ADMIN_TOKEN) return env.BYH_MCP_ADMIN_TOKEN;
  if (env.BYH_DESKTOP === "1") return null;
  const file = join(directory, "agent-manager.key");
  try {
    return readFileSync(file, "utf8").trim();
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const key = randomBytes(32).toString("base64url");
  try {
    writeFileSync(file, key + "\n", { mode: 0o600, flag: "wx" });
    return key;
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    return readFileSync(file, "utf8").trim();
  }
}
