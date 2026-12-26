// Saving and undoing approved show edits. Callers hold the write lock.
const keepDays = 30;
const rackColumns = ["name", "x_rows", "x_spacing", "y_rows", "y_spacing", "cells", "fuses"];
const showColumns = ["duration", "display_payload", "receiver_locations", "receiver_labels", "show_receivers"];

const exists = db => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='McpShowEdit'").get();
const versionOf = value => Number.parseInt(value, 10) || 1;

export function readShowRecord(db, id) {
  const show = db.prepare("SELECT * FROM Show WHERE id=?").get(id);
  return show ? { show, racks: db.prepare("SELECT * FROM racks WHERE show_id=? ORDER BY id").all(id) } : null;
}

// The builder saves the whole show as its own version plus one. Skipping a
// number means a builder that hasn't seen this edit can be told apart.
function writeShow(db, id, fields, current) {
  const version = versionOf(current) + 2;
  db.prepare(`UPDATE Show SET ${showColumns.map(c => `${c}=@${c}`).join(", ")}, version=@version WHERE id=@id`)
    .run({ ...fields, id, version: String(version) });
  return version;
}

export function saveShowEdit(db, before, after) {
  db.exec(`CREATE TABLE IF NOT EXISTS McpShowEdit (
    id INTEGER PRIMARY KEY AUTOINCREMENT, show_id INTEGER NOT NULL, show_created TEXT, version INTEGER NOT NULL,
    before TEXT NOT NULL, saved INTEGER NOT NULL
  )`);
  db.prepare("DELETE FROM McpShowEdit WHERE saved < ?").run(Date.now() - keepDays * 86400000);
  const { show } = before;
  const ids = new Map();
  for (const id of after.removed_racks) db.prepare("DELETE FROM racks WHERE id=? AND show_id=?").run(id, show.id);
  for (const { id, ...rack } of after.racks) {
    if (id > 0) {
      db.prepare(`UPDATE racks SET ${rackColumns.map(c => `${c}=@${c}`).join(", ")} WHERE id=@id AND show_id=@show_id`)
        .run({ ...rack, id, show_id: show.id });
    } else {
      ids.set(id, Number(db.prepare(`INSERT INTO racks (show_id, ${rackColumns.join(", ")})
        VALUES (@show_id, ${rackColumns.map(c => "@" + c).join(", ")})`).run({ ...rack, show_id: show.id }).lastInsertRowid));
    }
  }
  const cues = after.cues.map(cue => {
    const rackId = ids.get(cue.rackId);
    return rackId ? { ...cue, rackId, fireableItemId: cue.fireableItemId.replace(`rack_${cue.rackId}_`, `rack_${rackId}_`) } : cue;
  });
  const object = value => Object.keys(value).length ? JSON.stringify(value) : null;
  const version = writeShow(db, show.id, {
    duration: Math.round(Math.max(0, ...cues.map(c => (Number(c.startTime) || 0) + (Number(c.duration) || 0)))),
    display_payload: JSON.stringify(cues), receiver_locations: object(after.locations), receiver_labels: object(after.labels),
    show_receivers: after.receivers.length ? JSON.stringify(after.receivers) : null,
  }, show.version);
  return Number(db.prepare("INSERT INTO McpShowEdit (show_id, show_created, version, before, saved) VALUES (?,?,?,?,?)")
    .run(show.id, show.created_at, version, JSON.stringify(before), Date.now()).lastInsertRowid);
}

export function undoShowEdit(db, editId) {
  const edit = exists(db) && db.prepare("SELECT * FROM McpShowEdit WHERE id=?").get(editId);
  if (!edit) throw new Error("The earlier version is no longer available.");
  const { show, racks } = JSON.parse(edit.before);
  const current = readShowRecord(db, edit.show_id);
  if (!current) throw new Error("This show was deleted.");
  const keep = new Set(racks.map(r => r.id));
  for (const rack of current.racks) if (!keep.has(rack.id)) db.prepare("DELETE FROM racks WHERE id=?").run(rack.id);
  for (const rack of racks) {
    const columns = Object.keys(rack);
    db.prepare(`INSERT OR REPLACE INTO racks (${columns.join(", ")}) VALUES (${columns.map(c => "@" + c).join(", ")})`).run(rack);
  }
  const version = writeShow(db, edit.show_id, Object.fromEntries(showColumns.map(c => [c, show[c]])), current.show.version);
  db.prepare("UPDATE McpShowEdit SET version=? WHERE id=?").run(version, editId);
}

// Version of the newest approved edit or undo for each show it still applies to.
export function editedVersions(db) {
  if (!exists(db)) return new Map();
  return new Map(db.prepare(`SELECT s.id, s.version AS current, max(e.version) AS version FROM McpShowEdit e
    JOIN Show s ON s.id=e.show_id AND s.created_at IS e.show_created GROUP BY s.id`).all()
    .filter(row => versionOf(row.current) >= row.version).map(row => [row.id, row.version]));
}

// A builder opened before an approved edit would save its old copy over it.
export const missesEdit = (db, id, version) => versionOf(version) < (editedVersions(db).get(Number(id)) ?? 0);
