#!/usr/bin/env python3
"""Make public/sync-test/click-80bpm.mp3, the soundtrack of the console's sync test.

Needs ffmpeg. The first click is one beat (750 ms) in, so a player that fades
in or starts late does not swallow it. Every click is the same: host audio
moves the offset by restarting the file on a later beat. The numbers have to
match SYNC_TEST in src/util/syncTest.js and pc_daemon/protocol_handler/sync_test.py.
"""
import math
from pathlib import Path
import struct
import subprocess

RATE = 44100
BEAT_S = 0.75        # 80 bpm
CLICKS = 80          # one minute
OUT = Path(__file__).resolve().parents[1] / "public/sync-test/click-80bpm.mp3"


def main():
    pcm = [0.0] * int(RATE * (BEAT_S * CLICKS + 1.5))
    for beat in range(1, CLICKS + 1):
        start = round(beat * BEAT_S * RATE)
        for i in range(int(RATE * 0.06)):
            t = i / RATE
            tone = math.sin(2 * math.pi * 1500 * t) + 0.5 * math.sin(2 * math.pi * 3000 * t)
            pcm[start + i] = 0.55 * tone * math.exp(-t / 0.012)
    raw = b"".join(struct.pack("<hh", s, s) for s in (int(v * 32767) for v in pcm))
    OUT.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
                    "-f", "s16le", "-ar", str(RATE), "-ac", "2", "-i", "-",
                    "-c:a", "libmp3lame", "-b:a", "128k", "-metadata", "title=Sync test, 80 bpm",
                    str(OUT)], input=raw, check=True)
    print(OUT, OUT.stat().st_size)


if __name__ == "__main__":
    main()
