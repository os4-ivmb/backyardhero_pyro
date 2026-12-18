"""Return 10 ms amplitude peaks on the original YouTube clock. No inventory writes."""

import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile

RATE = 100
SAMPLE_RATE = 16000
MAX_SECONDS = 3600


def audio_peaks(path, ffmpeg):
    import numpy as np

    # Decode one second at a time. Retain the loudest sample in each bin
    # so a short transient survives even on a long timeline.
    command = [ffmpeg, "-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe",
               "-i", path, "-vn", "-ac", "1", "-ar", str(SAMPLE_RATE),
               "-t", str(MAX_SECONDS), "-f", "f32le", "pipe:1"]
    peaks = []
    samples = 0
    size = SAMPLE_RATE // RATE
    with subprocess.Popen(command, stdout=subprocess.PIPE) as decoder:
        while chunk := decoder.stdout.read(4 * SAMPLE_RATE):
            values = np.frombuffer(chunk, dtype="<f4")
            samples += len(values)
            if len(values) % size:
                values = np.pad(values, (0, -len(values) % size))
            bins = np.abs(values.reshape(-1, size)).max(axis=1)
            peaks.extend(np.rint(bins.clip(0, 1) * 255).astype("uint8").tolist())
    if decoder.returncode or not samples:
        raise ValueError("No decodable audio")
    return {"rate": RATE, "duration": samples / SAMPLE_RATE, "peaks": peaks}


def waveform(video_id):
    if not re.fullmatch(r"[a-zA-Z0-9_-]{11}", video_id):
        raise ValueError("Invalid YouTube video ID")
    import yt_dlp
    # Desktop launches on macOS may omit Homebrew from PATH.
    ffmpeg = shutil.which("ffmpeg", path=os.pathsep.join([
        os.environ.get("PATH", ""), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"]))
    if not ffmpeg:
        return {"error": "Install FFmpeg on the host to read YouTube audio."}
    with tempfile.TemporaryDirectory(prefix="byh-waveform-") as directory:
        options = {
            "format": "bestaudio", "outtmpl": os.path.join(directory, "audio.%(ext)s"),
            "noplaylist": True, "quiet": True, "no_warnings": True, "noprogress": True,
            "socket_timeout": 15, "retries": 1, "fragment_retries": 1,
            "max_filesize": 96 * 1024 * 1024,
            "match_filter": yt_dlp.utils.match_filter_func(f"!is_live & duration <= {MAX_SECONDS}"),
        }
        with yt_dlp.YoutubeDL(options) as ydl:
            info = ydl.extract_info("https://www.youtube.com/watch?v=" + video_id, download=True)
            if not info or info.get("is_live") or (info.get("duration") or 0) > MAX_SECONDS:
                return {"error": "Choose a recorded video up to one hour long."}
            path = ydl.prepare_filename(info)
        return audio_peaks(path, ffmpeg)


if __name__ == "__main__":
    # Let TemporaryDirectory clean up an incomplete download on host timeout.
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(1))
    try:
        print(json.dumps(waveform(sys.argv[1]), separators=(",", ":")))
    except ImportError:
        print(json.dumps({"error": "The host is missing its YouTube audio tools."}))
    except Exception:
        print(json.dumps({"error": "Couldn’t read this video’s audio. Try again or use a matching file."}))
