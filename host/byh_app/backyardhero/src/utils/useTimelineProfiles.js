import { useEffect, useMemo, useState } from "react";
import axios from "axios";
import useAppStore from "@/store/useAppStore";
import { cakeTypesWithFiringProfiles } from "@/util/timelineShots";

// Share a single snapshot between timeline overlays and the 3D view. Moving
// cues or scrubbing should never re-fetch all the profiles in a show.
export function useTimelineProfiles(items) {
  const [profiles, setProfiles] = useState({});
  const revision = useAppStore(s => s.shotProfileRevision);
  const key = useMemo(() => {
    const ids = new Set();
    for (const item of items || []) {
      const parts = item.type === "FUSED_LINE" ? item.steps || [] : [item];
      for (const part of parts) {
        if (cakeTypesWithFiringProfiles(part.type) && part.itemId && part.segmentId == null) {
          ids.add(String(part.itemId));
        }
      }
    }
    return JSON.stringify([...ids].sort());
  }, [items]);
  useEffect(() => {
    const controller = new AbortController();
    const next = {};
    Promise.all(JSON.parse(key).map(async (id) => {
      try {
        const response = await axios.get(`/api/inventory/${encodeURIComponent(id)}/firing-profile`, { signal: controller.signal });
        if (response.data) next[id] = response.data;
      } catch (error) {
        if (!controller.signal.aborted && error.response?.status !== 404) {
          console.error("Could not load shot profile", id, error);
        }
      }
    })).then(() => {
      if (!controller.signal.aborted) setProfiles(next);
    });
    return () => controller.abort();
  }, [key, revision]);
  return profiles;
}
