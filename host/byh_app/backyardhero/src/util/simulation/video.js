import { parseMetadata } from "../segments.js";
import { extractYouTubeVideoId } from "../youtube.js";

export function videoReference(item) {
  const videoId = extractYouTubeVideoId(item.youtube_link);
  if (!videoId || !/^[\w-]{11}$/.test(videoId)) return null;
  const start = Number(item.youtube_link_start_sec);
  const saved = parseMetadata(item.metadata).simulationVideo;
  const offset = saved?.videoId === videoId && Number.isFinite(saved.offset) ? saved.offset : 0;
  return { videoId, start: Number.isFinite(start) ? start : 0, offset };
}

export function withVideoOffset(item, offset) {
  const metadata = { ...parseMetadata(item.metadata) };
  const video = videoReference(item);
  if (video && Number.isFinite(offset) && offset !== 0) {
    metadata.simulationVideo = { videoId: video.videoId, offset };
  } else delete metadata.simulationVideo;
  return metadata;
}

// Duration may be unknown until the player starts buffering.
export function videoInRange(time, origin, length) {
  return time >= -origin && time < (length || Infinity) - origin;
}

// YouTube supplies the clock whenever the preview overlaps the recording.
// Remember frames sent to React so they don't turn into seeks on the next render.
export function createVideoSync(player) {
  let frame;
  let pending;
  let lastPosition;

  // Before the first playback YouTube can queue a paused seek yet keep
  // reporting the old timestamp until Play. Remember that specific sample.
  const stillAtPreviousFrame = position => pending?.from != null &&
    Math.abs(position - pending.from) < 0.001 && Math.abs(position - pending.position) >= 0.001;

  // Calibrate to the actual player position, even outside the current
  // section. Keep the displayed frame instead of seeking back to it.
  function zeroAtCursor(start, now) {
    const reported = player.getCurrentTime();
    const position = stillAtPreviousFrame(reported) ? pending.position : reported;
    if (!Number.isFinite(position)) return;
    const offset = Number((position - start).toFixed(3));
    const origin = start + offset;
    player.pauseVideo();
    lastPosition = position;
    pending = { play: false, position, expires: now + 1500 };
    frame = { ...frame, time: 0, origin, position, playing: false, linked: true };
    return offset;
  }

  function sync({ time, playing, origin, duration, length }, now) {
    const target = origin + time;
    const linked = videoInRange(time, origin, length);
    const position = Math.min(length || Infinity, Math.max(0, target));
    const play = linked && playing;
    const seek = !frame || frame.linked !== linked ||
      (linked ? frame.origin !== origin || frame.time !== time : frame.position !== position);
    const changed = !frame || (frame.playing && frame.linked) !== play;
    frame = { time, playing, origin, duration, linked, position };
    // Outside the clip the 3D clock continues on its own. Park YouTube
    // once at the nearest end rather than seeking on every local tick.
    if (!changed && !seek) return;
    const from = seek && !play ? player.getCurrentTime() : null;
    if (seek) player.seekTo(position, true);
    if (play) player.playVideo();
    else player.pauseVideo();
    pending = { play, position, from, expires: now + 1500 };
    lastPosition = position;
  }

  function read(now) {
    if (!frame) return;
    const state = player.getPlayerState();
    const position = player.getCurrentTime();
    if (!Number.isFinite(position) || state === 3 || state == null) return; // Buffering
    const playing = state === 1;
    if (pending) {
      if (!playing && stillAtPreviousFrame(position)) return;
      // Commands cross an iframe. Ignore stale samples until the latest
      // scrub/play request arrives, including transient play on a paused seek.
      if (now < pending.expires &&
          (playing !== pending.play || Math.abs(position - pending.position) > 0.3)) return;
      lastPosition = position;
      pending = null;
    }
    const { origin, duration } = frame;
    const ended = state === 0 && frame.playing && frame.linked;
    if (!ended && !playing && (!frame.playing || !frame.linked) &&
        Math.abs(position - lastPosition) < 0.001) return;
    lastPosition = position;
    const local = ended ? Math.max(frame.time, (player.getDuration() || position) - origin) : position - origin;
    const time = Math.min(duration, Math.max(0, local));
    const next = { time, playing: (playing || ended) && time < duration };
    // Stop at the end of a preview, but allow the user to play YouTube
    // past that point to locate a new starting frame.
    if (playing && frame.playing && time >= duration) player.pauseVideo();
    frame = { ...frame, ...next };
    return next;
  }

  return { sync, read, zeroAtCursor };
}
