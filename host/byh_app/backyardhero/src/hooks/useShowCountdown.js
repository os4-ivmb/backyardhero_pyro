import { useEffect, useState } from "react";
import { serverElapsedMs } from "@/store/useStateAppStore";

// Start displaying the scheduled time while receivers are still syncing.
// Only the daemon can confirm the start or advance the show.
export default function useShowCountdown(status, startMs) {
  const active = (status === "START_PENDING" || status === "START_CONFIRMED") && startMs > 0;
  const [seconds, setSeconds] = useState(null);
  useEffect(() => {
    if (!active) {
      setSeconds(null);
      return;
    }
    let timer;
    function tick() {
      const remaining = Math.max(0, -serverElapsedMs(startMs));
      setSeconds(Math.ceil(remaining / 1000));
      // Align to actual second boundaries even after a late first update.
      if (remaining > 0) timer = setTimeout(tick, remaining % 1000 || 1000);
    }
    tick();
    return () => clearTimeout(timer);
  }, [active, startMs]);
  return active ? seconds : null;
}
