"""Base flasher regressions. Real Python children, no serial hardware."""
import os
import subprocess
import sys
import threading
import time
from pathlib import Path
from unittest.mock import Mock

import pytest


HOST = Path(__file__).resolve().parents[2]
BRIDGE = HOST / "tcp_serial_bridge"
LAUNCHER = HOST / "desktop" / "launcher" / "byh_launch.py"


@pytest.fixture
def base(monkeypatch):
    monkeypatch.syspath_prepend(str(BRIDGE))
    import flash_server as flash

    state = flash.FlashServerState(flash.BridgeIO(Mock(), Mock(), lambda: "COM5"))
    _, _, job = state.submit("app", {"0x10000": "dummy.bin"}, {})
    monkeypatch.setattr(flash, "list_dongle_ports", lambda: [])
    monkeypatch.setattr(flash, "resolve_dongle_port", Mock(return_value=None))
    monkeypatch.setattr(flash, "NEEDS_MANUAL_RESET_TIMEOUT_S", 0)
    return flash, state, job


def test_desktop_child_has_its_own_stdin(tmp_path):
    """BHAR-22. Leave the supervisor pipe open and idle for the entire job.

    Read stdin explicitly in the stand-in so even Unix catches accidental
    inheritance. On Windows Python itself can block during startup.
    """
    service = tmp_path / "service.py"
    service.write_text(
        "import sys\n"
        f"sys.path.insert(0, {str(BRIDGE)!r})\n"
        "import flash_server as f\n"
        "f.find_esptool = lambda: [sys.executable, '-m', 'esptool']\n"
        "f.ESPTOOL_CONNECT_TIMEOUT_S = 3\n"
        "job = f.FlashJob('test', 'app', {'0x10000': 'dummy.bin'}, {})\n"
        "job.port = 'COM5'\n"
        "assert f._run_esptool(job, job.port, 'default_reset') == 0\n"
        "print(job.snapshot()['log_tail'], flush=True)\n"
    )
    (tmp_path / "esptool.py").write_text(
        "import sys\n"
        "assert sys.stdin.buffer.read(1) == b''\n"
        "assert 'write_flash' in sys.argv and 'COM5' in sys.argv\n"
        "print('Child received EOF')\n"
    )
    with subprocess.Popen(
        [sys.executable, str(LAUNCHER), str(service)], cwd=tmp_path,
        env={**os.environ, "BYH_PARENT_WATCH": "1", "PYTHONPATH": str(tmp_path)},
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
    ) as service_proc:
        try:
            rc = service_proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            service_proc.kill()
            raise
        output = service_proc.stdout.read()
        assert rc == 0 and b"Child received EOF" in output, output


def test_silent_child_times_out_without_trying_other_ports(base, monkeypatch):
    flash, state, job = base
    monkeypatch.setattr(flash, "ESPTOOL_CONNECT_TIMEOUT_S", 0.25)
    tool = Mock(return_value=[sys.executable, "-c", "import time; time.sleep(5)"])
    monkeypatch.setattr(flash, "find_esptool", tool)
    flash._run_job(job, state)
    assert job.phase == "error" and "no output" in job.error and "COM5" in job.error
    assert job._process is None and job.exit_code and not job.current_offset
    tool.assert_called_once()
    flash.resolve_dongle_port.assert_not_called()
    state.bridge_io.resume_serial.assert_called_once()
    assert state.submit("app", {}, {})[0]


def test_partial_connect_visible_and_retry_follows_new_port(base, monkeypatch):
    flash, state, job = base
    monkeypatch.setattr(flash, "ESPTOOL_CONNECT_TIMEOUT_S", 1)
    flash.resolve_dongle_port.return_value = "COM7"
    tool = Mock(side_effect=[
        [sys.executable, "-c", "import time; print('Connecting...', end='', flush=True); time.sleep(5)"],
        [sys.executable, "-c", "print('Connected to ESP32-S2 on COM7:')"],
    ])
    monkeypatch.setattr(flash, "find_esptool", tool)
    worker = threading.Thread(target=flash._run_job, args=(job, state), daemon=True)
    worker.start()
    deadline = time.monotonic() + 3
    while "Connecting..." not in job.snapshot()["log_tail"] and time.monotonic() < deadline:
        time.sleep(0.01)
    assert job.phase == "connecting" and job._process.poll() is None
    worker.join(5)
    assert job.phase == "done" and job.detected_port == "COM7"
    assert any("--port COM7" in line and "--before no_reset" in line
               for line in job.snapshot()["log_tail"])
    state.bridge_io.resume_serial.assert_called_once()


@pytest.mark.parametrize("line", [
    "Chip is ESP32-S2", "Connected to ESP32-S2 on COM5:",
    "Writing at 0x00010000... (10 %)",
])
def test_timeout_cannot_interrupt_a_connected_child(base, monkeypatch, line):
    flash, state, job = base
    monkeypatch.setattr(flash, "ESPTOOL_CONNECT_TIMEOUT_S", 0.5)
    script = f"import time; print({line!r}, flush=True); time.sleep(0.7)"
    monkeypatch.setattr(flash, "find_esptool", lambda: [sys.executable, "-c", script])
    flash._run_job(job, state)
    assert job.phase == "done" and job.exit_code == 0
    flash.resolve_dongle_port.assert_not_called()


def test_failed_write_is_not_a_connection_retry(base, monkeypatch):
    flash, state, job = base
    script = "print('Writing at 0x00010000... (12 %)'); raise SystemExit(2)"
    monkeypatch.setattr(flash, "find_esptool", lambda: [sys.executable, "-c", script])
    flash._run_job(job, state)
    assert job.phase == "error" and job.exit_code == 2
    flash.resolve_dongle_port.assert_not_called()
    state.bridge_io.resume_serial.assert_called_once()
