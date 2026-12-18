import { getRepo } from "@/data";
import { renderShotProfile } from "@/util/simulation/itemScene";

export default async function handler(req, res) {
  const { id } = req.query;

  let repo;
  try {
    repo = await getRepo(req);
  } catch (err) {
    return res.status(err?.status || 500).json({ error: err?.message || 'Failed to resolve data context.' });
  }

  if (req.method === 'GET') {
    try {
      const profile = await repo.firingProfiles.getByInventoryId(id);

      if (!profile) {
        return res.status(404).json({ error: 'Firing profile not found.' });
      }

      // Parse the shot_timestamps JSON
      let shot_timestamps = [];
      try {
        shot_timestamps = JSON.parse(profile.shot_timestamps);
        // Normalize to [start, end, color] format for backward compatibility
        shot_timestamps = shot_timestamps.map(shot => {
          if (Array.isArray(shot)) {
            if (shot.length === 2) {
              return [shot[0], shot[1], null]; // Old format, add null color
            } else if (shot.length >= 3) {
              return [shot[0], shot[1], shot[2] || null]; // New format
            }
          }
          return shot;
        });
      } catch (e) {
        console.error('Error parsing shot_timestamps:', e);
      }

      return res.status(200).json({
        ...profile,
        shot_timestamps
      });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ error: 'Failed to retrieve firing profile.' });
    }
  } else if (req.method === 'POST') {
    if (req.body?.source !== 'simulation3d') {
      return res.status(400).json({ error: 'Choose the 3D render as the profile source.' });
    }
    try {
      const item = await repo.inventory.getById(id);
      if (!item) return res.status(404).json({ error: 'Inventory item not found.' });
      const shots = renderShotProfile(item);
      if (!shots?.length) {
        return res.status(400).json({ error: 'Save a custom 3D render for the whole item first.' });
      }
      const existing = await repo.firingProfiles.getByInventoryId(id);
      if ((existing?.id ?? null) !== (req.body.replaceId ?? null)) {
        return res.status(409).json({ error: 'The shot profile changed. Reopen the item and try again.' });
      }
      const timestamps = JSON.stringify(shots);
      if (existing) {
        const result = await repo.firingProfiles.update(item.id, timestamps);
        if (!result.changes) return res.status(409).json({ error: 'The shot profile no longer exists.' });
      } else {
        await repo.firingProfiles.create({
          inventory_id: item.id,
          youtube_link: item.youtube_link || '',
          youtube_link_start_sec: Math.trunc(Number(item.youtube_link_start_sec) || 0),
          shot_timestamps: timestamps,
        });
      }
      return res.status(existing ? 200 : 201).json({ shot_timestamps: shots });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ error: 'Failed to save the 3D shot profile.' });
    }
  } else if (req.method === 'PATCH') {
    try {
      const { shot_timestamps } = req.body;

      if (!shot_timestamps || !Array.isArray(shot_timestamps)) {
        return res.status(400).json({ error: 'shot_timestamps must be an array.' });
      }

      // Get existing profile to preserve other fields
      const existingProfile = await repo.firingProfiles.getByInventoryId(id);
      if (!existingProfile) {
        return res.status(404).json({ error: 'Firing profile not found.' });
      }

      // Update only shot_timestamps
      const shot_timestamps_json = JSON.stringify(shot_timestamps);
      await repo.firingProfiles.update(id, shot_timestamps_json);

      return res.status(200).json({ message: 'Firing profile updated successfully.' });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ error: 'Failed to update firing profile.' });
    }
  }

  res.setHeader('Allow', ['GET', 'POST', 'PATCH']);
  return res.status(405).end(`Method ${req.method} Not Allowed`);
}
