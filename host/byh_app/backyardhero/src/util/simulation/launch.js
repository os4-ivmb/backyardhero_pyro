// The rack is viewed from above. Column zero is on the audience's left
// and row zero is at the back. Each axis spans the entire grid, including
// empty tubes, regardless of which cells fire or in what order.
export function axisAngle(index, count, sweep) {
  if (!(count > 1 && index >= 0 && index < count && sweep > 0 && sweep <= 180)) return 90;
  return 90 + (0.5 - index / (count - 1)) * sweep;
}

export function cueLaunch(cue) {
  const { launchAngle, launchElevationFt } = cue;
  return {
    angle: Number.isFinite(launchAngle) && launchAngle >= 0 && launchAngle <= 180 ? launchAngle : 90,
    elevation: Number.isFinite(launchElevationFt) ? launchElevationFt * 0.3048 : 0,
    depthAngle: 90,
  };
}

export function tubeLaunch(base, rack, key) {
  if (!rack?.sweep || !/^\d+_\d+$/.test(key)) return base;
  const [x, y] = key.split("_").map(Number);
  return {
    ...base,
    angle: base.angle + (axisAngle(x, rack.x_rows, rack.sweep.x) - 90),
    depthAngle: axisAngle(y, rack.y_rows, rack.sweep.y),
  };
}

// The local X axis points right and +Z points toward the audience. Pitch
// the fan into depth about X. The renderer's rising trail starts at 1.56
// times its average vertical speed, so scale both horizontal components.
export function launchDirection(base, localAngle = 90, localElevation = 0) {
  const angle = base.angle + (localAngle - 90);
  const tilt = (90 - angle) * Math.PI / 180;
  const pitch = (90 - base.depthAngle) * Math.PI / 180;
  const up = Math.cos(tilt);
  return {
    angle, depthAngle: base.depthAngle, elevation: base.elevation + localElevation,
    spread: Math.sin(tilt) * 1.56,
    vertical: up * Math.cos(pitch),
    depthSpread: up * Math.sin(pitch) * 1.56,
  };
}
