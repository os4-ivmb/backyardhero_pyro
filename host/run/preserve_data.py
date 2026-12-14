"""Preserve uploads from the previous Compose app before container removal."""
import filecmp
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time

DATA = Path(__file__).resolve().parents[1] / "data"


def preserve_uploads():
    containers = subprocess.check_output(
        ["docker", "ps", "-a", "--filter", "name=^/firework-system$", "-q"], text=True).strip()
    if not containers:
        return
    details = json.loads(subprocess.check_output(["docker", "inspect", containers]))[0]
    if "BYH_DATA_DIR=/data" in details["Config"]["Env"]:
        return
    with tempfile.TemporaryDirectory(dir=DATA) as tmp:
        source = containers + ":/app/byh_app/public/uploads/."
        result = subprocess.run(["docker", "cp", source, tmp], capture_output=True, text=True)
        if result.returncode:
            if "could not find the file" in result.stderr.lower() or "no such file or directory" in result.stderr.lower():
                return
            raise RuntimeError(result.stderr)
        for kind in ("audio", "images"):
            folder = Path(tmp) / kind
            if not folder.exists():
                continue
            if folder.is_symlink():
                raise ValueError("Unexpected upload directory link")
            dest = DATA / "uploads" / kind
            dest.mkdir(parents=True, exist_ok=True)
            for src in folder.iterdir():
                if src.is_symlink() or not src.is_file():
                    raise ValueError("Unexpected upload entry " + src.name)
                target = dest / src.name
                if not target.exists():
                    with tempfile.NamedTemporaryFile(dir=dest, delete=False) as out, src.open("rb") as stream:
                        shutil.copyfileobj(stream, out)
                        out.flush()
                        os.fsync(out.fileno())
                    os.replace(out.name, target)
                if not filecmp.cmp(src, target, shallow=False):
                    raise RuntimeError("Conflicting upload " + src.name)


def backup():
    db = DATA / "backyardhero.db"
    if not db.exists():
        return
    directory = DATA / "update-backups"
    directory.mkdir(exist_ok=True)
    copy = directory / ("library-%d.tmp" % time.time_ns())
    from contextlib import closing
    with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as src, closing(sqlite3.connect(copy)) as dst:
        src.backup(dst)
        if dst.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
            raise RuntimeError("Backup integrity check failed")
    copy.rename(copy.with_suffix(".db"))
    for old in sorted(directory.glob("library-*.db"))[:-3]:
        old.unlink()


if __name__ == "__main__":
    DATA.mkdir(exist_ok=True)
    preserve_uploads()
    if "--backup" in sys.argv:
        backup()
