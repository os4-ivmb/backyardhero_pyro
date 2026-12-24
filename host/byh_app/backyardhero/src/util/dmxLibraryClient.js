// The DMX Library from the browser. A host searches its downloaded copy and
// sends the rest through its own server. The cloud editor asks the site.
import { checkCloudAuth } from "../store/useCloudSyncStore.js";
import { HARDWARE, PROFILE, apiUrl } from "./clientEnv.js";
import { publicDeviceType, readDmxIndex } from "./dmxLibrary.js";
import { libraryFeedback } from "./pyroLibrary.js";

const endpoint = PROFILE === "cloud" ? "/api/dmx" : apiUrl("/api/dmx/library");

async function request(query, options) {
  const response = await fetch(endpoint + query, { cache: "no-store", ...options });
  const data = await response.json().catch(() => null);
  if (response.status === 401) {
    checkCloudAuth(response);
    throw Object.assign(new Error(HARDWARE ? "Sign in under Settings → Cloud to import or share lights." : "Sign in to the cloud again."), { status: 401 });
  }
  if (!response.ok || !data) {
    throw Object.assign(new Error(data?.error || "The DMX Library is unavailable."), { status: response.ok ? 502 : response.status });
  }
  return data;
}

export async function fetchDmxLibrary(refresh = false) {
  const data = await request("?index=1" + (refresh ? "&refresh=1" : ""));
  return { rows: readDmxIndex(data), stale: data.stale, downloaded: data.downloaded };
}

/** One light, ready to check and save. `library` ties it to its entry. */
export async function fetchDmxLight(id) {
  const data = await request("?id=" + encodeURIComponent(id));
  if (data.id !== id) throw new Error("This light changed. Refresh the library first.");
  return { tested: !!data.tested, type: { ...publicDeviceType(data.type), library: { id, receipt: data.receipt } } };
}

export const shareDmxLight = (type, tested) => request("", {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ type: publicDeviceType(type), tested }),
});

export const dmxFeedback = (body, signal) => libraryFeedback(endpoint, body, signal).catch((error) => {
  checkCloudAuth(error);
  throw error;
});
