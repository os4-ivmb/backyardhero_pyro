// SQLite repository adapter (Cloud Builder plan §3.2).
//
// Wraps the lazily-built prepared statements from `@/util/sqldb` 1:1. The
// `ctx` (userId) is intentionally IGNORED — local is a single implicit
// operator, so the on-device data path keeps its exact current semantics.
// All methods are async to match the repository contract (the Supabase
// adapter is genuinely async); they just resolve the synchronous result.

import { editedVersions } from "@/data/sqlite/showEdits";
import { isManualSequenceShow } from '@/util/showConfig';
import { computeShowStats } from '@/util/showStats';
import { inventoryUsageRows } from '@/util/showInventoryUsage';
import { getQueries, getDb } from '@/util/sqldb';

export function createSqliteRepo(/* ctx */) {
  const {
    showQueries,
    inventoryQueries,
    firingProfileQueries,
    rackQueries,
    receiverQueries,
    dmxTypeQueries,
  } = getQueries();

  return {
    shows: {
      async archive(id, deduct) {
        return getDb().transaction(() => {
          const show = showQueries.getById.get(id);
          if (!show) return null;
          if (show.archived_at) return { archived_at: show.archived_at, inventoryUpdates: [] };
          const inventoryUpdates = deduct ? inventoryUsageRows(show.display_payload,
            Object.fromEntries(inventoryQueries.getAll.all().map(row => [row.id, row]))) : [];
          for (const row of inventoryUpdates) {
            if (row.after !== row.before &&
                inventoryQueries.setAvailableCount.run(row.after, row.id).changes !== 1) {
              throw new Error('Inventory changed during archive.');
            }
          }
          const archived_at = new Date().toISOString();
          if (showQueries.setArchivedAt.run(archived_at, id).changes !== 1) {
            throw new Error('Show changed during archive.');
          }
          return { archived_at, inventoryUpdates };
        }).immediate();
      },
      async summaries() {
        const db = getDb();
        const inventory = Object.fromEntries(db.prepare('SELECT id,type FROM inventory').all()
          .map(row => [row.id, row]));
        const edited = editedVersions(db);
        const rows = db.prepare(`SELECT id,name,duration,version,created_at,archived_at,show_config,
          audio_file IS NOT NULL AS hasAudio,display_payload FROM Show`).iterate();
        return Array.from(rows, row => {
          const stats = computeShowStats(row, inventory);
          const { display_payload, show_config, ...summary } = row;
          return { ...summary, stats, summary: true, ...(edited.has(row.id) && { edited_version: edited.get(row.id) }),
            manual: isManualSequenceShow(row), imported: display_payload.includes('"importSource":') };
        });
      },
      async list() {
        return showQueries.getAll.all();
      },
      async getById(id) {
        return showQueries.getById.get(id);
      },
      async setArchivedAt(id, archivedAt) {
        const r = showQueries.setArchivedAt.run(archivedAt, id);
        return { changes: r.changes };
      },
      async create(row) {
        const r = showQueries.insert.run(
          row.name, row.duration, row.version, row.runtime_version,
          row.display_payload, row.runtime_payload,
          row.authorization_code, row.protocol, row.audio_file,
          row.receiver_locations, row.receiver_labels, row.show_receivers,
          row.show_config ?? null,
        );
        const id = r.lastInsertRowid;
        return { id, created_at: getDb().prepare('SELECT created_at FROM Show WHERE id = ?').get(id).created_at };
      },
      async update(id, row) {
        const r = showQueries.update.run(
          row.name, row.duration, row.version, row.runtime_version,
          row.display_payload, row.runtime_payload,
          row.authorization_code, row.protocol, row.audio_file,
          row.receiver_locations, row.receiver_labels, row.show_receivers,
          row.show_config ?? null,
          id,
        );
        return { changes: r.changes };
      },
      async remove(id) {
        const r = showQueries.delete.run(id);
        return { changes: r.changes };
      },
    },

    inventory: {
      async list() {
        return inventoryQueries.getAll.all();
      },
      async getById(id) {
        return inventoryQueries.getById.get(id);
      },
      async create(row) {
        const r = inventoryQueries.insert.run(
          row.name, row.type, row.duration, row.fuse_delay, row.lift_delay,
          row.burn_rate, row.color, row.available_ct, row.youtube_link,
          row.youtube_link_start_sec, row.image, row.metadata, row.unit_cost,
          row.source,
        );
        return { id: r.lastInsertRowid };
      },
      async update(id, row) {
        const r = inventoryQueries.update.run(
          row.name, row.type, row.duration, row.fuse_delay, row.lift_delay,
          row.burn_rate, row.color, row.available_ct, row.youtube_link,
          row.youtube_link_start_sec, row.image, row.metadata, row.unit_cost,
          row.source, id,
        );
        return { changes: r.changes };
      },
      async remove(id) {
        const r = inventoryQueries.delete.run(id);
        return { changes: r.changes };
      },
      async setAvailableCount(id, count) {
        const r = inventoryQueries.setAvailableCount.run(count, id);
        return { changes: r.changes };
      },
    },

    firingProfiles: {
      async list() {
        return firingProfileQueries.getAll.all();
      },
      async getByInventoryId(inventoryId) {
        return firingProfileQueries.getByInventoryId.get(inventoryId);
      },
      async create(row) {
        const r = firingProfileQueries.insert.run(
          row.inventory_id, row.youtube_link, row.youtube_link_start_sec, row.shot_timestamps,
        );
        return { id: r.lastInsertRowid };
      },
      async update(inventoryId, shotTimestampsJson) {
        const r = firingProfileQueries.update.run(shotTimestampsJson, inventoryId);
        return { changes: r.changes };
      },
      async removeByInventoryId(inventoryId) {
        const r = firingProfileQueries.deleteByInventoryId.run(inventoryId);
        return { changes: r.changes };
      },
    },

    racks: {
      async listByShow(showId) {
        return rackQueries.getAll.all(showId);
      },
      async getById(id) {
        return rackQueries.getById.get(id);
      },
      async create(row) {
        const r = rackQueries.insert.run(
          row.show_id, row.name, row.x_rows, row.x_spacing,
          row.y_rows, row.y_spacing, row.cells, row.fuses,
        );
        return { id: r.lastInsertRowid };
      },
      async update(id, row) {
        const r = rackQueries.update.run(
          row.name, row.x_rows, row.x_spacing, row.y_rows, row.y_spacing,
          row.cells, row.fuses, id,
        );
        return { changes: r.changes };
      },
      async remove(id) {
        const r = rackQueries.delete.run(id);
        return { changes: r.changes };
      },
    },

    receivers: {
      async list() {
        return receiverQueries.getAll();
      },
      async getById(id) {
        return receiverQueries.getById(id);
      },
      async insert(obj) {
        const r = receiverQueries.insert(obj);
        return { changes: r.changes };
      },
      async update(id, patch) {
        const r = receiverQueries.update(id, patch);
        return { changes: r.changes };
      },
      async remove(id) {
        const r = receiverQueries.delete(id);
        return { changes: r.changes };
      },
    },

    dmxTypes: {
      async list() {
        return dmxTypeQueries.getAll.all().map((row) => JSON.parse(row.data));
      },
      async put(type) {
        const { id, manufacturer, model, kind } = type;
        const r = dmxTypeQueries.put.run({
          id, manufacturer, model, kind: kind || 'other', data: JSON.stringify(type),
        });
        return { changes: r.changes };
      },
      async remove(id) {
        const r = dmxTypeQueries.delete.run(id);
        return { changes: r.changes };
      },
    },
  };
}
