"""Beat sync flashes: work out the flash schedule for a show.

A timeline show's `show_config.beatSyncFlashes` (> 0) asks every loaded
receiver to flash its first 8 cue LEDs white on that many beats at the start
of the show, so the operator can set the audio sync offset by ear before the
first shot. The beats come from the first audio track's BPM and first-beat
offset (track 0 starts at show time 0). The receivers get the schedule once
per start (`beatflash IDENT <showId> <firstMs> <intervalMs> <count> <rep>`)
and time the flashes off their own synchronized show clock.

Mirrors `beatSyncPlan` / `normalizeShowConfig` in the web app's
util/showConfig.js.
"""

import json
import math

# The RF frame carries the count in one byte; the web app caps the field at
# the same value.
MAX_BEAT_SYNC_FLASHES = 64
# Wire limits of the BEAT_FLASH frame (uint32 first beat, uint16 interval).
_MAX_FIRST_BEAT_MS = 0xFFFFFFFF
_MAX_INTERVAL_MS = 0xFFFF
_MIN_INTERVAL_MS = 50
# Negative first-beat offsets this close to 0 count as a beat at 0.
BEAT_AT_ZERO_TOLERANCE_S = 0.05


def _as_obj(raw):
    if raw is None:
        return None
    if isinstance(raw, (dict, list)):
        return raw
    try:
        return json.loads(raw)
    except (TypeError, ValueError):
        return None


def _first_track(audio):
    """Track 0 from any stored `audio_file` shape: `{tracks: [...]}`, a bare
    list of tracks, or a single legacy track object."""
    if isinstance(audio, list):
        return audio[0] if audio and isinstance(audio[0], dict) else None
    if isinstance(audio, dict):
        tracks = audio.get('tracks')
        if isinstance(tracks, list):
            return tracks[0] if tracks and isinstance(tracks[0], dict) else None
        return audio
    return None


def _num(value):
    try:
        n = float(value)
    except (TypeError, ValueError):
        return None
    return n if math.isfinite(n) else None


def beat_flash_plan(show_config_raw, audio_file_raw):
    """{'count', 'first_ms', 'interval_ms', 'bpm'} or None when the show
    asks for no flashes, isn't a timeline show, or its first track has no
    usable BPM."""
    cfg = _as_obj(show_config_raw)
    if not isinstance(cfg, dict):
        return None
    if cfg.get('showType', 'timeline') != 'timeline':
        return None
    count = _num(cfg.get('beatSyncFlashes'))
    if count is None:
        return None
    count = min(int(round(count)), MAX_BEAT_SYNC_FLASHES)
    if count <= 0:
        return None

    track = _first_track(_as_obj(audio_file_raw))
    if not track:
        return None
    bpm = _num(track.get('bpm'))
    if bpm is None or bpm <= 0:
        return None
    period_s = 60.0 / bpm
    interval_ms = int(round(period_s * 1000))
    if interval_ms < _MIN_INTERVAL_MS or interval_ms > _MAX_INTERVAL_MS:
        return None

    first_s = _num(track.get('firstBeatOffsetSec')) or 0.0
    if -BEAT_AT_ZERO_TOLERANCE_S <= first_s < 0:
        # A beat a few ms before 0 (detector / manual rounding) is the song's
        # first beat; flash it at 0 rather than skipping to the next one.
        first_s = 0.0
    elif first_s < 0:
        # Same as the timeline's beat grid: skip beats before show time 0.
        first_s += math.ceil(-first_s / period_s) * period_s
    first_ms = int(round(first_s * 1000))
    if first_ms > _MAX_FIRST_BEAT_MS:
        return None
    return {
        'count': count,
        'first_ms': first_ms,
        'interval_ms': interval_ms,
        'bpm': bpm,
    }
