// Local inventory proposals are deliberately separate from the inventory,
// device-type and profile tables. Only the BYH review route calls apply().
import { randomUUID } from "node:crypto";
import { notifyChanges } from "../../util/agent/notifications.js";
import { readShowRecord, saveShowEdit, undoShowEdit } from "./showEdits.js";

const lifetime = 24 * 60 * 60 * 1000;

function references(db, itemId) {
  const shows = new Set();
  const racks = new Set();
  const matches = value => value != null && String(value) === String(itemId);
  const parse = data => {
    try { return JSON.parse(data); } catch { return null; }
  };
  const uses = cue => matches(cue?.itemId) || matches(cue?.shellId) ||
    [cue?.steps, cue?.shells, cue?.fireableItem?.cellData].some(parts =>
      (Array.isArray(parts) ? parts : [parts]).some(p => matches(p?.itemId) || matches(p?.shellId)));
  for (const row of db.prepare("SELECT id, display_payload FROM Show").iterate()) {
    const cues = parse(row.display_payload);
    if (Array.isArray(cues) && cues.some(uses)) shows.add(row.id);
  }
  for (const row of db.prepare("SELECT id, show_id, cells FROM racks").iterate()) {
    if (Object.values(parse(row.cells) || {}).some(cell => matches(cell?.shellId))) {
      shows.add(row.show_id);
      racks.add(row.id);
    }
  }
  return { show_ids: [...shows], rack_ids: [...racks] };
}

