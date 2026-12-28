"""Register the installed Windows stdio helper using BYH's bundled Python."""

import json
import os
from pathlib import Path
import stat
import sys
import tempfile
import tomllib


def read_config(file):
    try:
        info = file.lstat()
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or not (info.st_mode & stat.S_IWUSR):
        raise OSError("Unsupported config file")
    return file.read_bytes()


def section(server, launch, newline):
    # JSON basic strings and string arrays have the same escapes in TOML.
    lines = [
        f"[mcp_servers.{server}]",
        "command = " + json.dumps(launch["command"], ensure_ascii=False),
        "args = " + json.dumps(launch["args"], ensure_ascii=False),
    ]
    if launch.get("env"):
        lines.append(f"[mcp_servers.{server}.env]")
        lines.extend(f"{json.dumps(k)} = {json.dumps(v)}" for k, v in launch["env"].items())
    return (newline.join(lines) + newline).encode("utf-8")


def register(directory, server, launch):
    if not directory.is_absolute() or directory.drive.startswith("\\\\"):
        return "unsupported"
    if directory.is_symlink() or (hasattr(directory, "is_junction") and directory.is_junction()):
        return "unsupported"
    directory.mkdir(mode=0o700, exist_ok=True)
    file = directory / "config.toml"
    previous = read_config(file)
    text = (previous or b"").decode("utf-8-sig")
    config = tomllib.loads(text)
    servers = config.setdefault("mcp_servers", {})
    if not isinstance(servers, dict):
        return "invalid"
    if servers.get(server) == launch:
        return "ok"
    newline = "\r\n" if "\r\n" in text or not text else "\n"
    new = section(server, launch, newline)
    if server in servers:
        # On "Set up again", replace only an unchanged entry written by BYH
        # for this exact installation, data folder and connection.
        _, script, connection, base = launch["args"]
        root = Path(script).parent.parent
        legacy = {
            "command": str(root.parent / "Backyard Hero.exe"),
            "args": [str(root / "mcp" / "byh-desktop.mjs"), connection, base],
            "env": {"ELECTRON_RUN_AS_NODE": "1"},
        }
        old = section(server, legacy, newline)
        if servers[server] != legacy or previous.count(old) != 1:
            return "conflict"
        updated = previous.replace(old, new)
    else:
        updated = (previous or b"") + ((newline * 2).encode() if text else b"") + new

    # Preserve other settings byte for byte, including comments and any BOM.
    servers[server] = launch
    if tomllib.loads(updated.decode("utf-8-sig")) != config:
        return "invalid"

    tmp = tempfile.NamedTemporaryFile(dir=directory, delete=False)
    try:
        with tmp:
            tmp.write(updated)
        if read_config(file) != previous:
            return "changed"
        os.replace(tmp.name, file)
    finally:
        Path(tmp.name).unlink(missing_ok=True)
    return "ok"


if __name__ == "__main__":
    try:
        print(register(Path(sys.argv[1]), sys.argv[2], json.loads(sys.argv[3])))
    except (UnicodeError, tomllib.TOMLDecodeError):
        print("invalid")
    except OSError:
        print("unavailable")
