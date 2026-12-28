"""Windows stdio entry point. Only the launcher sets Electron's process mode."""

import os
from pathlib import Path
import subprocess
import sys


if __name__ == "__main__":
    resources = Path(__file__).resolve().parents[1]
    if sys.argv[1:] == ["--manual"]:
        args = [resources / "mcp" / "byh-mcp.mjs"]
    elif len(sys.argv) == 3:
        args = [resources / "mcp" / "byh-desktop.mjs", *sys.argv[1:]]
    else:
        sys.exit("Expected a Backyard Hero connection ID and data folder.")
    # Use only the installed runtime and script. Pass the client's pipes
    # straight through so EOF still stops the helper when the client quits.
    result = subprocess.run(
        [resources.parent / "Backyard Hero.exe", *args],
        stdin=sys.stdin, stdout=sys.stdout, stderr=sys.stderr,
        env={**os.environ, "ELECTRON_RUN_AS_NODE": "1"},
    )
    sys.exit(result.returncode)
