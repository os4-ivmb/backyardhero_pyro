import { useEffect } from "react";
import useAppStore from "@/store/useAppStore";
import useStateAppStore from "@/store/useStateAppStore";
import { HARDWARE } from "@/util/clientEnv";
import { liveUpdates } from "@/util/agent/live";

const loaded = state => {
  const fw = state.stateData?.fw_state;
  return Boolean(fw?.loaded_show_id || fw?.show_loaded || fw?.show_running || fw?.proto_handler_status?.startsWith("START"));
};

// One connection per main window. The Console, Inventory and the robot
// menu share the same lists even when their tabs aren't mounted.
export default function useAgentReviews() {
  const reviews = useAppStore(state => state.inventoryReviews);
  useEffect(() => {
    if (!HARDWARE) return;
    const store = useAppStore.getState();
    const local = ["127.0.0.1", "localhost", "[::1]"].includes(window.location.hostname);
    const refresh = {
      drafts: store.fetchAgentDrafts,
      reviews: store.fetchInventoryReviews,
      inventory: store.fetchInventory,
      profiles: store.shotProfileChanged,
      dmx: store.fetchDmxTypes,
      shows: () => store.fetchShows({ newOnly: true }),
    };
    const updates = liveUpdates(refresh, () => loaded(useStateAppStore.getState()));
    const unsubscribe = useStateAppStore.subscribe((state, before) => {
      if (loaded(before) && !loaded(state)) updates.request();
    });
    let stream;
    // Keep existing show review access on LAN. Inventory and the change
    // stream are never requested from non-loopback clients.
    const lists = local ? ["drafts", "reviews"] : ["drafts"];
    function onFocus() {
      if (stream && stream.readyState === EventSource.OPEN) updates.request();
      else updates.request(...lists, "shows", ...(local ? ["inventory", "profiles", "dmx"] : []));
    }
    if (local && window.EventSource) {
      let started = false;
      stream = new EventSource("/api/agent/events");
      stream.onmessage = event => {
        started = true;
        updates.receive(JSON.parse(event.data));
      };
      stream.onerror = () => {
        if (!started) updates.request(...lists);
        started = true;
      };
    } else updates.request(...lists);
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      stream?.close();
      unsubscribe();
      updates.close();
    };
  }, []);

  // Reviews expire without a write. Drop them at their deadline locally.
  useEffect(() => {
    const expires = Math.min(...reviews.map(row => row.expires).filter(Number.isFinite));
    if (!Number.isFinite(expires)) return;
    const timer = setTimeout(() => {
      useAppStore.setState(state => ({ inventoryReviews: state.inventoryReviews.filter(row => row.expires == null || row.expires > Date.now()) }));
    }, Math.max(0, expires - Date.now()));
    return () => clearTimeout(timer);
  }, [reviews]);
}