export function inventoryStore(db) {
  const readItem = db.prepare("SELECT * FROM inventory WHERE id = ?");
  const readTypes = db.prepare("SELECT data FROM DmxDeviceTypes");
  const types = () => readTypes.all().map(row => JSON.parse(row.data));
  const exists = () => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='McpInventoryReview'").get();
  const read = id => {
    const row = exists() && db.prepare("SELECT * FROM McpInventoryReview WHERE id = ? AND expires > ?").get(id, Date.now());
    if (!row) return null;
    return { ...row, entries: JSON.parse(row.entries) };
  };
  return {
    item: id => readItem.get(id) ?? null,
    profile: id => db.prepare("SELECT * FROM inventoryFiringProfile WHERE inventory_id=?").get(id) ?? null,
    list: () => db.prepare("SELECT * FROM inventory ORDER BY id").iterate(),
    types,
    show: id => readShowRecord(db, id),
    receivers: () => Object.fromEntries(db.prepare("SELECT * FROM Receivers").all().map(row => [row.id, {
      label: row.label, type: row.type, enabled: row.enabled !== 0, cues: JSON.parse(row.cues_data || "{}"),
      ...(row.fixtures != null && { fixtures: JSON.parse(row.fixtures) || [] }),
    }])),
    saveShowEdit: (before, after) => saveShowEdit(db, before, after),
    undoShowEdit: id => undoShowEdit(db, id),
    references: id => references(db, id),
    read,
    pending() {
      if (!exists()) return [];
      // Extract just the labels. Avoid loading large effects to draw the inbox.
      return db.prepare(`SELECT r.id, r.kind, r.expires, min(json_extract(e.value,'$.label')) AS label, count(*) AS count
        FROM McpInventoryReview r, json_each(r.entries) e
        WHERE r.expires > ? AND json_extract(e.value,'$.status')='pending'
        GROUP BY r.id ORDER BY r.expires DESC`).all(Date.now());
    },
    enqueue(client, kind, entries) {
      const json = JSON.stringify(entries);
      if (Buffer.byteLength(json) > 2 * 1024 * 1024) throw new Error("Split this proposal into batches under 2 MiB.");
      const now = Date.now();
      let inserted = false;
      const review = db.transaction(() => {
        db.exec(`CREATE TABLE IF NOT EXISTS McpInventoryReview (
          id TEXT PRIMARY KEY, client TEXT NOT NULL, kind TEXT NOT NULL, entries TEXT NOT NULL, expires INTEGER NOT NULL
        )`);
        db.prepare("DELETE FROM McpInventoryReview WHERE expires <= ?").run(now);
        const existing = db.prepare("SELECT id FROM McpInventoryReview WHERE client=? AND kind=? AND entries=?")
          .get(client, kind, json);
        if (existing) return read(existing.id);
        if (db.prepare("SELECT count(*) FROM McpInventoryReview WHERE client=?").pluck().get(client) >= 500) {
          throw new Error("Too many inventory reviews for this client today.");
        }
        const id = randomUUID();
        db.prepare("INSERT INTO McpInventoryReview VALUES (?, ?, ?, ?, ?)").run(id, client, kind, json, now + lifetime);
        inserted = true;
        return read(id);
      }).immediate();
      if (inserted && entries.some(entry => entry.status === "pending")) notifyChanges("reviews");
      return review;
    },
    // Reading the live rows, checking the reviewed revisions, applying a
    // selection and recording the outcome all share the same write lock.
    decide(id, fn) {
      return db.transaction(() => {
        const review = read(id);
        if (!review) throw new Error("Review not found or expired.");
        fn(review);
        db.prepare("UPDATE McpInventoryReview SET entries=? WHERE id=?").run(JSON.stringify(review.entries), id);
        return review;
      }).immediate();
    },
    // Inside decide() this is a savepoint: a failure undoes only its own writes.
    attempt: fn => db.transaction(fn)(),
    apply(kind, { before, after, shot_profile }) {
      if (kind === "dmx_propose") {
        const row = { id: after.id, manufacturer: after.manufacturer, model: after.model,
          kind: after.kind, data: JSON.stringify(after) };
        if (before) {
          db.prepare(`UPDATE DmxDeviceTypes SET manufacturer=@manufacturer, model=@model, kind=@kind,
            data=@data, updated_at=CURRENT_TIMESTAMP WHERE id=@id`).run(row);
        } else {
          db.prepare(`INSERT INTO DmxDeviceTypes (id,manufacturer,model,kind,data)
            VALUES (@id,@manufacturer,@model,@kind,@data)`).run(row);
        }
        return after.id;
      }
      const metadata = JSON.stringify(after.metadata);
      if (kind === "visual_propose") {
        db.prepare("UPDATE inventory SET metadata=? WHERE id=?").run(metadata, before.id);
        return before.id;
      }
      if (kind === "stock_propose") {
        db.prepare("UPDATE inventory SET available_ct=?, unit_cost=? WHERE id=?").run(after.available_ct, after.unit_cost, before.id);
        return before.id;
      }
      if (kind !== "shell_pack_propose" && kind !== "piece_propose") throw new Error("This review cannot change inventory.");
      if (before && kind === "shell_pack_propose") {
        db.prepare("UPDATE inventory SET name=?, fuse_delay=?, lift_delay=?, metadata=? WHERE id=?")
          .run(after.name, after.fuse_delay, after.lift_delay, metadata, before.id);
        return before.id;
      }
      let id = before?.id;
      if (before) {
        db.prepare("UPDATE inventory SET metadata=? WHERE id=?").run(metadata, id);
      } else {
        id = db.prepare(`INSERT INTO inventory (name,type,duration,fuse_delay,lift_delay,color,metadata,
          youtube_link,youtube_link_start_sec,available_ct,source) VALUES (?,?,?,?,?,?,?,?,?,0,'user_created')`)
          .run(after.name, after.type, after.duration, after.fuse_delay ?? null, after.lift_delay, after.color,
            metadata, after.youtube_link, after.youtube_link_start_sec).lastInsertRowid;
      }
      if (shot_profile) {
        const windows = JSON.stringify(shot_profile.windows_ms);
        if (shot_profile.action === "replace") {
          const written = db.prepare("UPDATE inventoryFiringProfile SET shot_timestamps=? WHERE inventory_id=?").run(windows, id);
          if (!written.changes) throw new Error("The shot profile changed. Request a new proposal.");
        } else {
          db.prepare(`INSERT INTO inventoryFiringProfile (inventory_id,youtube_link,youtube_link_start_sec,shot_timestamps)
            VALUES (?,?,?,?)`).run(id, after.youtube_link || "", Math.trunc(Number(after.youtube_link_start_sec) || 0), windows);
        }
      }
      return id;
    },
  };
}
