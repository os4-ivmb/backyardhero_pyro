#!/usr/bin/env python3
"""Single build profile for local development, offline builds and release CI."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys

DEVICES = Path(__file__).resolve().parents[1]
CLI = "1.4.1"
CORE = "3.1.1"
INDEX = "https://espressif.github.io/arduino-esp32/package_esp32_index.json"
FQBN = ("esp32:esp32:lolin_s2_mini:CDCOnBoot=default,MSCOnBoot=default,"
        "DFUOnBoot=default,PartitionScheme=default,DebugLevel=none,EraseFlash=none")
LIBRARIES = {"RF24": "1.4.11", "Adafruit NeoPixel": "1.15.6",
             "ArduinoJson": "7.3.1", "RadioLib": "7.8.1"}
PRODUCTS = {"receiver": ("os4_receiver", "h-rcv"), "dongle": ("os4_dongle", "h-dng"),
            "omni": ("byh_omni", "h-omni")}
SUFFIXES = (".bootloader.bin", ".partitions.bin", ".boot_app0.bin", ".bin")


def profile(product):
    project, prefix = PRODUCTS[product]
    header = DEVICES / project / ("omni_version.h" if product == "omni" else "firmware_version.h")
    versions = re.findall(r"^#define\s+FW_VERSION\s+([1-9]\d*)\s*$", header.read_text(), re.M)
    if len(versions) != 1 or int(versions[0]) > 255:
        raise ValueError(f"expected one FW_VERSION in 1..255 in {header}")
    version = versions[0]
    libs = dict(LIBRARIES)
    if product != "omni":
        del libs["RadioLib"]
    if product == "receiver":
        del libs["ArduinoJson"]
    return dict(product=product, project=project, version=version, tag=f"{prefix}-{version}",
                radios=["nrf24", "sx1280"] if product == "omni" else ["nrf24"],
                toolchain=dict(cli=CLI, core=CORE, libraries=libs, fqbn=FQBN))


def cli_json(*args):
    return json.loads(subprocess.check_output(["arduino-cli", *args, "--format", "json"]))


def dependencies(meta, install):
    if cli_json("version")["VersionString"] != CLI:
        raise ValueError(f"install arduino-cli {CLI}")
    if install:
        subprocess.run(["arduino-cli", "core", "update-index", "--additional-urls", INDEX], check=True)
        subprocess.run(["arduino-cli", "core", "install", f"esp32:esp32@{CORE}",
                        "--additional-urls", INDEX], check=True)
        subprocess.run(["arduino-cli", "lib", "install",
                        *(f"{k}@{v}" for k, v in meta["toolchain"]["libraries"].items())], check=True)
    cores = {p["id"]: p["installed_version"] for p in cli_json("core", "list")["platforms"]}
    libs = {item["library"]["name"]: item["library"]["version"]
            for item in cli_json("lib", "list").get("installed_libraries", [])}
    missing = [f"{k}@{v}" for k, v in meta["toolchain"]["libraries"].items() if libs.get(k) != v]
    if cores.get("esp32:esp32") != CORE:
        missing.append(f"esp32:esp32@{CORE}")
    if missing:
        raise ValueError(f"expected {', '.join(missing)}. Use --install in an isolated Arduino profile.")
    base = cli_json("config", "dump").get("directories", {}).get("data")
    data = Path(base) if base else Path.home() / ("Library/Arduino15" if sys.platform == "darwin" else ".arduino15")
    helper = data / "packages/esp32/hardware/esp32" / CORE / "tools/partitions/boot_app0.bin"
    if not helper.is_file():
        raise ValueError(f"missing core file {helper}")
    return helper


def validate_app(app, meta):
    name = meta["product"]
    version = "byh-" + name + " " + meta["version"]
    if name == "omni":
        version += " nrf24,sx1280"
    if (app[:1] != b"\xe9" or app[32:36] != b"\x32\x54\xcd\xab"
            or app[48:80].split(b"\0")[0] != version.encode()
            or app[80:112].split(b"\0")[0] != meta["project"].encode()):
        raise ValueError(f"unexpected app descriptor for {version}")
    if len(app) > 1310720 * 90 // 100:
        raise ValueError("app exceeds 90% of the OTA partition")
    if app[23] != 1 or hashlib.sha256(app[:-32]).digest() != app[-32:]:
        raise ValueError("ESP app image checksum failed")


def build(meta, install):
    helper = dependencies(meta, install)
    project = meta["project"]
    sketch = DEVICES / project
    work = sketch / ".build"
    dest = sketch / "bin"
    subprocess.run(["arduino-cli", "compile", "--fqbn", FQBN, "--build-path", work,
                    "--warnings", "none", sketch], check=True)
    files = {s: (helper if s == ".boot_app0.bin" else work / (project + ".ino" + s)).read_bytes()
             for s in SUFFIXES}
    if not all(files.values()):
        raise ValueError("empty build artifact")
    validate_app(files[".bin"], meta)
    dest.mkdir(exist_ok=True)
    for suffix, data in files.items():
        path = dest / f"{project}_v{meta['version']}{suffix}"
        tmp = dest / (".building" + suffix)
        tmp.write_bytes(data)
        tmp.replace(path)
        latest = dest / ("latest" + suffix)
        tmp.symlink_to(path.name)
        tmp.replace(latest)
        print(path.name, len(data), hashlib.sha256(data).hexdigest())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("product", choices=PRODUCTS)
    parser.add_argument("--validate-dir", type=Path)
    parser.add_argument("--metadata", action="store_true")
    parser.add_argument("--tag", help="check a release tag against the source")
    options = parser.add_mutually_exclusive_group()
    options.add_argument("--install", action="store_true", help="install pinned core and libraries")
    options.add_argument("--no-auto-install", action="store_true", help="offline build (default)")
    parser.add_argument("--dual", action="store_true", help="legacy Omni alias, always dual")
    args = parser.parse_args()
    meta = profile(args.product)
    if args.tag is not None and args.tag != meta["tag"]:
        parser.error(f"expected {meta['tag']}")
    if args.dual and args.product != "omni":
        parser.error("--dual only applies to Omni")
    if args.validate_dir:
        app = args.validate_dir / f"{meta['project']}_v{meta['version']}.bin"
        validate_app(app.read_bytes(), meta)
    if args.metadata:
        print(json.dumps(meta))
    else:
        build(meta, args.install)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, subprocess.CalledProcessError) as e:
        sys.exit(str(e))
