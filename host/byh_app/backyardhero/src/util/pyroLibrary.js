// Wire format shared with the gateway through scripts/sync-simulation.mjs.
// Seed IDs are SHA-256 in base64url. Contributions use an additional 'p'.
export const libraryId = /^(?:p)?[A-Za-z0-9_-]{43}$/;
export const maxIndexBytes = 12 * 1024 * 1024;
export const maxContributionBytes = 640 * 1024;

export function readLibraryIndex(index) {
  if (index?.version !== 1 || !Array.isArray(index.rows) || !index.rows.length) {
    throw new Error("Unsupported or empty Pyro Library index.");
  }
  const ids = new Set();
  return index.rows.map((row) => {
    if (!Array.isArray(row) || row.length !== 5) throw new Error("Invalid library row.");
    const [id, fw_name, type, brand, flags] = row;
    if (typeof id !== "string" || !libraryId.test(id) || ids.has(id) ||
        typeof fw_name !== "string" || !fw_name.trim() || fw_name.length > 256 ||
        typeof type !== "string" || !/^[A-Z0-9_]{1,48}$/.test(type) ||
        typeof brand !== "string" || brand.length > 160 ||
        !Number.isInteger(flags) || flags < 0 || flags > 3) {
      throw new Error("Invalid Pyro Library entry.");
    }
    ids.add(id);
    return { id, fw_name, type, brand, has3d: !!(flags & 1), hasVideo: !!(flags & 2) };
  });
}

// Live per-account data stays out of the public, cacheable v1 index.
export async function libraryFeedback(endpoint, body, signal = AbortSignal.timeout(8000)) {
  const res = await fetch(endpoint + "?feedback=1", {
    method: "POST", cache: "no-store", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body), signal,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) throw Object.assign(new Error(data?.error || "Library feedback is unavailable."), { status: res.status });
  return data;
}
