"""Exercise the waveform decoder offline with impulses at known times."""
import importlib.util
from pathlib import Path
import shutil
import struct
import sys
import unittest
from unittest.mock import patch
import wave

with patch.object(sys, "path", [str(Path(__file__).resolve().parents[1] / "fp_gen"), *sys.path]):
    import video_waveform


class WaveformTest(unittest.TestCase):
    def test_rejects_non_video_ids(self):
        for value in ("", "file:///tmp/audio", "https://youtu.be/M7lc1UVf-VE", "a" * 12):
            with self.assertRaises(ValueError):
                video_waveform.waveform(value)

    @unittest.skipUnless(shutil.which("ffmpeg") and importlib.util.find_spec("numpy")
                         and importlib.util.find_spec("yt_dlp"), "needs the local audio tools")
    @patch("yt_dlp.YoutubeDL")
    def test_keeps_strength_and_time_across_chunks(self, youtube):
        downloader = youtube.return_value.__enter__.return_value
        downloader.extract_info.return_value = {"duration": 1.005}

        def fixture(info):
            path = youtube.call_args.args[0]["outtmpl"] % {"ext": "wav"}
            pcm = bytearray(2 * 16080)
            for index, value in [(159, -16384), (15999, 32767), (16079, 8192)]:
                struct.pack_into("<h", pcm, 2 * index, value)
            with wave.open(path, "wb") as output:
                output.setparams((1, 2, 16000, 0, "NONE", ""))
                output.writeframes(pcm)
            return path

        downloader.prepare_filename.side_effect = fixture
        result = video_waveform.waveform("M7lc1UVf-VE")
        downloader.extract_info.assert_called_once_with(
            "https://www.youtube.com/watch?v=M7lc1UVf-VE", download=True)
        self.assertEqual(result["rate"], 100)
        self.assertEqual(result["duration"], 1.005)
        self.assertEqual(result["peaks"], [128] + [0] * 98 + [255, 64])
        self.assertFalse(Path(youtube.call_args.args[0]["outtmpl"]).parent.exists())
