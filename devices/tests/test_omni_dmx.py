"""Exercise the actual DMX adapter and sketch handlers with simulated peripherals."""
from pathlib import Path
import re
import subprocess
import tempfile
import unittest

OMNI = Path(__file__).resolve().parents[1] / "byh_omni"


def handler(source, name):
    start = re.search(r"^(?:void|bool|uint8_t) " + name + r"\(", source, re.M).start()
    return source[start:source.index("\n}", start) + 2]


class DmxReceiverTests(unittest.TestCase):
    def test_receiver(self):
        s = (OMNI / "byh_omni.ino").read_text()
        controls = ['#include "control_cues.h"', 'ControlCues controlCues;',
                    s[s.index("enum MessageType {"):s.index("// Bit flags for ReceiverConfig")],
                    s[s.index("struct GenericMessage {"):s.index("// v37 OTA_DATA2")],
                    "ReceiverStatusMessage lastAckPayload;",
                    *[handler(s, name) for name in (
                        "syncDmxShow runDmxLoop handleShowStart resetSystem handleGeneric "
                        "receiverIdleForOta currentStateFlags buildStatus buildConfigResponse "
                        "refreshAckPayload dmxStatusChanged serviceAckRefresh handleDmxFrame readSerialLine").split()]]
        with tempfile.TemporaryDirectory() as tmp:
            for header in ("Arduino.h", "driver/uart.h", "driver/gpio.h", "esp_heap_caps.h",
                           "esp_rom_sys.h", "hal/uart_ll.h"):
                path = Path(tmp) / header
                path.parent.mkdir(exist_ok=True)
                path.touch()
            (Path(tmp) / "controls.h").write_text("\n".join(controls))
            binary = Path(tmp) / "test"
            subprocess.run(["c++", "-std=c++17", "-Wall", "-Wextra", "-Werror",
                            "-fsanitize=address,undefined", "-I", tmp, "-I", OMNI,
                            OMNI / "tests/dmx_receiver_test.cpp", OMNI / "omni_dmx_engine.cpp",
                            OMNI / "omni_rdm.cpp", "-lz", "-o", binary], check=True)
            for mode in ("nrf", "sx", "no-psram", "no-heap", "no-uart", "no-task"):
                with self.subTest(mode=mode):
                    subprocess.run([binary, mode], check=True, timeout=10)


if __name__ == "__main__":
    unittest.main()
