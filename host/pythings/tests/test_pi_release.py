"""Exercise the Pi updater without system services, the network, or hardware."""
import os
from pathlib import Path
import shutil
import subprocess

import pytest

PI = Path(__file__).resolve().parents[2] / "run" / "pi"
PRIOR = "os4ivmb/backyardhero@sha256:" + "1" * 64
CURRENT = "os4ivmb/backyardhero@sha256:" + "2" * 64


@pytest.fixture
def run(tmp_path):
    folder = tmp_path / "host/run/pi"
    tools = tmp_path / "bin"
    utils = tmp_path / "devices/utils"
    pin = folder / ".release-image"
    for directory in [folder, tools, utils]:
        directory.mkdir(parents=True)
    for name in ("update.sh", "update_dongle.sh", "release-image.sh", "docker-compose.yml"):
        shutil.copy(PI / name, folder)
    pin.write_text(PRIOR + "\n")

    def stub(file, body):
        file.write_text('#!/bin/bash\necho "$(basename "$0") $*" >> "$TRACE"\n' + body + "\n")
        file.chmod(0o755)

    stub(tools / "sudo", 'exec "$@"')
    stub(tools / "sleep", "exit 0")
    stub(tools / "systemctl", '[[ "$1" != restart || "$FAIL" != restart ]]')
    stub(tools / "docker", """
case "$*" in
  pull*) [[ "$FAIL" != pull ]] ;;
  *Config.Env*) echo "BYH_HOST_VERSION=1.0.1" ;;
  "image inspect"*) echo expected ;;
  "inspect"*) if [[ "$FAIL" == health ]]; then echo 'old healthy'; else echo 'expected healthy'; fi ;;
  *) exit 1 ;;
esac""")
    stub(folder / "install.sh", '[[ "$2" == --no-docker-pull ]]')
    stub(utils / "build_dongle.sh", "exit 1")
    stub(utils / "flash_dongle.py", '[[ "$1" == --help || "$FAIL" != usb ]]')
    (folder.parent / "preserve_data.py").write_text("pass\n")
    (utils / "release.py").write_text(f"""
import pathlib, sys, os
if sys.argv[1] == 'host':
    print('1.0.1', 'a'*40, '{CURRENT}')
else:
    if os.environ['FAIL'] == 'download': sys.exit(1)
    app = pathlib.Path(sys.argv[-1]) / 'os4_dongle_v38.bin'
    app.write_bytes(b'fixture')
    print(app)
""")

    def invoke(failure="", *options, dongle=False):
        trace = tmp_path / "trace"
        trace.touch()
        cmd = ["update_dongle.sh"] if dongle else ["update.sh", "--no-source"]
        env = {**os.environ, "TRACE": str(trace), "FAIL": failure, "PATH": str(tools) + os.pathsep + os.environ["PATH"]}
        result = subprocess.run(["bash", *cmd, "-y", *options], env=env, cwd=folder, text=True, capture_output=True)
        assert (result.returncode != 0) == bool(failure), (result.stdout, result.stderr)
        return trace.read_text(), pin.read_text().strip()
    return invoke


@pytest.mark.parametrize("problem", ["pull", "restart", "health"])
def test_preserve_prior_image(run, problem):
    trace, pin = run(problem)
    assert pin == PRIOR
    assert ("systemctl restart" in trace) == (problem != "pull")


def test_pin_exact_image(run):
    trace, pin = run()
    assert pin == CURRENT and "docker pull " + CURRENT in trace and "docker inspect" in trace


def test_no_image_never_pulls(run):
    trace, pin = run("", "--no-image")
    assert pin == PRIOR and "docker pull" not in trace and "--no-docker-pull" in trace


def test_prepare_before_stopping(run):
    trace, _ = run("download", dongle=True)
    assert "systemctl stop" not in trace


def test_restore_after_usb_failure(run):
    trace, _ = run("usb", dongle=True)
    assert trace.index("systemctl stop") < trace.index("--bin") < trace.index("systemctl start")
