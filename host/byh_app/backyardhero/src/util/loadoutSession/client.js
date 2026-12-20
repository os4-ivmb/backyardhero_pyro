import { checkCloudAuth } from "../../store/useCloudSyncStore.js";
import { apiUrl } from "../clientEnv.js";

export async function sessionRequest(action, data, signal) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const timer = setTimeout(cancel, action === "sync" ? 30000 : 25000);
  signal?.addEventListener("abort", cancel, { once: true });
  let res, body;
  try {
    res = await fetch(apiUrl("/api/loadout-session"), {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...data, action }), signal: controller.signal,
    });
    if (["create", "status", "refresh", "close"].includes(action)) checkCloudAuth(res);
    if (res.status !== 413) body = await res.json();
  } catch {
    throw new Error("Could not reach the helper session. Check your connection.");
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
  if (!res.ok) throw Object.assign(new Error(res.status === 413 ? "Loadout exceeds 2 MB." :
    body.error || "Could not update the session."), { status: res.status });
  return body;
}

export function remaining(ms) {
  const minutes = Math.max(0, Math.ceil(ms / 60000));
  if (minutes === 0) return "Expired";
  return (minutes >= 60 ? Math.floor(minutes / 60) + "h " : "") + (minutes % 60) + "m left";
}

export function age(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return (seconds < 60 ? seconds + "s" : Math.floor(seconds / 60) + "m") + " ago";
}
