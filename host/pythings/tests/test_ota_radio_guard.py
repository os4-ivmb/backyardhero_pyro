"""v37 OTA guards: image radio support and the SX1280 chunk size."""
import struct
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

# Import the way the daemon runs (pc_daemon/ on sys.path), like conftest's
# `modules` fixture; `pc_daemon.protocol_handler...` isn't importable.
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'pc_daemon'))

from protocol_handler.OtaFlashDriver import (  # noqa: E402
    ESP_APP_DESC_MAGIC,
    ESP_APP_DESC_OFFSET,
    NRF_USB_MIN_FW,
    NRF_USB_WINDOW,
    OTA_CHUNK_BYTES,
    RADIO_NRF24,
    RADIO_SX1280,
    OtaFlashDriver,
    image_radios,
)


def fake_image(version: str, project: str = "byh_omni", size: int = 4096) -> bytes:
    img = bytearray(size)
    img[0] = 0xE9
    base = ESP_APP_DESC_OFFSET
    struct.pack_into("<I", img, base, ESP_APP_DESC_MAGIC)
    img[base + 16:base + 16 + len(version)] = version.encode()
    img[base + 48:base + 48 + len(project)] = project.encode()
    return bytes(img)


class _Parent:
    def mark_state_dirty(self):
        pass


def test_image_radios():
    assert image_radios("byh-omni 37 nrf24,sx1280") == {"nrf24", "sx1280"}
    assert image_radios("byh-omni") == {"nrf24"}          # v36 and older
    assert image_radios("os4-receiver") == {"nrf24"}
    assert image_radios(None) == {"nrf24"}


def test_old_image_refused_for_sx1280_receiver():
    drv = OtaFlashDriver(_Parent())
    ok, msg = drv.start_job("RX1", fake_image("byh-omni"), expected_project="byh_omni",
                            target_radio=RADIO_SX1280)
    assert not ok and "sx1280" in msg


def test_sx_image_refused_for_unknown_radio_code():
    drv = OtaFlashDriver(_Parent())
    ok, _ = drv.start_job("RX1", fake_image("byh-omni 37 nrf24,sx1280"),
                          expected_project="byh_omni", target_radio=7)
    assert not ok


def test_chunk_size_out_of_range_falls_back(monkeypatch):
    drv = OtaFlashDriver(_Parent())
    # Don't start the streaming thread.
    monkeypatch.setattr("threading.Thread.start", lambda self: None)
    ok, _ = drv.start_job("RX1", fake_image("byh-omni 37 nrf24,sx1280", size=7020),
                          expected_project="byh_omni", target_radio=RADIO_NRF24,
                          chunk_bytes=702)
    assert ok
    assert drv.state.chunk_bytes == 702 and drv.state.total_chunks == 10

    drv2 = OtaFlashDriver(_Parent())
    ok, _ = drv2.start_job("RX1", fake_image("byh-omni 37 nrf24,sx1280"),
                           expected_project="byh_omni", chunk_bytes=99999)
    assert ok and drv2.state.chunk_bytes == OTA_CHUNK_BYTES


@pytest.mark.parametrize("fw,radio,chunk_bytes,expected", [
    (NRF_USB_MIN_FW, RADIO_NRF24, 29, NRF_USB_WINDOW),
    (NRF_USB_MIN_FW - 1, RADIO_NRF24, 29, 1),
    (None, RADIO_NRF24, 29, 1),
    (49, RADIO_SX1280, 702, 1),
    (49, RADIO_SX1280, 29, 1),
    (49, RADIO_NRF24, 702, 1),
    (49, None, 29, 1),
])
def test_usb_window_only_for_supported_nrf_bases(monkeypatch, fw, radio, chunk_bytes, expected):
    monkeypatch.setattr("protocol_handler.OtaFlashDriver.sys", SimpleNamespace(platform="linux"))
    parent = SimpleNamespace(dongle_radio=radio, dongle_fw_version=fw, dongle_link="usb",
                             serial_addr="/dev/ttyACM0")
    drv = OtaFlashDriver(parent)
    monkeypatch.setattr("threading.Thread.start", lambda self: None)
    ok, why = drv.start_job("RX1", fake_image("byh-omni 49 nrf24,sx1280"),
                            expected_project="byh_omni", target_radio=radio, chunk_bytes=chunk_bytes)
    assert ok, why
    assert drv.snapshot()["max_in_flight"] == expected


@pytest.mark.parametrize("fw,radio,chunk_bytes,timeout", [
    (38, RADIO_NRF24, 29, 1.5),
    (39, RADIO_NRF24, 29, 1.5),
    (49, RADIO_NRF24, 29, 1.5),
    (None, RADIO_NRF24, 29, 5.0),
    (49, RADIO_SX1280, 702, 5.0),
])
@pytest.mark.parametrize("platform,port", [
    ("win32", "COM5"),
    ("darwin", None),
    ("linux", "/dev/cu.usbmodem01"),
    ("linux", "/dev/tty.usbmodem01"),
])
def test_desktop_paces_nrf_usb_by_ack(monkeypatch, fw, radio, chunk_bytes, timeout, platform, port):
    monkeypatch.setattr("protocol_handler.OtaFlashDriver.sys", SimpleNamespace(platform=platform))
    monkeypatch.setattr("threading.Thread.start", lambda self: None)
    parent = SimpleNamespace(dongle_radio=radio, dongle_fw_version=fw, dongle_link="usb",
                             serial_addr=port)
    drv = OtaFlashDriver(parent)
    ok, why = drv.start_job("RX1", fake_image("byh-omni 49 nrf24,sx1280"),
                            expected_project="byh_omni", target_radio=radio, chunk_bytes=chunk_bytes)
    assert ok, why
    assert drv.snapshot()["max_in_flight"] == 1
    assert drv._ack_timeout == timeout
