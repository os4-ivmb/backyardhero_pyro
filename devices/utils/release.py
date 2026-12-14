#!/usr/bin/env python3
"""Fetch published releases for offline use or Pi updates. Requires OpenSSL 3+."""
import argparse
import base64
import hashlib
import json
from pathlib import Path
import re
import subprocess
import tempfile
import urllib.request

from firmware import PRODUCTS, SUFFIXES, validate_app

TRUST = Path(__file__).resolve().parents[2] / "host/byh_app/backyardhero/src/util/firmwareTrust.json"
BASE = "https://backyard-hero.com/download/"


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def read(relative, limit):
    with urllib.request.build_opener(NoRedirect).open(BASE + relative, timeout=30) as response:
        data = response.read(limit + 1)
        if not data or len(data) > limit:
            raise ValueError("invalid response length")
        return data


def verified(feed, public_key):
    if not public_key:
        raise ValueError("no trusted release key configured")
    with tempfile.TemporaryDirectory() as tmp:
        directory = Path(tmp)
        (directory / "public").write_text(public_key)
        (directory / "record").write_bytes(feed["payload"].encode())
        (directory / "signature").write_bytes(base64.b64decode(feed["signature"], validate=True))
        subprocess.run(["openssl", "pkeyutl", "-verify", "-pubin", "-inkey", "public",
                        "-rawin", "-in", "record", "-sigfile", "signature"],
                       cwd=tmp, check=True, stdout=subprocess.DEVNULL)
    record = json.loads(feed["payload"])
    if record["version"] != feed["version"] or not re.fullmatch("[0-9a-f]{40}", record["commit"]):
        raise ValueError("inconsistent release record")
    return record


def host_release(public_key):
    record = verified(json.loads(read("desktop/manifest.json", 65536)), public_key)
    if (not re.fullmatch(r"\d+\.\d+\.\d+", record["version"])
            or not re.fullmatch(r"os4ivmb/backyardhero@sha256:[0-9a-f]{64}", record["image"])):
        raise ValueError("unexpected host release")
    print(record["version"], record["commit"], record["image"])


def firmware_release(product, dest, public_key):
    prefix = "firmware/" + product + "/"
    feed = json.loads(read(prefix + "latest.json", 65536))
    meta = verified(feed, public_key)
    project = PRODUCTS[product][0]
    version = meta["version"]
    stem = f"{project}_v{version}"
    if (meta["product"] != product or meta["project"] != project
            or not re.fullmatch(r"[1-9]\d{0,2}", version) or int(version) > 255
            or meta["link"] != BASE + prefix + stem + ".bin" or meta["link"] != feed["link"]):
        raise ValueError("unexpected product, version or download URL")
    dest.mkdir(parents=True, exist_ok=True)
    files = {}
    for suffix in SUFFIXES:
        name = stem + suffix
        info = meta["files"][name]
        content = read(prefix + name, 1310720)
        if len(content) != info["size"] or hashlib.sha256(content).hexdigest() != info["sha256"]:
            raise ValueError("invalid release file " + name)
        files[name] = content
    validate_app(files[stem + ".bin"], meta)
    for name, content in files.items():
        with (dest / name).open("xb") as file:
            file.write(content)
    (dest / "latest.json").write_text(json.dumps(feed, indent=2) + "\n")
    print((dest / (stem + ".bin")).resolve())


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("product", choices=[*PRODUCTS, "host"])
    parser.add_argument("--dest", type=Path)
    args = parser.parse_args()
    key = json.loads(TRUST.read_text())["publicKey"]
    if args.product == "host":
        host_release(key)
    elif args.dest:
        firmware_release(args.product, args.dest, key)
    else:
        parser.error("provide an empty --dest directory")
