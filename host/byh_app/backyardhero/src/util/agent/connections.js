import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { clients, permissions, needsInventory } from "./permissions.js";

const id = z.uuid();
const settings = {
  name: z.string().trim().min(1).max(60).regex(/^[^\x00-\x1f\x7f]+$/),
  scopes: z.array(z.enum(Object.keys(permissions))).min(1).max(Object.keys(permissions).length)
    .refine(values => new Set(values).size === values.length &&
      (values.includes("inventory") || !values.some(scope => needsInventory.includes(scope)))),
};
const action = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("list") }),
  z.strictObject({ action: z.literal("authentication"), required: z.boolean() }),
  z.strictObject({ action: z.literal("access"), enabled: z.boolean() }),
  z.strictObject({ action: z.literal("create"), client: z.enum(Object.keys(clients)), ...settings }),
  z.strictObject({ action: z.literal("edit"), id, ...settings }),
  z.strictObject({ action: z.literal("pause"), id, paused: z.boolean() }),
  z.strictObject({ action: z.literal("rotate"), id }),
  z.strictObject({ action: z.literal("revoke"), id }),
]);

const digest = value => createHash("sha256").update(value).digest("hex");
const issue = () => "byh_" + randomBytes(32).toString("base64url");

// Never use the public instance identifier or the system configuration for management.
export function isManager(header, secret) {
  if (!secret || typeof header !== "string") return false;
  return timingSafeEqual(Buffer.from(digest(header)), Buffer.from(digest("Bearer " + secret)));
}

// Keep grants outside the show database. Restoring an old show backup must
// never restore a revoked credential or enable MCP on another installation.
export function connectionStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS access (id INTEGER PRIMARY KEY CHECK (id = 1), enabled INTEGER NOT NULL, auth_required INTEGER NOT NULL DEFAULT 1);
    INSERT OR IGNORE INTO access(id, enabled) VALUES (1, 0);
    CREATE TABLE IF NOT EXISTS connections (
      id TEXT PRIMARY KEY, client TEXT NOT NULL, name TEXT NOT NULL COLLATE NOCASE UNIQUE,
      scopes TEXT NOT NULL, digest TEXT NOT NULL UNIQUE, paused INTEGER NOT NULL DEFAULT 0,
      last_used INTEGER
    );
  `);

  const settings = db.prepare("SELECT enabled, auth_required FROM access WHERE id=1");
  const find = db.prepare("SELECT id, scopes, paused, last_used FROM connections WHERE digest=?");
  const touch = db.prepare("UPDATE connections SET last_used=? WHERE id=?");
  const list = db.prepare("SELECT id, client, name, scopes, paused, last_used FROM connections ORDER BY rowid");
  const access = () => {
    const row = settings.get();
    return { enabled: row.enabled === 1, required: row.auth_required !== 0 };
  };
  const snapshot = () => ({
    ...access(),
    connections: list.all().map(r => ({ ...r, scopes: JSON.parse(r.scopes), paused: Boolean(r.paused) })),
  });

  function authenticate(header) {
    const { enabled, required } = access();
    if (!enabled) return { status: 403, error: "Agent access is off. Turn it on in Backyard Hero under Settings → AI agents." };
    // Explicitly supplied credentials still obey their grants, even in open mode.
    if (!required && header === undefined) return { id: "local", scopes: Object.keys(permissions) };
    const match = typeof header === "string" && /^Bearer (byh_[A-Za-z0-9_-]{43})$/i.exec(header);
    const row = match && find.get(digest(match[1]));
    if (!row) return { status: 401, error: "Connect this agent in Backyard Hero under Settings → AI agents." };
    if (row.paused) return { status: 403, error: "This agent is paused in Backyard Hero." };
    const now = Date.now();
    if (!row.last_used || now - row.last_used >= 1000) touch.run(now, row.id);
    return { id: row.id, scopes: JSON.parse(row.scopes) };
  }

  const change = db.transaction(op => {
    let token, target = op.id;
    if (op.action === "access") {
      db.prepare("UPDATE access SET enabled=? WHERE id=1").run(+op.enabled);
    } else if (op.action === "authentication") {
      db.prepare("UPDATE access SET auth_required=? WHERE id=1").run(+op.required);
    } else if (op.action === "create") {
      if (!access().enabled) return { error: "Turn on agent access first." };
      target = randomUUID();
      token = issue();
      db.prepare("INSERT INTO connections(id, client, name, scopes, digest) VALUES(?,?,?,?,?)")
        .run(target, op.client, op.name, JSON.stringify(op.scopes), digest(token));
    } else if (op.action !== "list") {
      if (!db.prepare("SELECT 1 FROM connections WHERE id=?").get(target)) return { error: "Connection no longer exists." };
      switch (op.action) {
        case "edit":
          db.prepare("UPDATE connections SET name=?, scopes=? WHERE id=?").run(op.name, JSON.stringify(op.scopes), target);
          break;
        case "pause":
          db.prepare("UPDATE connections SET paused=? WHERE id=?").run(+op.paused, target);
          break;
        case "rotate":
          token = issue();
          db.prepare("UPDATE connections SET digest=?, last_used=NULL WHERE id=?").run(digest(token), target);
          break;
        case "revoke":
          db.prepare("DELETE FROM connections WHERE id=?").run(target);
          break;
      }
    }
    return { ...snapshot(), ...(token && { token, id: target }) };
  });

  function manage(input) {
    const parsed = action.safeParse(input);
    if (!parsed.success) return { error: "Check the name and permissions for this connection." };
    try {
      return change(parsed.data);
    } catch (err) {
      if (err.code === "SQLITE_CONSTRAINT_UNIQUE") return { error: "Choose a different connection name." };
      throw err;
    }
  }
  return { authenticate, manage, access };
}
