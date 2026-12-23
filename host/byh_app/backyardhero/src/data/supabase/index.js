// Supabase repository adapter (Cloud Builder plan §3.2 / §4).
//
// Backs the cloud profile against Supabase Postgres (`builder_*` tables) with
// per-user RLS. The cookie-backed client carries the signed-in user's JWT, so
// Postgres enforces row ownership; `user_id` is filled on insert by the
// column default `public.requesting_user_id()`. We additionally scope
// reads/updates/deletes by ctx.userId for clarity and defense in depth.
//
// text <-> jsonb is the only translation vs the SQLite adapter: the SQLite
// columns are TEXT (JSON strings) and the rest of the app expects strings, so
// on the way OUT we stringify jsonb back to text, and on the way IN we parse
// the route-provided JSON strings into objects for jsonb storage.
//
// NOTE: receivers are device-physical (Cloud Builder §6.3) and are NOT managed
// in the cloud — the receivers repo is a no-op/empty here so config.js and the
// (hardware-gated) receiver routes degrade cleanly.

import { inventoryUsageRows } from '@/util/showInventoryUsage';
import { createServerSupabase } from '@/util/supabase/server';

const T_SHOWS = 'builder_shows';
const T_INVENTORY = 'builder_inventory';
const T_PROFILES = 'builder_inventory_firing_profile';
const T_RACKS = 'builder_racks';
const T_RECEIVERS = 'builder_receivers';
const T_DMX_TYPES = 'builder_dmx_types';

// jsonb columns per table — read as text (stringify), written from text (parse).
const SHOW_JSON = ['display_payload', 'runtime_payload', 'audio_file', 'receiver_locations', 'receiver_labels', 'show_receivers', 'show_config'];
const INVENTORY_JSON = ['metadata'];
const PROFILE_JSON = ['shot_timestamps'];
const RACK_JSON = ['cells', 'fuses'];

// Numeric inventory columns. The builder forms send blank fields as "" —
// SQLite stores that happily in a REAL column, but Postgres rejects it
// ("invalid input syntax for type real"), so blanks become NULL here.
const INVENTORY_NUMERIC = ['duration', 'fuse_delay', 'lift_delay', 'burn_rate', 'available_ct', 'youtube_link_start_sec', 'unit_cost'];

function blankNumericToNull(row, numericCols) {
  const out = { ...row };
  for (const col of numericCols) {
    if (typeof out[col] === 'string' && out[col].trim() === '') out[col] = null;
  }
  return out;
}

function parseJson(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') {
    try { return JSON.parse(v); } catch { return v; }
  }
  return v;
}

function stringifyJson(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') return v;
  return JSON.stringify(v);
}

// Map a DB row to the text-shaped row the rest of the app expects.
function rowToText(row, jsonCols) {
  if (!row) return row;
  const out = { ...row };
  for (const col of jsonCols) {
    if (col in out) out[col] = stringifyJson(out[col]);
  }
  return out;
}

// Map an incoming (route-provided) row's JSON-string columns to objects for
// jsonb storage, keeping only defined keys.
function rowToJsonb(row, jsonCols) {
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    if (v === undefined) continue;
    // Timeline shows always send a null show_config; skipping it keeps their
    // writes independent of the builder_shows.show_config migration.
    if (k === 'show_config' && v === null) continue;
    out[k] = jsonCols.includes(k) ? parseJson(v) : v;
  }
  return out;
}

function raise(error, fallback) {
  const e = new Error(error?.message || fallback);
  e.cause = error;
  throw e;
}

// Map a builder_receivers row to the shape the rest of the app expects from
// the (on-device) Receivers table: keyed by the textual `ident` as `id`, with
// cues_data/metadata as objects (jsonb already parses to objects via
// supabase-js — receivers are the one entity whose consumers want objects, not
// JSON strings). Hardware/telemetry fields don't exist in the cloud, so they're
// reported as null/defaults to keep the row shape stable.
function receiverRowOut(row) {
  if (!row) return row;
  return {
    id: row.ident,
    label: row.label,
    type: row.type,
    cues_data: row.cues_data || {},
    enabled: row.enabled !== false,
    metadata: row.metadata || {},
    configuration_version: 1,
    fw_version: null,
    board_version: null,
    board_type: null,
    radio: null,
    cues_available: null,
    config_data: {},
    fixtures: row.fixtures ?? null,
    updated_at: row.updated_at,
  };
}

