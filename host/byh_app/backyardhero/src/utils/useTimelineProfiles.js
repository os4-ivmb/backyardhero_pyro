import { useEffect, useMemo, useState } from "react";
import axios from "axios";
import useAppStore from "@/store/useAppStore";
import { HARDWARE } from "@/util/clientEnv";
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
    const ids = JSON.parse(key);
    // A refreshed profile shouldn't fan out into hundreds of HTTP requests.
    // Cloud uses UUIDs and keeps its existing per-item request path.
    const requests = [];
    if (HARDWARE) {
      const localIds = ids.filter(id => /^[1-9]\d*$/.test(id) && Number.isSafeInteger(+id));
      for (let i = 0; i < localIds.length; i += 200) {
        requests.push("/api/inventory/firing-profiles?ids=" + localIds.slice(i, i + 200).join(","));
      }
    } else {
      for (const id of ids) requests.push(`/api/inventory/${encodeURIComponent(id)}/firing-profile`);
    }
    Promise.all(requests.map(async url => {
      try {
        const { data } = await axios.get(url, { signal: controller.signal });
        for (const profile of Array.isArray(data) ? data : [data]) {
          if (profile) next[profile.inventory_id] = profile;
        }
      } catch (error) {
        if (!controller.signal.aborted && error.response?.status !== 404) {
          console.error("Could not load shot profiles", error);
        }
      }
    })).then(() => {
      if (!controller.signal.aborted) setProfiles(next);
    });
    return () => controller.abort();
  }, [key, revision]);
  return profiles;
}
