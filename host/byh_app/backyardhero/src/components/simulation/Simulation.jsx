import dynamic from "next/dynamic";
import { useEffect, useMemo } from "react";
import { buildScene } from "@/util/simulation/scene";

export const Preview = dynamic(() => import("./Preview"), { ssr: false });

export function usePreviewScene(enabled, items, receivers, locations, inventory, profiles) {
  return useMemo(() => enabled && items ?
    buildScene({ items, receivers, locations, inventory, profiles }) : null,
    [enabled, items, receivers, locations, inventory, profiles]);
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
