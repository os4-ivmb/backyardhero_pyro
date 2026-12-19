import { create } from "zustand";
import { apiUrl } from "../util/clientEnv.js";

// The host has one device-wide cloud login. Keep its status in memory so
// Settings and the top bar agree without exposing the stored tokens.
const useCloudSyncStore = create((set, get) => {
  let revision = 0;

  async function refreshStatus() {
    if (get().pending) return;
    const request = ++revision;
    try {
      const res = await fetch(apiUrl("/api/sync/status"), { cache: "no-store" });
      const status = await res.json();
      if (!res.ok) throw new Error(status.error || "Failed to load status.");
      if (request === revision) set({ status, statusError: null });
    } catch (err) {
      if (request === revision) set({ statusError: err.message });
    }
  }

  async function post(action, fallback, credentials) {
    if (get().pending) throw new Error("Cloud sync is busy.");
    // A status read started before login/logout must not undo its result.
    ++revision;
    set({ pending: action });
    try {
      const res = await fetch(apiUrl(`/api/sync/${action}`), {
        method: "POST",
        ...(credentials && {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(credentials),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || fallback);
      if (action !== "push") set({ status: data, statusError: null });
      return data;
    } finally {
      set({ pending: null });
    }
  }

  return {
    status: null,
    statusError: null,
    pending: null,
    refreshStatus,
    login: (email, password) => post("login", "Sign-in failed.", { email, password }),
    logout: () => post("logout", "Sign-out failed."),
    push: () => post("push", "Push failed."),
  };
});

export default useCloudSyncStore;
