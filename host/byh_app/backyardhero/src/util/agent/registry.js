import { existsSync, closeSync, openSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { CONFIG_DIR } from "@/util/paths";
import { connectionStore } from "./connections.js";

const filename = path.join(CONFIG_DIR, "agent-connections.sqlite");
export function accessEnabled() {
  return existsSync(filename) && registry().access().enabled;
}

let store;
export function registry() {
  if (!store) {
    // Restrict a new registry before SQLite writes names or credential hashes.
    closeSync(openSync(filename, "a", 0o600));
    const db = new Database(filename);
    db.pragma("busy_timeout = 5000");
    store = connectionStore(db);
  }
  return store;
}

export async function authenticateAgent(header) {
  return registry().authenticate(header);
}
