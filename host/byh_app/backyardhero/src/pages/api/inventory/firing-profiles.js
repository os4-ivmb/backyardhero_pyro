import { getRepo } from "@/data";
import { caps } from "@/util/profile";

function parseShotTimestamps(raw) {
  try {
    const parsed = JSON.parse(raw || "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.map((shot) => {
      if (Array.isArray(shot)) {
        if (shot.length === 2) return [shot[0], shot[1], null];
        if (shot.length >= 3) return [shot[0], shot[1], shot[2] || null];
      }
      return shot;
    });
  } catch (error) {
    console.error("Error parsing shot_timestamps:", error);
    return [];
  }
}

export default async function handler(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", ["GET"]);
    return res.status(405).end(`Method ${req.method} Not Allowed`);
  }

  let repo;
  try {
    repo = await getRepo(req);
  } catch (err) {
    return res.status(err?.status || 500).json({ error: err?.message || 'Failed to resolve data context.' });
  }

  try {
    // A show needs only its shot windows. Skip the inventory/image catalog
    // and use the indexed inventory_id lookups in the local SQLite adapter.
    if (caps.db === "sqlite" && req.query.ids !== undefined) {
      const ids = typeof req.query.ids === "string" ? req.query.ids.split(",") : [];
      if (!ids.length || ids.length > 200 || ids.some(id => !/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(+id))) {
        return res.status(400).json({ error: "Supply up to 200 inventory IDs." });
      }
      const rows = await Promise.all([...new Set(ids)].map(id => repo.firingProfiles.getByInventoryId(id)));
      return res.status(200).json(rows.filter(Boolean).map(row => ({
        inventory_id: row.inventory_id, shot_timestamps: parseShotTimestamps(row.shot_timestamps),
      })));
    }
    const inventoryById = (await repo.inventory.list()).reduce((acc, item) => {
      acc[item.id] = item;
      return acc;
    }, {});

    const profiles = (await repo.firingProfiles.list()).map((profile) => {
      const item = inventoryById[profile.inventory_id] || {};
      return {
        inventory_id: profile.inventory_id,
        id: item.id ?? profile.inventory_id,
        name: item.name || `Item ${profile.inventory_id}`,
        type: item.type || null,
        duration: item.duration,
        image: item.image || null,
        shot_timestamps: parseShotTimestamps(profile.shot_timestamps),
      };
    });

    return res.status(200).json(profiles);
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: "Failed to retrieve firing profiles." });
  }
}
