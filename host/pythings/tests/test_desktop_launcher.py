"""The desktop launcher stops a service when the Electron parent goes away."""

import subprocess
import sys
import time
from pathlib import Path

LAUNCHER = Path(__file__).resolve().parents[2] / "desktop" / "launcher" / "byh_launch.py"


def _run(tmp_path, body):
    script = tmp_path / "svc.py"
    script.write_text(body)
    proc = subprocess.Popen(
        [sys.executable, str(LAUNCHER), str(script), "arg1"],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        cwd=tmp_path,
    )
    time.sleep(0.5)
    assert proc.poll() is None
    proc.stdin.close()   # what the OS does when the parent dies
    return proc


def test_service_exits_when_stdin_closes(tmp_path):
    proc = _run(tmp_path, "import sys, time\nprint(sys.argv, __name__, flush=True)\ntime.sleep(60)\n")
    assert proc.wait(timeout=5) == 0
    out = proc.stdout.read().decode()
    assert "'arg1'" in out and "__main__" in out


def test_sigterm_handler_runs_first(tmp_path):
    marker = tmp_path / "stopped"
    proc = _run(tmp_path, (
        "import signal, sys, time\n"
        f"def stop(*_):\n    open({str(marker)!r}, 'w').write('1')\n    sys.exit(0)\n"
        "signal.signal(signal.SIGTERM, stop)\n"
        "while True:\n    time.sleep(0.05)\n"
    ))
    proc.wait(timeout=5)
    assert marker.exists()


def test_script_dir_is_on_import_path(tmp_path):
    (tmp_path / "helper_mod.py").write_text("VALUE = 7\n")
    sub = tmp_path / "run"
    sub.mkdir()
    proc = _run(tmp_path, "import helper_mod, time\nprint(helper_mod.VALUE, flush=True)\ntime.sleep(60)\n")
    proc.wait(timeout=5)
    assert proc.stdout.read().decode().strip() == "7"


def test_normal_exit_keeps_code_and_runs_atexit(tmp_path):
    script = tmp_path / "svc.py"
    script.write_text(
        "import atexit, sys, time\n"
        "atexit.register(lambda: print('cleanup', flush=True))\n"
        "time.sleep(0.3)\n"
        "sys.exit(5)\n"
    )
    # stdin stays open (as under the supervisor) until the script ends.
    proc = subprocess.Popen(
        [sys.executable, str(LAUNCHER), str(script)],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
    )
    assert proc.wait(timeout=10) == 5
    out = proc.stdout.read()
    proc.stdin.close()
    assert b"cleanup" in out
    assert b"Fatal Python error" not in out


def test_sigterm_handler_exit_is_clean(tmp_path):
    import signal as _signal
    script = tmp_path / "svc.py"
    script.write_text(
        "import signal, sys, time\n"
        "running = True\n"
        "def stop(*_):\n    global running\n    running = False\n"
        "signal.signal(signal.SIGTERM, stop)\n"
        "while running:\n    time.sleep(0.05)\n"
        "print('stopped', flush=True)\n"
    )
    proc = subprocess.Popen(
        [sys.executable, str(LAUNCHER), str(script)],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
    )
    time.sleep(0.5)
    proc.send_signal(_signal.SIGTERM)
    out, _ = proc.communicate(timeout=10)
    assert proc.returncode == 0
    assert b"stopped" in out and b"Fatal Python error" not in out
