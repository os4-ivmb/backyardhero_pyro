const CUES_PER_MODULE = 8;
export const CUES_PER_PAGE = 2 * 3 * CUES_PER_MODULE;

// Keep the original output index for continuity, independent of both the
// configured target number and the physical row it appears in.
export function cueModules(cues, page = 0) {
  const start = page * CUES_PER_PAGE;
  const end = Math.min(start + CUES_PER_PAGE, cues.length);
  const modules = [];
  for (let base = start; base < end; base += CUES_PER_MODULE) {
    const pins = cues.slice(base, base + CUES_PER_MODULE).map((target, offset) => ({
      target,
      index: base + offset,
    }));
    // Outputs 5–8 sit above 1–4. A four-channel receiver has just one row.
    modules.push(pins.length > 4 ? [pins.slice(4), pins.slice(0, 4)] : [pins]);
  }
  return modules;
}

// The daemon publishes two 64-bit blocks. Missing data is distinct from
// a known open circuit on the mobile display.
export function cueHasContinuity(continuity, index) {
  if (continuity?.length !== 2) return null;
  const block = continuity[Math.floor(index / 64)];
  if (block == null) return null;
  try {
    return (BigInt(block) & (1n << BigInt(index % 64))) !== 0n;
  } catch {
    return null;
  }
}
