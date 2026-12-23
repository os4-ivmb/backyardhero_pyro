# Omni v12 BOARD_CT bench test

Use an **existing Omni PCB v12** with the standard flash layout. Leave every cue
terminal empty and disconnect all loads. Remove the expansion before flashing.
The sketch reads GPIO4, holds the v12 output-enable driver on GPIO14 low, and
doesn't start the radio, DMX or cue logic. It makes no provisioning changes.

For the updated 12-module classifier, quit the previous logger with `q`,
close other serial monitors and run from the `backyardhero` repository root.

```sh
python3 devices/utils/board_ct.py --flash
```

Select the v12 USB port. This builds the sketch separately and writes only
the boot selector and app at the normal Omni offsets. Use `--build` to
compile only. Omit both flags to reconnect. Earlier bench sketches still
work with their original eight-module limit and older ADC thresholds.
It uses the [Omni toolchain](../utils/README.md) and the existing Python
environment in `devices/utils/.venv` if needed.

## Run a sweep

Power down before changing connections. Leave the logger running, reconnect
the same board on the same port and wait for USB before pressing Enter.

| Step | Setup |
| --- | --- |
| 1–12 | That many cue modules, with the end cap on the last module |
| 13 | Promoter alone |
| 14 | Open, nothing attached |
| 15 | End cap directly on the Omni |
| 16 | Eight cue modules with the far end open, no end cap |

Use `g 9` to begin verification of the [estimated longer chains](../byh_omni/BOARD_CT.md).
Use `p` with a 470 Ω DMX identifier to check for `dmx=32` without saving a cue row.

| Input | Action |
| --- | --- |
| Enter | Save a settled capture and advance |
| `b` | Save the first eight samples since reset under the current step, once per boot. Only use if that setup was attached at boot. Follow with Enter for the settled capture |
| `p` | Preview without saving |
| `a` | Measure the last saved setup again without advancing |
| `s`, `l`, `g 8` | Skip, list steps, or jump to a step (8 is eight capped modules) |
| `t` | Print the full CSV from this logger session, including earlier power cycles |
| `summary`, `q` | Compare the logged rows, or finish and print the report |

The logger starts a new CSV in `captures/` each time it runs. To combine
sessions, pass their paths to `python3 devices/utils/board_ct.py --report`.
The report includes only the named setups in this guide. An old `unterminated`
capture has no recorded chain length and stays in the original CSV.
For a serial monitor alone, use 115200 baud with newline and send `?` for the
guide. Without the Python logger, `t` can only print the RAM table since
the last reset (up to 128 rows).
`summary` and `q` are logger commands.

## Read the table

Each settled capture waits 250 ms, then records 32 groups of eight 13-bit
readings with the same 2 ms delays and integer averaging as Omni. The startup
capture takes one group after the sketch's 100 ms startup delay. The diagnostic
has less initialization work than a full production boot.

- `raw_min` and `raw_max` matter for ground, which must pass on all eight
  readings. `avg8_min` and `avg8_max` show the range of boot-style averages.
- `boot_votes` counts what the v57 development thresholds would select for
  those groups. `high` includes open and promoter. `unclassified` includes
  mixed ground readings and receiver fallback with no usable board count.
- The report pools repeats and shows gaps between measured neighbors.
  Midpoints are for review only. Check repeats across power cycles and boards.
  If open and promoter overlap or both clip at 8191, the ADC alone cannot
  reliably distinguish them.

## Return to normal firmware

Quit the logger, power down and remove the test setup. Reconnect the bare
v12 and use the normal flasher with your intended v12-compatible release.
For example, to restore the local v56 image, run

```sh
python3 devices/utils/flash_omni.py --bin devices/byh_omni/bin/byh_omni_v56.bin
```

The bench image stays installed until reflashed. It never updates the Omni
release binaries or changes production thresholds.
