"""When a show's music ends, so the host keeps the show running until then.

Leaving the running state stops the audio in the console and in the host audio
player, so a show that ended with its last cue would cut the song short.
"""

from .beat_flash import _as_obj, _num

# A player starts a little late, and the operator can still nudge the offset
# after the load. Better a second of silence than a clipped last note.
TAIL_S = 1.0


def _offset_ms(audio, tracks):
    """Show-level audio offset. Mirrors _resolve_offset() in audio_player.py."""
    if isinstance(audio, dict):
        for value in (audio.get('audioOffsetMs'), tracks[0].get('playbackOffsetMs'),
                      audio.get('playbackOffsetMs')):
            if isinstance(value, (int, float)):
                return _num(value) or 0.0
    return 0.0


def soundtrack_end_s(audio_file_raw):
    """Show time in seconds at which the music is over, tail included. 0 when
    there is no music. A track of unknown length counts as nothing: the show
    then ends as it would without it, or with the tracks that are known."""
    audio = _as_obj(audio_file_raw)
    tracks = audio
    if isinstance(audio, dict):
        tracks = audio['tracks'] if isinstance(audio.get('tracks'), list) else [audio]
    if not isinstance(tracks, list):
        return 0.0
    tracks = [t for t in tracks if isinstance(t, dict) and t.get('url')]
    length = sum(max(0.0, _num(t.get('durationSec')) or 0.0) for t in tracks)
    if not length:
        return 0.0
    # A positive offset starts the music before cue 0, so it also ends earlier.
    return max(0.0, length - _offset_ms(audio, tracks) / 1000.0 + TAIL_S)
