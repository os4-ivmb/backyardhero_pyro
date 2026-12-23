import dynamic from "next/dynamic";
import { useEffect, useMemo, useState } from "react";
import axios from "axios";
import useAppStore from "@/store/useAppStore";
import { buildScene } from "@/util/simulation/scene";
import { lightReceivers } from "@/util/simulation/lights";

export const Preview = dynamic(() => import("./Preview"), { ssr: false });

export function usePreviewScene(enabled, items, receivers, locations, inventory, profiles, showId, showReceivers) {
  // Read the current geometry when opening either preview. Existing cues
  // follow edits and resizes without rewriting the saved shell order.
  const rackShow = useMemo(() => enabled && items?.some(item => item.type === "RACK_SHELLS")
    ? showId : null, [enabled, items, showId]);
  const [layout, setLayout] = useState(null);
  // The library's description of a light, for shows made before it had one.
  const dmxTypes = useAppStore((s) => s.dmxTypes);
  const fetchDmxTypes = useAppStore((s) => s.fetchDmxTypes);
  const hasLights = enabled && lightReceivers(showReceivers).length > 0;
  useEffect(() => { if (hasLights && !dmxTypes) fetchDmxTypes(); }, [hasLights, dmxTypes, fetchDmxTypes]);
  useEffect(() => {
    if (rackShow == null) {
      setLayout(null);
      return;
    }
    const controller = new AbortController();
    axios.get("/api/racks", { params: { show_id: rackShow }, signal: controller.signal })
      .then(({ data }) => {
        if (!controller.signal.aborted) setLayout({ id: rackShow, racks: data });
      })
      .catch(error => {
        if (controller.signal.aborted) return;
        console.error("Could not load rack angles", error);
        setLayout({ id: rackShow, racks: [] });
      });
    return () => controller.abort();
  }, [rackShow]);
  return useMemo(() => {
    if (!enabled || !items || (rackShow != null && layout?.id !== rackShow)) return null;
    return buildScene({ items, receivers, locations, inventory, profiles, racks: layout?.racks, showReceivers, dmxTypes });
  }, [enabled, items, receivers, locations, inventory, profiles, rackShow, layout, showReceivers, dmxTypes]);
}

// Used for a standalone item or when the show editor has no active audio.
// Keep the React playhead at 20 Hz. The canvas interpolates at display rate.
export function usePreviewClock(running, time, end, setTime, setPlaying) {
  useEffect(() => {
    if (!running) return;
    let last = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      const delta = (now - last) / 1000;
      last = now;
      setTime((t) => Math.min(end, t + delta));
    }, 50);
    return () => clearInterval(timer);
  }, [running, end, setTime]);

  useEffect(() => {
    if (running && time >= end) setPlaying(false);
  }, [running, time, end, setPlaying]);
}
