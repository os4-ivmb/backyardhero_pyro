#!/usr/bin/env python3
"""Build, flash or log the standalone Omni v12 BOARD_CT bench sketch."""
import argparse
from collections import defaultdict
import csv
import os
from pathlib import Path
import re
import subprocess
import sys
import time

import firmware

SKETCH = firmware.DEVICES / "omni_board_ct"
CUES = [f"cue_{i}" for i in range(1, 13)]
FIXTURES = CUES + ["promoter", "open", "end_cap", "cue_8_open"]
LABELS = [f"{i} cue module{'s' if i > 1 else ''} + end cap" for i in range(1, 13)] + [
    "Promoter alone", "Open (nothing attached)", "End cap directly on Omni",
    "8 cue modules, far end open (no cap)",
]
HELP = """Enter capture   b save startup   p preview   a repeat last   s skip
g N select step   l list   t full CSV   summary compare   q finish   ? help
Use b only if the displayed setup was connected at power-up."""


def build():
    # Same core and target as Omni, without any radio or LED libraries.
    selector = firmware.dependencies({"toolchain": {"libraries": {}}}, False)
    work = SKETCH / ".build"
    subprocess.run(["arduino-cli", "compile", "--fqbn", firmware.FQBN, "--build-path",
                    work, SKETCH], check=True)
    image = work / "omni_board_ct.ino.bin"
    print(f"Omni v12 bench app at {image}")
    return selector, image


def report(*paths):
    groups = defaultdict(list)
    for path in paths:
        with path.open(newline="") as f:
            for row in csv.DictReader(f):
                if row["fixture"] in FIXTURES:
                    groups[row["fixture"]].append(row)
    if not groups:
        return
    print("\nFixture          Runs    Mean     Raw range    Avg8 range   Zero / Full")
    spans = {}
    for name in FIXTURES:
        if name not in groups:
            continue
        rows = groups[name]
        mean = sum(float(r["raw_mean"]) * int(r["n"]) for r in rows) / sum(int(r["n"]) for r in rows)
        lo, hi, amin, amax = spans[name] = (
            min(int(r["raw_min"]) for r in rows), max(int(r["raw_max"]) for r in rows),
            min(int(r["avg8_min"]) for r in rows), max(int(r["avg8_max"]) for r in rows))
        zeros = sum(int(r["zeros"]) for r in rows)
        full = sum(int(r["full_scale"]) for r in rows)
        print(f"{name:16} {len(rows):4} {mean:7.1f}   {lo:4}..{hi:<4}   "
              f"{amin:4}..{amax:<4}   {zeros:5} / {full}")

    # The DMX band separates ground from cue 1. Do not propose a cut there.
    raw = [("cue_12", "promoter"), ("cue_12", "open"), ("cue_12", "cue_8_open"),
           ("promoter", "open"), ("promoter", "cue_8_open"), ("cue_8_open", "open")]
    avg8 = list(zip(CUES, CUES[1:]))
    for left, right in raw + avg8:
        if left not in spans or right not in spans:
            continue
        metric, idx = ("raw", 0) if (left, right) in raw else ("avg8", 2)
        a, b = spans[left][idx + 1], spans[right][idx]
        if a >= b:
            result = "OVERLAP or reversed order"
        elif a + 1 == b:
            result = "no spare count"
        else:
            result = f"{b - a - 1} unused counts, midpoint {(a + b) / 2:g}"
        print(f"{left} -> {right} ({metric})  {result}")


def exchange(usb, command):
    usb.write((command + "\n").encode("ascii"))
    lines = []
    until = time.monotonic() + 5
    while time.monotonic() < until:
        line = usb.readline().decode("ascii", "replace").strip()
        if line.startswith("CT_READY "):
            _, chip, rev, step = line.split()
            if rev != "12":
                raise SystemExit("Expected the v12 bench firmware.")
            return chip, int(step), lines
        if line:
            lines.append(line)
    raise TimeoutError("No BOARD_CT prompt. Check USB and the v12 bench firmware.")


