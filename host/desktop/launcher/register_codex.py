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


def register(directory, server, launch):
    if not directory.is_absolute() or directory.drive.startswith("\\\\"):
        return "unsupported"
    if directory.is_symlink() or (hasattr(directory, "is_junction") and directory.is_junction()):
        return "unsupported"
    directory.mkdir(mode=0o700, exist_ok=True)
    file = directory / "config.toml"
    previous = read_config(file)
    text = (previous or b"").decode("utf-8-sig")
    servers = tomllib.loads(text).get("mcp_servers", {})
    if not isinstance(servers, dict):
        return "invalid"
    if server in servers:
        return "ok" if servers[server] == launch else "conflict"

    # Keep the original bytes, including comments, formatting and any BOM.
    # JSON basic strings and string arrays have the same escapes in TOML.
    newline = "\r\n" if "\r\n" in text or not text else "\n"
    lines = [
        f"[mcp_servers.{server}]",
        "command = " + json.dumps(launch["command"], ensure_ascii=False),
        "args = " + json.dumps(launch["args"], ensure_ascii=False),
        f"[mcp_servers.{server}.env]",
        *(f"{json.dumps(key)} = {json.dumps(value)}" for key, value in launch["env"].items()),
    ]
    section = (newline * 2 if text else "") + newline.join(lines) + newline
    # Also catches an inline mcp_servers table that can't be extended.
    if tomllib.loads(text + section)["mcp_servers"][server] != launch:
        return "invalid"

    tmp = tempfile.NamedTemporaryFile(dir=directory, delete=False)
    try:
        with tmp:
            tmp.write(previous or b"")
            tmp.write(section.encode("utf-8"))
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
