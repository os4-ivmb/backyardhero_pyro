import { DEFAULT_TRACK_BPM, trackAtShowTime } from '../utils/audioTracks.js';
import { MAX_TIME_MS, findGroup, lightOf, mixColor, toTimeMs } from './dmx.js';

/** Use the same song as the beat grid, even when another track is selected. */
export function measurePresetsAt(tracks, startTime) {
  const track = trackAtShowTime(tracks, startTime)?.track;
  if (!Number.isFinite(track?.bpm) || track.bpm <= 0 || !(track.durationSec > 0)) return [];
  const beats = track.beatsPerMeasure > 0 ? track.beatsPerMeasure : DEFAULT_TRACK_BPM.beatsPerMeasure;
  const measureMs = 60000 * beats / track.bpm;
  if (measureMs > MAX_TIME_MS || !toTimeMs(measureMs / 4)) return [];
  // Round each fraction independently to the receiver's 10 ms resolution.
  return [
    { fraction: '1', ms: toTimeMs(measureMs) },
    { fraction: '½', ms: toTimeMs(measureMs / 2) },
    { fraction: '¼', ms: toTimeMs(measureMs / 4) },
  ];
}

/** A bar can represent several lights when duplicate placements are grouped. */
export function lookAccentColors(items, lights) {
  const colors = new Set();
  for (const item of items) {
    const fixture = lightOf(item, lights);
    for (const entry of item.dmx?.groups || []) {
      if (findGroup(fixture, entry.group)?.type === 'color') colors.add(mixColor(entry.value));
    }
  }
  return [...colors];
}
