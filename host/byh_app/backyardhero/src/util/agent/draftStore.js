// Drafts waiting for review, one JSON file each. They stay out of the show
// table, so nothing here can be staged, autosaved or synced.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { DATA_DIR } from "@/util/paths";
import { notifyChanges } from "./notifications.js";

const DIR = path.join(DATA_DIR, "agent_drafts");
const ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const MAX_PENDING = 50;

const fileFor = (id) => (ID.test(String(id)) ? path.join(DIR, `${id}.json`) : null);

function read(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") console.error("Could not read an agent draft:", error.message);
    return null;
  }
}

export function getDraft(id) {
  const file = fileFor(id);
  return file && read(file);
}

export function listDrafts() {
  let names = [];
  try { names = fs.readdirSync(DIR); } catch { /* No draft has been submitted yet. */ }
  return names.filter((n) => n.endsWith(".json") && ID.test(n.slice(0, -5)))
    .map((n) => read(path.join(DIR, n))).filter(Boolean)
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
}

export function addDraft(draft) {
  fs.mkdirSync(DIR, { recursive: true });
  const saved = { id: randomUUID(), created_at: new Date().toISOString(), draft };
  const file = fileFor(saved.id);
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(saved));
  fs.renameSync(`${file}.tmp`, file);
  notifyChanges("drafts");
  return saved;
}

export function removeDraft(id) {
  const file = fileFor(id);
  if (!file || !fs.existsSync(file)) return false;
  fs.rmSync(file);
  notifyChanges("drafts");
  return true;
}