export function createSupabaseRepo(ctx, req, res) {
  const sb = createServerSupabase(req, res);
  const uid = ctx.userId;

  return {
    shows: {
      async archive(id, deduct) {
        const show = await this.getById(id);
        if (!show) return null;
        if (show.archived_at) return { archived_at: show.archived_at, inventoryUpdates: [] };
        const inventory = deduct ? await createSupabaseRepo(ctx, req, res).inventory.list() : [];
        const updates = deduct ? inventoryUsageRows(show.display_payload,
          Object.fromEntries(inventory.map(row => [row.id, row]))) : [];
        if (!updates.length) {
          const archived_at = new Date().toISOString();
          const { data, error } = await sb.from(T_SHOWS).update({ archived_at })
            .eq('id', id).eq('user_id', uid).is('archived_at', null).select('id');
          if (error) raise(error, 'Archive failed.');
          if (!data?.length) throw new Error('Show changed. Refresh the library.');
          return { archived_at, inventoryUpdates: [] };
        }
        const { data, error } = await sb.rpc('builder_archive_inventory', {
          target: id, expected: JSON.parse(show.display_payload), updates,
        });
        if (error) raise(error, 'Could not atomically archive inventory.');
        return data;
      },
      async list() {
        const { data, error } = await sb.from(T_SHOWS).select('*').eq('user_id', uid);
        if (error) raise(error, 'Failed to list shows.');
        return (data || []).map((r) => rowToText(r, SHOW_JSON));
      },
      async getById(id) {
        const { data, error } = await sb
          .from(T_SHOWS)
          .select('*')
          .eq('id', id)
          .eq('user_id', uid)
          .maybeSingle();
        if (error) raise(error, 'Failed to load show.');
        return data ? rowToText(data, SHOW_JSON) : undefined;
      },
      async setArchivedAt(id, archivedAt) {
        const { data, error } = await sb
          .from(T_SHOWS)
          .update({ archived_at: archivedAt })
          .eq('id', id)
          .eq('user_id', uid)
          .select('id');
        if (error) raise(error, 'Failed to update show archive status.');
        return { changes: data?.length || 0 };
      },
      async create(row) {
        const { data, error } = await sb
          .from(T_SHOWS)
          .insert(rowToJsonb(row, SHOW_JSON))
          .select('id')
          .single();
        if (error) raise(error, 'Failed to create show.');
        return { id: data.id };
      },
      async update(id, row) {
        const { data, error } = await sb
          .from(T_SHOWS)
          .update(rowToJsonb(row, SHOW_JSON))
          .eq('id', id)
          .eq('user_id', uid)
          .select('id');
        if (error) raise(error, 'Failed to update show.');
        return { changes: data?.length || 0 };
      },
      async remove(id) {
        const { data, error } = await sb
          .from(T_SHOWS)
          .delete()
          .eq('id', id)
          .eq('user_id', uid)
          .select('id');
        if (error) raise(error, 'Failed to delete show.');
        return { changes: data?.length || 0 };
      },
    },

    inventory: {
      async list() {
        const { data, error } = await sb.from(T_INVENTORY).select('*').eq('user_id', uid);
        if (error) raise(error, 'Failed to list inventory.');
        return (data || []).map((r) => rowToText(r, INVENTORY_JSON));
      },
      async getById(id) {
        const { data, error } = await sb
          .from(T_INVENTORY)
          .select('*')
          .eq('id', id)
          .eq('user_id', uid)
          .maybeSingle();
        if (error) raise(error, 'Failed to load inventory item.');
        return data ? rowToText(data, INVENTORY_JSON) : undefined;
      },
      async create(row) {
        const { data, error } = await sb
          .from(T_INVENTORY)
          .insert(blankNumericToNull(rowToJsonb(row, INVENTORY_JSON), INVENTORY_NUMERIC))
          .select('id')
          .single();
        if (error) raise(error, 'Failed to create inventory item.');
        return { id: data.id };
      },
      async update(id, row) {
        const { data, error } = await sb
          .from(T_INVENTORY)
          .update(blankNumericToNull(rowToJsonb(row, INVENTORY_JSON), INVENTORY_NUMERIC))
          .eq('id', id)
          .eq('user_id', uid)
          .select('id');
        if (error) raise(error, 'Failed to update inventory item.');
        return { changes: data?.length || 0 };
      },
      async remove(id) {
        const { data, error } = await sb
          .from(T_INVENTORY)
          .delete()
          .eq('id', id)
          .eq('user_id', uid)
          .select('id');
        if (error) raise(error, 'Failed to delete inventory item.');
        return { changes: data?.length || 0 };
      },
      async setAvailableCount(id, count) {
        const { data, error } = await sb
          .from(T_INVENTORY)
          .update({ available_ct: count })
          .eq('id', id)
          .eq('user_id', uid)
          .select('id');
        if (error) raise(error, 'Failed to update inventory count.');
        return { changes: data?.length || 0 };
      },
    },

    firingProfiles: {
      async list() {
        const { data, error } = await sb.from(T_PROFILES).select('*').eq('user_id', uid);
        if (error) raise(error, 'Failed to list firing profiles.');
        return (data || []).map((r) => rowToText(r, PROFILE_JSON));
      },
      async getByInventoryId(inventoryId) {
        const { data, error } = await sb
          .from(T_PROFILES)
          .select('*')
          .eq('inventory_id', inventoryId)
          .eq('user_id', uid)
          .maybeSingle();
        if (error) raise(error, 'Failed to read firing profile.');
        return data ? rowToText(data, PROFILE_JSON) : undefined;
      },
      async create(row) {
        const { data, error } = await sb.from(T_PROFILES)
          .insert(rowToJsonb(row, PROFILE_JSON))
          .select('id')
          .single();
        if (error) raise(error, 'Failed to create firing profile.');
        return { id: data.id };
      },
      async update(inventoryId, shotTimestampsJson) {
        const { data, error } = await sb
          .from(T_PROFILES)
          .update({ shot_timestamps: parseJson(shotTimestampsJson) })
          .eq('inventory_id', inventoryId)
          .eq('user_id', uid)
          .select('id');
        if (error) raise(error, 'Failed to update firing profile.');
        return { changes: data?.length || 0 };
      },
      async removeByInventoryId(inventoryId) {
        const { data, error } = await sb
          .from(T_PROFILES)
          .delete()
          .eq('inventory_id', inventoryId)
          .eq('user_id', uid)
          .select('id');
        if (error) raise(error, 'Failed to delete firing profile.');
        return { changes: data?.length || 0 };
      },
    },

    racks: {
      async listByShow(showId) {
        const { data, error } = await sb
          .from(T_RACKS)
          .select('*')
          .eq('show_id', showId)
          .eq('user_id', uid);
        if (error) raise(error, 'Failed to list racks.');
        return (data || []).map((r) => rowToText(r, RACK_JSON));
      },
      async getById(id) {
        const { data, error } = await sb
          .from(T_RACKS)
          .select('*')
          .eq('id', id)
          .eq('user_id', uid)
          .maybeSingle();
        if (error) raise(error, 'Failed to read rack.');
        return data ? rowToText(data, RACK_JSON) : undefined;
      },
      async create(row) {
        const { data, error } = await sb
          .from(T_RACKS)
          .insert(rowToJsonb(row, RACK_JSON))
          .select('id')
          .single();
        if (error) raise(error, 'Failed to create rack.');
        return { id: data.id };
      },
      async update(id, row) {
        const { data, error } = await sb
          .from(T_RACKS)
          .update(rowToJsonb(row, RACK_JSON))
          .eq('id', id)
          .eq('user_id', uid)
          .select('id');
        if (error) raise(error, 'Failed to update rack.');
        return { changes: data?.length || 0 };
      },
      async remove(id) {
        const { data, error } = await sb
          .from(T_RACKS)
          .delete()
          .eq('id', id)
          .eq('user_id', uid)
          .select('id');
        if (error) raise(error, 'Failed to delete rack.');
        return { changes: data?.length || 0 };
      },
    },

    // Receivers: the LOGICAL palette (builder_receivers), keyed by textual
    // ident. This powers the "native" show-receiver picker in the cloud editor.
    // Hardware-only routes (reload/retry/rxcfg) stay gated off; these CRUD ops
    // mirror the on-device Receivers table's logical columns only.
    receivers: {
      async list() {
        const { data, error } = await sb
          .from(T_RECEIVERS)
          .select('*')
          .eq('user_id', uid)
          .order('ident');
        if (error) raise(error, 'Failed to list receivers.');
        return (data || []).map(receiverRowOut);
      },
      async getById(id) {
        const { data, error } = await sb
          .from(T_RECEIVERS)
          .select('*')
          .eq('ident', id)
          .eq('user_id', uid)
          .maybeSingle();
        if (error) raise(error, 'Failed to read receiver.');
        return data ? receiverRowOut(data) : null;
      },
      async insert({ id, label, type, cues_data = {}, enabled = true, metadata = {}, fixtures = null } = {}) {
        const { error } = await sb.from(T_RECEIVERS).insert({
          ident: id,
          label: label || id,
          type,
          cues_data: cues_data ?? {},
          enabled: enabled !== false,
          metadata: metadata ?? {},
          ...(fixtures ? { fixtures } : {}),
        });
        if (error) raise(error, 'Failed to insert receiver.');
        return { changes: 1 };
      },
      async update(id, patch = {}) {
        // Only the logical columns are writable here; telemetry fields
        // (fw_version, etc.) are device-only and silently ignored.
        const upd = {};
        for (const k of ['label', 'type', 'cues_data', 'enabled', 'metadata', 'fixtures']) {
          if (patch[k] !== undefined) upd[k] = patch[k];
        }
        if (Object.keys(upd).length === 0) return { changes: 0 };
        const { data, error } = await sb
          .from(T_RECEIVERS)
          .update(upd)
          .eq('ident', id)
          .eq('user_id', uid)
          .select('id');
        if (error) raise(error, 'Failed to update receiver.');
        return { changes: data?.length || 0 };
      },
      async remove(id) {
        const { data, error } = await sb
          .from(T_RECEIVERS)
          .delete()
          .eq('ident', id)
          .eq('user_id', uid)
          .select('id');
        if (error) raise(error, 'Failed to delete receiver.');
        return { changes: data?.length || 0 };
      },
    },

    // DMX device types, keyed by their textual ident ("maker/model").
    dmxTypes: {
      async list() {
        const { data, error } = await sb.from(T_DMX_TYPES).select('data').eq('user_id', uid)
          .order('manufacturer').order('model');
        if (error) raise(error, 'Failed to list device types.');
        return (data || []).map((row) => row.data);
      },
      async put(type) {
        const { id, manufacturer, model, kind } = type;
        const { error } = await sb.from(T_DMX_TYPES).upsert(
          { user_id: uid, ident: id, manufacturer, model, kind: kind || 'other', data: type },
          { onConflict: 'user_id,ident' },
        );
        if (error) raise(error, 'Failed to save the device type.');
        return { changes: 1 };
      },
      async remove(id) {
        const { data, error } = await sb.from(T_DMX_TYPES).delete()
          .eq('ident', id).eq('user_id', uid).select('id');
        if (error) raise(error, 'Failed to delete the device type.');
        return { changes: data?.length || 0 };
      },
    },
  };
}
