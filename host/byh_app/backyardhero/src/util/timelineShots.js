export const cakeTypesWithFiringProfiles = (type) =>
  type === "CAKE_FOUNTAIN" ||
  type === "GENERIC" ||
  type === "CAKE_200G" ||
  type === "CAKE_350G" ||
  type === "CAKE_500G" ||
  type === "COMPOUND_CAKE";

// Cumulative distance from the first cell, in inches. The bar and its
// individual shot marks must follow the same path through the rack.
export function rackFuseDistances(cells, spacing = { x: 2.75, y: 2.75 }) {
  const distances = [0];
  for (let i = 1; i < cells.length; i++) {
    const [x1, y1] = String(cells[i - 1]).split("_").map(Number);
    const [x2, y2] = String(cells[i]).split("_").map(Number);
    distances.push(distances[i - 1] + Math.abs(x2 - x1) * spacing.x + Math.abs(y2 - y1) * spacing.y);
  }
  return distances;
}

// Derive a cue's shot-overlay timings + FUSED_LINE step boundaries. This is the
// expensive per-cue work (fused lines / rack shells); it lives here so it can
// be wrapped in a per-item useMemo inside TimelineItem, running only when the
// cue (or the fetched firing profiles / inventory) changes — not on every
// timeline re-render (scroll, playhead, another cue's drag). Returns times in
// the same [start_ms, end_ms(, color)] format the renderer expects.
// `sectionShots(cue, inventoryItem)` supplies marks for single sections.
export function computeShots(item, firingProfiles, inventory, sectionShots) {
  // A cue firing one section of a segmented piece has no shot profile of its
  // own -- the item's profile covers the whole piece, so don't overlay it.
  // Its marks come from the section's 3D effects instead.
  const section = (cue) => {
    const inv = sectionShots && cue.segmentId != null && inventory?.find((i) => i.id === cue.itemId);
    return inv ? sectionShots(cue, inv) : [];
  };
  const firingProfile =
    cakeTypesWithFiringProfiles(item.type) && item.itemId && item.segmentId == null
      ? firingProfiles[item.itemId]
      : null;
  let shots = firingProfile?.shot_timestamps || section(item);
  let fusedLineStepBoundariesSec = [];

  if (
    (item.type === "FUSED_AERIAL_LINE" || item.type === "FUSED_SHELL_LINE") &&
    item.shells && item.fuse && item.spacing
  ) {
    const burn_rate = item.fuse.burn_rate || 0;
    const spacing_inches = parseFloat(item.spacing) || 0;
    const fuse_burn_time_per_shell = (spacing_inches / 12) * burn_rate;
    shots = item.shells
      .map((shell, index) => {
        if (!shell) return null;
        let shotStartSec = 0;
        if (index > 0) {
          for (let i = 1; i <= index; i++) shotStartSec += fuse_burn_time_per_shell;
        }
        const shotEndSec = shotStartSec + 1.0;
        return [shotStartSec * 1000, shotEndSec * 1000];
      })
      .filter((shot) => shot !== null);
  }

  if (item.type === "FUSED_LINE" && Array.isArray(item.steps) && item.steps.length > 0) {
    const stepShots = [];
    const offsets = [];
    let acc = 0;
    item.steps.forEach((step, idx) => {
      if (idx > 0) acc += Math.max(0, Number(step.fuseDelay) || 0);
      offsets.push(acc);
      acc += Math.max(0, Number(step.duration) || 0);
    });
    fusedLineStepBoundariesSec = offsets.slice(1);
    item.steps.forEach((step, idx) => {
      const offsetSec = offsets[idx];
      const stepDur = Math.max(0, Number(step.duration) || 0);
      const marks = section(step);
      if (step.type === "FUSED_SHELL_LINE" && step.fusedShellLine) {
        const fl = step.fusedShellLine;
        const burn_rate = fl.fuse?.burn_rate || 0;
        const spacing_inches = parseFloat(fl.spacing) || 0;
        const fuse_burn_time_per_shell = (spacing_inches / 12) * burn_rate;
        (fl.shells || []).forEach((shell, sIdx) => {
          if (!shell) return;
          const inStepSec = sIdx * fuse_burn_time_per_shell;
          const startSec = offsetSec + inStepSec;
          const endSec = startSec + 1.0;
          stepShots.push([startSec * 1000, endSec * 1000]);
        });
      } else if (marks.length || (cakeTypesWithFiringProfiles(step.type) && step.itemId && step.segmentId == null && firingProfiles[step.itemId])) {
        const ts = marks.length ? marks : firingProfiles[step.itemId].shot_timestamps || [];
        ts.forEach((shot) => {
          const shotStartMs = shot[0];
          const shotEndMs = shot[1];
          const color = shot.length >= 3 ? shot[2] : null;
          const startMs = offsetSec * 1000 + shotStartMs;
          const endMs = offsetSec * 1000 + shotEndMs;
          if (color) stepShots.push([startMs, endMs, color]);
          else stepShots.push([startMs, endMs]);
        });
      } else {
        const startSec = offsetSec;
        const endSec = offsetSec + Math.max(0.2, stepDur);
        stepShots.push([startSec * 1000, endSec * 1000]);
      }
    });
    shots = stepShots;
  }

  if (item.type === "RACK_SHELLS" && item.fireableItem && item.rackSpacing && inventory.length > 0) {
    const fireableItem = item.fireableItem;
    const rackSpacing = item.rackSpacing;
    if (fireableItem.type === "fused" && fireableItem.fuse && fireableItem.cellData && fireableItem.cells) {
      const fuse = fireableItem.fuse;
      const fuseItem = inventory.find((inv) => inv.type === "FUSE" && String(inv.id) === String(fuse.type));
      const distances = rackFuseDistances(fireableItem.cells, rackSpacing);
      const inches = distances.at(-1);
      // Use the saved span (including the last shot's half second) until
      // reload. Older cues without a length fall back to the live fuse.
      const secPerInch = item.duration >= 0.5 && inches > 0
        ? (item.duration - 0.5) / inches : (fuseItem?.burn_rate || 0) / 12;
      shots = fireableItem.cellData
        .map((cellData, index) => {
          if (!cellData || !cellData.shellId) return null;
          const shotStartSec = distances[index] * secPerInch;
          const shotEndSec = shotStartSec + 0.5;
          return [shotStartSec * 1000, shotEndSec * 1000];
        })
        .filter((shot) => shot !== null);
    } else if (fireableItem.type === "single" && fireableItem.cellData && fireableItem.cellData[0]) {
      const cellData = fireableItem.cellData[0];
      const shell = inventory.find((inv) => inv.id === cellData.shellId);
      if (shell) {
        shots = [[0, 0.5 * 1000]];
      }
    }
  }

  return { shots, fusedLineStepBoundariesSec };
}
