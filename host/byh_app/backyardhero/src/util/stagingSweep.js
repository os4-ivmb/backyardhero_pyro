import fs from 'fs';
import path from 'path';

// `dir` is STAGING_DIR (passed in so this module has no '@/' imports and
// can be unit-tested directly). Firmware images staged for a flash are never deleted by the flash job, so
// they pile up in ota_staging/. Called whenever a new image is staged:
// removes entries older than maxAgeMs, never `keep` (the one just created).
// 24 h is far longer than any flash, so an image in use is never removed.
export function sweepStaging({ dir, keep = null, maxAgeMs = 24 * 60 * 60 * 1000 }) {
  let removed = 0;
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return removed;
  }
  const now = Date.now();
  for (const name of entries) {
    const full = path.join(dir, name);
    if (keep && path.resolve(full) === path.resolve(keep)) continue;
    try {
      if (now - fs.statSync(full).mtimeMs <= maxAgeMs) continue;
      fs.rmSync(full, { recursive: true, force: true });
      removed += 1;
    } catch {
      /* best effort */
    }
  }
  return removed;
}