def console(port, serial):
    # Use fixture names, not the original sketch's step numbers. This also
    # lets the guide run against a board still on the first build.
    def connect():
        return serial.Serial(port, 115200, timeout=0.5, write_timeout=1)

    with connect() as usb:
        chip, _, lines = exchange(usb, "?")
        _, _, listing = exchange(usb, "l")
    header = next((line[10:] for line in lines if line.startswith("CT_FIELDS ")), None)
    if not header:
        raise SystemExit("Missing BOARD_CT CSV header. Reconnect and try again.")
    indices = {}
    for line in listing:
        match = re.match(r"^\[(\d+)/\d+\] (\w+)", line)
        if match:
            indices[match[2]] = int(match[1])
    fixtures, labels = FIXTURES, LABELS
    if "cue_9" not in indices:
        print("Earlier bench sketch. Use --flash for 9-12 boards and the 470 ohm DMX band.")
        fixtures, labels = FIXTURES[:8] + FIXTURES[12:], LABELS[:8] + LABELS[12:]
    wire_names = [("unterminated" if name == "cue_8_open" and name not in indices else name)
                  for name in fixtures]
    if any(name not in indices for name in wire_names):
        raise SystemExit("Incomplete BOARD_CT guide. Check the bench firmware and reconnect.")
    fields = header.split(",")
    directory = SKETCH / "captures"
    directory.mkdir(exist_ok=True)
    path = directory / time.strftime(f"board_ct_{chip}_%Y%m%d_%H%M%S.csv")
    print(f"Saving each capture to {path}")
    print("Power off before changing modules. Leave all cue terminals empty.")
    print(HELP)
    step, last = 0, None
    with path.open("x", newline="", buffering=1) as log:
        writer = csv.DictWriter(log, [f for f in fields if f != "ohms"], lineterminator="\n")
        writer.writeheader()
        while True:
            if step < len(labels):
                print(f"[{step+1}/{len(labels)}] {labels[step]}")
            else:
                print("Sweep complete. Use t for CSV, g N to revisit, or q to finish.")
            cmd = input("> ").strip().lower()
            if cmd == "q":
                break
            if cmd == "t":
                # The board only retains measurements since its last reset.
                # The line-buffered log covers every power cycle in this session.
                print(path.read_text(), end="")
                continue
            if cmd == "summary":
                report(path)
                continue
            if cmd == "l":
                for i, label in enumerate(labels, 1):
                    print(f"{i:2}  {label}")
                continue
            if cmd == "s" and step < len(labels):
                step += 1
                continue
            if re.fullmatch(r"g [1-9][0-9]?", cmd) and int(cmd[2:]) <= len(labels):
                step = int(cmd[2:]) - 1
                continue
            target = last if cmd == "a" else step
            if cmd not in ("", "b", "p", "a") or target is None or target >= len(fixtures):
                print(HELP)
                continue
            # Close between commands so the board can power down. Never mix
            # captures from different chips or silently advance after a reset.
            name = wire_names[target]
            try:
                with connect() as usb:
                    current, index, _ = exchange(usb, "?")
                    if chip != current:
                        raise SystemExit("Different Omni connected. Start a new log for this board.")
                    if index != indices[name]:
                        _, index, _ = exchange(usb, f"g {indices[name]}")
                        if index != indices[name]:
                            raise SystemExit("Could not resume the selected step.")
                    _, _, lines = exchange(usb, "" if cmd == "a" else cmd)
            except OSError as e:
                print(f"{e}\nNo row saved. Reconnect the same Omni on {port} and retry.")
                continue
            for line in lines:
                if line.startswith("CT_ROW "):
                    row = dict(zip(fields, line[7:].split(","), strict=True))
                    if (row["chip"], row["pcb"], row["gpio"], row["fixture"]) != (chip, "12", "4", name):
                        raise SystemExit("Unexpected BOARD_CT capture. Check the connected board.")
                    row.pop("ohms", None)
                    row["fixture"] = fixtures[target]
                    writer.writerow(row)
                    print("Saved", row["fixture"], row["source"])
                    last = target
                    if cmd == "":
                        step += 1
                elif not line.startswith(("[", "Sweep complete")):
                    print(line)
    report(path)
    print(f"Saved {path}")


def choose_port(flasher):
    # Do not offer unrelated USB serial adapters as a default flash target.
    ports = [p.device for p in flasher.list_ports.comports()
             if p.vid == flasher.ESPRESSIF_VID
             and p.pid in (flasher.LOLIN_S2_MINI_PID, flasher.ESP32_S2_ROM_PID)]
    if not ports:
        raise SystemExit("No Omni USB port detected. Connect the v12 or use --port PATH.")
    for i, port in enumerate(ports, 1):
        print(f"  [{i}] {port}")
    choice = input("Select the v12 USB port [1] > ").strip() or "1"
    if not choice.isdigit() or not 1 <= int(choice) <= len(ports):
        raise SystemExit("Invalid port number.")
    return ports[int(choice) - 1]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--build", action="store_true", help="compile only")
    mode.add_argument("--flash", action="store_true", help="build, flash an existing v12 and start logging")
    mode.add_argument("--report", nargs="+", type=Path, help="summarize saved CSV files offline")
    parser.add_argument("--port", help="USB serial port (prompt by default)")
    args = parser.parse_args()
    if args.report:
        return report(*args.report)
    if args.build:
        build()
        return
    try:
        import serial
    except ImportError:
        python = Path(__file__).parent / ".venv" / ("Scripts/python.exe" if os.name == "nt" else "bin/python3")
        if python.exists() and os.path.abspath(sys.executable) != str(python.absolute()):
            os.execv(python, [str(python), *sys.argv])
        raise SystemExit("Install devices/utils/requirements.txt first.")

    import flash_omni
    print("Omni v12 only. Disconnect all loads and remove the expansion before flashing.")
    port = args.port or choose_port(flash_omni)
    if args.flash:
        selector, image = build()
        port = flash_omni.run_esptool_flash(port, [
            (flash_omni.OFFSET_BOOT_APP0, selector), (flash_omni.OFFSET_APP, image)])
    console(port, serial)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, subprocess.CalledProcessError) as exc:
        sys.exit(str(exc))
    except (KeyboardInterrupt, EOFError):
        sys.exit("\nStopped.")
