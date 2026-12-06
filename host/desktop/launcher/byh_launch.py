"""Desktop-only launcher for the supervised Python services.

The Electron supervisor runs each service as

    python byh_launch.py <script.py> [args...]

with stdin connected to a pipe it never writes to. When the Electron main
process goes away for any reason (normal quit, crash, force quit, killed by
an installer) the pipe closes and the read below returns EOF. The service
then shuts down instead of living on as an orphan that holds the ports, the
serial port and files in the install directory.

Only the desktop bundle uses this file. Docker and the Raspberry Pi start the
scripts directly under supervisord, so their behaviour is unchanged.
"""

import atexit
import os
import runpy
import signal
import sys
import threading
import traceback

# How long a service gets to run its own SIGTERM handler (the daemon's
# daemon.stop()) before we hard-exit.
GRACE_S = 3.0


def _kill_own_group():
    # The supervisor spawns each service as a process-group leader on
    # macOS/Linux. Taking the group down also removes grandchildren such as
    # ffplay or esptool. Never do this when we are not the leader, or we
    # would signal whatever group we were started in.
    if os.name == "nt":
        return
    try:
        if os.getpgid(0) == os.getpid():
            os.killpg(os.getpid(), signal.SIGKILL)
    except OSError:
        pass


def _on_parent_gone():
    try:
        handler = signal.getsignal(signal.SIGTERM)
    except (ValueError, OSError):
        handler = None
    if callable(handler):
        try:
            if os.name == "nt":
                signal.raise_signal(signal.SIGTERM)
            else:
                os.kill(os.getpid(), signal.SIGTERM)
        except Exception:
            pass
        timer = threading.Timer(GRACE_S, lambda: (_kill_own_group(), os._exit(0)))
        timer.daemon = True
        timer.start()
        return
    _kill_own_group()
    os._exit(0)


def _watch_parent():
    try:
        while sys.stdin.buffer.read(4096):
            pass
    except Exception:
        pass
    _on_parent_gone()


def main():
    if len(sys.argv) < 2:
        print("usage: byh_launch.py <script.py> [args...]", file=sys.stderr)
        sys.exit(2)
    script = os.path.abspath(sys.argv[1])
    watching = os.environ.get("BYH_PARENT_WATCH", "1") == "1" and sys.stdin is not None
    if watching:
        threading.Thread(target=_watch_parent, name="byh-parent-watch", daemon=True).start()
    # Make the script see the same argv and import path it would get when
    # run directly.
    sys.argv = [script] + sys.argv[2:]
    sys.path[0] = os.path.dirname(script)
    if not watching:
        runpy.run_path(script, run_name="__main__")
        return
    code = 0
    try:
        runpy.run_path(script, run_name="__main__")
    except SystemExit as exc:
        if exc.code is None:
            code = 0
        elif isinstance(exc.code, int):
            code = exc.code
        else:
            print(exc.code, file=sys.stderr)
            code = 1
    except BaseException:
        traceback.print_exc()
        code = 1
    # The watcher thread is blocked reading stdin. Normal interpreter
    # shutdown would then abort ("could not acquire lock for <stdin>"), so
    # run the exit handlers and flush ourselves, then leave directly.
    try:
        atexit._run_exitfuncs()
    except Exception:
        traceback.print_exc()
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.flush()
        except Exception:
            pass
    os._exit(code)


if __name__ == "__main__":
    main()
