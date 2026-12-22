"""Exercise the real driver thread and wire parser with an in-memory dongle."""
import binascii
import hashlib
import sys
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "pc_daemon"))
from protocol_handler import OtaFlashDriver as ota  # noqa: E402


def image(size=580, version=b"byh-omni 48"):
    data = bytearray(size)
    data[0] = 0xE9
    data[32:36] = ota.ESP_APP_DESC_MAGIC.to_bytes(4, "little")
    data[48:48 + len(version)] = version
    data[80:88] = b"byh_omni"
    data[288:] = (bytes(range(256)) * (size // 256 + 1))[288:size]
    return bytes(data)


@pytest.fixture
def link(modules, monkeypatch):
    cls = modules[0].BYHProtocolHandler
    monkeypatch.setattr(cls, "load_initial_receiver_cfg", lambda self: None)
    parent = SimpleNamespace(mark_state_dirty=lambda: None, debug_mode=False,
                             write_error=lambda msg: None, send_serial_command=lambda cmd: None,
                             queue_receiver_metadata=lambda *args: None)
    handler = parent.protocol_handler = cls(parent)
    handler.receivers = {"RX1": {"status": {"fwVersion": 46}}}
    monkeypatch.setattr(ota, "NACK_BACKOFF_S", 0)
    monkeypatch.setattr(ota, "POST_DONE_VERIFY_TIMEOUT_S", 0.02)
    return handler


def run(link, intercept, size=580):
    driver = link.ota_driver
    commands = []

    def send(line):
        cmd, *args = line.split()
        commands.append(cmd)
        if intercept(cmd, *args):
            return
        if cmd == "flash_begin":
            link.process_serial_in('{"type":"ota","ident":"RX1","phase":"begin_ok"}')
        elif cmd in ("flash_data", "flash_recover"):
            idx = int(args[0])
            link.process_serial_in(f"OA {idx} 2 {min((idx + 1) * 29, size)} 1")
        elif cmd == "flash_end":
            link.process_serial_in('{"type":"ota","phase":"end_sent"}')
            link.process_serial_in('{"type":"ota","phase":"done","ident":"RX1"}')
        elif cmd == "rxcfg":
            link.parent.protocol_handler.process_serial_in('{"type":"rxcfg","i":"RX1","fw":48,"bt":1,"rd":0}')

    link.parent.send_serial_command = send
    data = image(size)
    expected = dict(ident="RX1", version=48, product="omni", radio=0,
                    role="receiver", sha256=hashlib.sha256(data).hexdigest())
    ok, why = driver.start_job("RX1", data, expected_project="byh_omni",
                               target_radio=ota.RADIO_NRF24, expected=expected)
    assert ok, why
    driver._thread.join(timeout=5)
    assert not driver._thread.is_alive()
    return driver.snapshot(), commands


@pytest.fixture
def usb(link, monkeypatch):
    monkeypatch.setattr(ota, "sys", SimpleNamespace(platform="linux"))
    link.parent.dongle_fw_version = 37
    link.parent.dongle_radio = ota.RADIO_NRF24
    link.parent.dongle_link = "usb"
    monkeypatch.setattr(ota, "CHUNK_ACK_TIMEOUT_S", 0.05)
    return link


@pytest.mark.parametrize("size,advertised,stride,chunk_count", [
    (1062064, 702, 117, 9078),  # RX348, v52: previously 1513 six-frame commands
    (3 * 117 + 25, 702, 117, 4),  # final command would be exactly 64 bytes with LF
    (4 * 89, 89, 89, 4),  # a smaller limit still applies, even on full USB packets
])
def test_sx_usb_transfer(usb, tmp_path, size, advertised, stride, chunk_count):
    usb.parent.dongle_radio = ota.RADIO_SX1280
    usb.parent.dongle_ota_max = advertised
    usb.parent.dongle_fw_version = 52
    usb.parent.serial_addr = "/dev/cu.usbmodem01"
    usb.parent.is_armed = False
    usb.receivers["RX1"]["status"].update(radio=1, boardType=1, lmt=time.time() * 1000)
    data = image(size, version=b"byh-omni 52 nrf24,sx1280")
    path = tmp_path / "byh_omni_v52.bin"
    path.write_bytes(data)
    expected = dict(ident="RX1", version=52, product="omni", radio=1,
                    role="receiver", sha256=hashlib.sha256(data).hexdigest())
    received = bytearray()
    first = []

    def send(line):
        cmd, *args = line.split()
        if cmd == "flash_begin":
            assert args == ["RX1", str(size), str(chunk_count), f"{binascii.crc32(data):08x}", "2"]
            usb.process_serial_in('{"type":"ota","ident":"RX1","phase":"begin_ok","otamax":%d}' % advertised)
        elif cmd == "flash_data":
            idx = int(args[0])
            wire = (line + "\n").encode("ascii")
            assert len(wire) <= 252 and len(wire) % 64 != 0
            if idx == 0:
                first.append(wire)
                if len(first) == 1:
                    usb.process_serial_in("ON 0 0 0 0 0 65535 0 0")
                    return
            assert len(received) == idx * stride
            received.extend(bytes.fromhex(args[1]))
            usb.process_serial_in(f"OA {idx} 2 {len(received)} 1")
        elif cmd == "flash_end":
            assert received == data
            usb.process_serial_in('{"type":"ota","phase":"done","ident":"RX1"}')
        elif cmd == "rxcfg":
            usb.process_serial_in('{"type":"rxcfg","i":"RX1","fw":52,"bt":1,"rd":1}')

    usb.parent.send_serial_command = send
    ok, why = usb.start_ota_flash("RX1", path, expected=expected)
    assert ok, why
    usb.ota_driver._thread.join(timeout=5)
    state = usb.ota_driver.snapshot()
    assert state["verified"], state
    assert state["chunk_bytes"] == stride and state["max_in_flight"] == 1
    assert state["chunks_acked"] == chunk_count and state["bytes_acked"] == size
    assert state["chunks_retried"] == 1 and first[0] == first[1]


def test_sx_usb_incorrect_byte_count_stops_before_next_chunk(usb):
    usb.parent.dongle_radio = ota.RADIO_SX1280
    driver = usb.ota_driver
    commands = []

    def send(line):
        cmd = line.split()[0]
        commands.append(cmd)
        if cmd == "flash_begin":
            usb.process_serial_in('{"type":"ota","phase":"begin_ok","otamax":702}')
        elif cmd == "flash_data":
            usb.process_serial_in("OA 0 2 149 1")  # 64 extra hex characters

    usb.parent.send_serial_command = send
    data = image(version=b"byh-omni 52 nrf24,sx1280")
    ok, why = driver.start_job("RX1", data, expected_project="byh_omni",
                               target_radio=ota.RADIO_SX1280, chunk_bytes=702)
    assert ok, why
    driver._thread.join(timeout=5)
    state = driver.snapshot()
    assert commands == ["flash_begin", "flash_data", "flash_abort"]
    assert state["phase"] == "error" and state["bytes_acked"] == 0
    assert "149 bytes, expected 117" in state["error"]


@pytest.mark.parametrize("platform,port,fw,missing_data,missing_ack", [
    ("win32", "COM5", 39, 3696, 8351),
    ("linux", "/dev/cu.usbmodem01", 50, 2628, 3552),
])
def test_desktop_stream_survives_two_usb_stalls(link, daemon, monkeypatch, platform, port, fw,
                                              missing_data, missing_ack):
    # Simulate lost input with continuing heartbeats, then a lost ACK and
    # total silence. The macOS bridge runs outside the Linux container.
    monkeypatch.setattr(ota, "sys", SimpleNamespace(platform=platform))
    link.parent.serial_addr = port
    link.parent.dongle_fw_version = fw
    link.parent.dongle_radio = ota.RADIO_NRF24
    link.parent.dongle_link = "usb"
    driver = link.ota_driver
    daemon.protocol_handler = link
    resyncs = []
    monkeypatch.setattr(daemon, "_start_dongle_resync", lambda: resyncs.append(driver.snapshot()["phase"]))
    now = 100.0
    monkeypatch.setattr(ota, "time", SimpleNamespace(monotonic=lambda: now, time=lambda: now))

    def wait(timeout):
        nonlocal now
        now += timeout
        return False

    monkeypatch.setattr(driver._event_cond, "wait", wait)
    monkeypatch.setattr(driver._event_cond, "wait_for", lambda predicate, timeout: predicate() or wait(timeout))
    received = bytearray()
    stalls = {}
    size = 392608

    def send(cmd, *args):
        nonlocal now
        assert not resyncs
        if cmd == "flash_ping":
            return True
        if cmd not in ("flash_data", "flash_recover"):
            return
        idx = int(args[0])
        assert idx == driver.snapshot()["chunks_acked"]
        now += 0.005
        if idx in (missing_data, missing_ack):
            elapsed = now - stalls.setdefault(idx, now)
            if idx == missing_data and elapsed < 8:
                link.process_serial_in(f"OS {idx} {idx} 0 {idx-1} {idx*29} 1 0")
                return True
            if idx == missing_ack and elapsed < 4:
                if len(received) == idx * 29:
                    received.extend(bytes.fromhex(args[1]))
                return True
            daemon._last_dongle_resync_ts = 0
            daemon._handle_serial_reopened({"port": port})
            link.process_serial_in(f"OS {idx} {idx} 0 {idx-1} {idx*29} 1 1 {len(stalls)}")
        if len(received) == idx * 29:
            if cmd == "flash_recover":
                link.process_serial_in(f"ON {idx} 0 0 0 0 {idx-1} 0 0")
                return True
            received.extend(bytes.fromhex(args[1]))
        link.process_serial_in(f"OA {idx} 2 {len(received)} 1")
        return True

    state, commands = run(link, send, size)
    assert state["verified"] and state["total_chunks"] == 13539
    assert state["max_in_flight"] == 1 and driver._ack_timeout == 1.5
    assert resyncs == ["done"] and received == image(size)
    assert commands.count("flash_begin") == commands.count("flash_end") == 1
    assert "flash_abort" not in commands
    assert driver._last_heartbeat["usb_reconnects"] == 2


def test_nack_with_later_ack_gets_immediate_replay(usb):
    sent = []

    def reject(cmd, *args):
        if cmd == "flash_data" and int(args[0]) < 4:
            sent.append(int(args[0]))
            if len(sent) == 4:
                usb.process_serial_in("ON 0 0 0 0 0 65535 0 0")
                for idx in range(1, 4):
                    usb.process_serial_in(f"OA {idx} 2 {29*(idx+1)} 2")
            return True
        if cmd == "flash_recover":
            assert args == ("0", "0")
            assert usb.ota_driver.snapshot()["bytes_acked"] == 0

    state, commands = run(usb, reject)
    assert state["verified"] and state["chunks_retried"] == 1
    assert sent == [0, 1, 2, 3] and commands.count("flash_recover") == 1


def test_sliding_window_keeps_bytes_in_order_and_measures_only_streaming(usb, monkeypatch):
    size = 395040  # partial final chunk
    clock = 100.0
    monkeypatch.setattr(ota, "time", SimpleNamespace(monotonic=lambda: clock, time=lambda: clock))
    outstanding, depths = [], []
    received = bytearray()

    def delayed(cmd, *args):
        nonlocal clock
        if cmd in ("flash_begin", "flash_end"):
            clock += 2
        if cmd != "flash_data":
            return
        idx = int(args[0])
        received.extend(bytes.fromhex(args[1]))
        outstanding.append(idx)
        depths.append(len(outstanding))
        # The dongle handles one command at a time. Hold replies until the
        # queue fills, then release one per new send. Drain periodically.
        drain = (idx + 1) % ota.USB_DRAIN_INTERVAL == 0 or len(received) == size
        while outstanding and (len(outstanding) == ota.NRF_USB_WINDOW or drain):
            head = outstanding.pop(0)
            clock += 0.004
            usb.process_serial_in(f"OA {head} 2 {min((head+1)*29, size)} 2")
        return True

    state, commands = run(usb, delayed, size)
    assert state["verified"] and not state["chunks_retried"]
    assert state["max_in_flight"] == ota.NRF_USB_WINDOW
    assert depths[:6] == [1, 2, 3, 4, 4, 4] and max(depths) == 4
    assert depths[ota.USB_DRAIN_INTERVAL] == 1
    assert not outstanding and received == image(size)
    assert state["bytes_acked"] == size and commands.count("flash_end") == 1
    assert state["bytes_per_second"] == round(size / (state["total_chunks"] * 0.004), 1)


def test_window_gap_needs_explicit_replay_before_progress(usb):
    data, recovered = [], []

    def gap(cmd, *args):
        if cmd == "flash_data":
            idx = int(args[0])
            data.append(idx)
            if idx == 0:
                usb.process_serial_in("OA 2 2 87 2")  # unsolicited, not yet sent
            if idx == 3:
                usb.process_serial_in("OA 0 2 29 2")
                usb.process_serial_in("OA 0 2 29 2")  # duplicate
                usb.process_serial_in("OS 4 4 4 3 116 1 2")
                usb.process_serial_in("OA 3 2 116 2")  # ACKs 1 and 2 lost
            if idx < 4:
                return True
        if cmd == "flash_recover":
            recovered.append((args, usb.ota_driver.snapshot()["bytes_acked"]))
            # A cached ACK names the requested chunk but reports the latest
            # total. Only the named chunk may advance the byte count.
            usb.process_serial_in(f"OA {args[0]} 2 116 0")
            return True

    state, commands = run(usb, gap)
    assert state["verified"] and commands.count("flash_end") == 1
    assert data == list(range(20))
    assert recovered == [(("1", "0"), 29), (("2", "0"), 58)]
    assert state["serial_dropped"] == state["chunks_retried"] == 2


def test_window_retries_nacks_without_overrunning_a_gap(usb):
    sent = []

    def reject(cmd, *args):
        if cmd == "flash_data":
            sent.append(int(args[0]))
            if len(sent) == 4:
                usb.process_serial_in("OA 0 2 29 2")
                for idx in range(1, 4):
                    usb.process_serial_in(f"ON {idx} 1 1 2 0 0 29 0")
            return len(sent) <= 4

    state, _ = run(usb, reject)
    assert state["verified"] and state["chunks_retried"] == 3
    assert sent == [0, 1, 2, 3] + list(range(1, 20))


@pytest.mark.parametrize("fatal", [True, False])
def test_window_stops_on_later_fatal_or_cancellation(usb, fatal):
    def stop(cmd, *args):
        if cmd == "flash_data":
            if args[0] == "2":
                if fatal:
                    usb.process_serial_in("ON 2 0 0 0 0 65535 0 1")
                else:
                    usb.ota_driver.abort()
            return True

    state, commands = run(usb, stop)
    assert state["phase"] == ("error" if fatal else "aborted")
    assert not state["bytes_acked"]
    assert commands == ["flash_begin"] + ["flash_data"] * 3 + ([] if fatal else ["flash_abort"])


@pytest.mark.parametrize("size", [395040, 1063248])
def test_lost_ack_at_midpoint_and_retry(link, monkeypatch, size):
    monkeypatch.setattr(ota, "CHUNK_ACK_TIMEOUT_S", 0.005)
    midpoint = (size // 29) // 2
    seen = []

    def drop(cmd, *args):
        if cmd == "flash_data":
            idx = int(args[0])
            seen.append(idx)
            if idx == midpoint and len(seen) == midpoint + 1:
                # A heartbeat can count duplicate ACKs. It can never
                # substitute for the individual reply or skip a chunk.
                link.process_serial_in(f"OS 25000 25000 5 {idx} 0 1 1")
                link.process_serial_in(f"OA {idx - 1} 2 0 1")
                return True

    state, commands = run(link, drop, size)
    expected = list(range((size + 28) // 29))
    assert seen == expected[:midpoint + 1] + expected[midpoint:]
    assert state["phase"] == "done" and state["verified"]
    assert state["chunks_retried"] == state["serial_dropped"] == 1
    assert state["progress_pct"] == 100 and state["bytes_acked"] == size
    assert commands.count("flash_end") == 1 and "flash_abort" not in commands


@pytest.mark.parametrize("stage", ["flash_begin", "flash_data", "flash_end"])
def test_silence_releases_session_before_retry(link, monkeypatch, stage):
    for name in ("BEGIN_TIMEOUT_S", "DONGLE_SILENCE_ABORT_S", "REJOIN_DEADLINE_S"):
        monkeypatch.setattr(ota, name, 0.02)
    monkeypatch.setattr(ota, "CHUNK_ACK_TIMEOUT_S", 0.03)

    def drop(cmd, *args):
        if cmd == "flash_abort":
            assert link.ota_driver.is_busy()
        return cmd == stage and (stage != "flash_data" or args[0] == "10")

    state, commands = run(link, drop)
    assert state["phase"] == "error"
    assert commands[-1] == "flash_abort" and commands.count("flash_abort") == 1
    # The prior abort's acknowledgment can arrive after a new submission.
    def late_abort(cmd, *args):
        if cmd == "flash_begin":
            link.process_serial_in('{"type":"ota","phase":"aborted"}')

    state, commands = run(link, late_abort)
    assert state["verified"] and "flash_abort" not in commands


@pytest.mark.parametrize("response", [
    "CV flash_data: not in OTA stream phase",
    "INFO: reset_reason=3",
    '{"type":"ota","phase":"error","err":"stream_timeout"}',
    "ON 10 0 0 0 0 9 290 1",
])
def test_dongle_left_session(link, response):
    resynced = []

    def reject(cmd, *args):
        if cmd == "flash_data" and args[0] == "10":
            assert link.ota_driver.defer_reopen_sync(lambda: resynced.append(link.ota_driver.is_busy()))
            link.process_serial_in(response)
            return True

    state, commands = run(link, reject)
    assert state["phase"] == "error" and state["progress_pct"] == 50
    assert commands[-1] == "flash_data" and not state["chunks_retried"]
    assert resynced == [False]
    assert not link.ota_driver.defer_reopen_sync(lambda: None)


def test_boot_log_preserves_silence_and_missing_recovery_counter(link, monkeypatch, capsys):
    now = 100.0
    monkeypatch.setattr(ota, "time", SimpleNamespace(monotonic=lambda: now, time=lambda: now))

    def restart(cmd, *args):
        nonlocal now
        if cmd == "flash_data" and args[0] == "10":
            link.process_serial_in("OS 10 10 10 9 290 1 0")
            now += 13.11
            link.process_serial_in("INFO: reset_reason=3 cause=ota_usb_tx_stall")
            return True

    state, commands = run(link, restart)
    assert "restarted" in state["error"] and "flash_end" not in commands
    assert link.ota_driver._last_heartbeat["usb_reconnects"] is None
    log = capsys.readouterr().out
    assert "cause=ota_usb_tx_stall" in log and "seconds since reply=13.11" in log


def test_pongs_do_not_keep_stalled_session_alive(link, monkeypatch):
    # Advance monotonic time by 4s per unsuccessful attempt.
    now = 50.0
    monkeypatch.setattr(ota, "time", SimpleNamespace(monotonic=lambda: now, time=lambda: 0))

    def stuck(cmd, *args):
        nonlocal now
        if cmd == "flash_ping":
            link.process_serial_in("OP 123 18 10 8 9 2")
        if cmd in ("flash_data", "flash_recover") and args[0] == "10":
            now += 4
            link.process_serial_in("OS 18 10 8 9 290 1 2")
            link.process_serial_in("ON 10 0 0 0 0 9 290 0")
            return True

    state, commands = run(link, stuck)
    assert "no chunk progress" in state["error"]
    assert "flash_recover" in commands and commands[-1] == "flash_abort"
    assert state["progress_pct"] == 50 and state["serial_dropped"] == 2


def test_abort_during_recovery_never_sends_a_late_replay(link):
    def cancel(cmd, *args):
        if cmd == "flash_ping":
            assert link.ota_driver.abort()[0]
        if cmd == "flash_data" and args[0] == "10":
            link.process_serial_in("ON 10 0 0 0 0 9 290 0")
            return True

    state, commands = run(link, cancel)
    assert state["phase"] == "aborted"
    assert commands[-2:] == ["flash_ping", "flash_abort"]
    assert commands.count("flash_abort") == 1


def test_busy_begin_does_not_abort_another_session(link):
    def busy(cmd, *args):
        if cmd == "flash_begin":
            link.process_serial_in("CV BUSY OTA")
            return True

    state, commands = run(link, busy)
    assert state["phase"] == "error" and commands == ["flash_begin"]


def test_handler_swap_keeps_the_active_job(link):
    def reconnect(cmd, *args):
        if cmd == "flash_data" and args[0] == "10":
            replacement = type(link)(link.parent)
            replacement.receivers = link.receivers
            link.parent.protocol_handler = replacement
            assert replacement.ota_driver is link.ota_driver
            assert replacement.dongle_flash_driver is link.dongle_flash_driver
            assert replacement.ota_driver.is_busy()
            replacement.process_serial_in("OA 10 2 319 1")
            return True

    state, _ = run(link, reconnect)
    assert state["verified"]


def test_usb_update_blocks_receiver_ota(link, monkeypatch):
    monkeypatch.setattr(link.dongle_flash_driver, "is_busy", lambda: True)
    ok, reason = link.start_ota_flash("RX1", "unused")
    assert not ok and "USB" in reason
