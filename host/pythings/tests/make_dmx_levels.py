"""Write the daemon's DMX levels for the host app's preview tests.

The 3D preview has its own copy of compile_show (src/util/dmxLevels.js in the
host app). This plays random shows through the real compiler and a model of
the receiver, and saves the answers the copy has to match:

    python3 host/pythings/tests/make_dmx_levels.py
"""

import json
import random
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE.parent / "pc_daemon"), str(HERE)]

import dmx_compile as dmx  # noqa: E402
from dmx_fixtures import Player, color, fogger, head, look, position  # noqa: E402

OUT = HERE.parents[1] / "byh_app/backyardhero/tests/fixtures/dmx-levels.json"


def apart(fixture_id, address):
    """A head whose fine channels are not next to the coarse ones."""
    entry = head(fixture_id, address)
    group = next(g for g in entry["type"]["mode"]["groups"] if g["id"] == "position")
    group["pan"]["fine"], group["tilt"]["fine"] = 5, 12
    return entry


def random_look(rng, fixture):
    fade = rng.choice([0, 0, 100, 1000, 2500, 333])
    hold = rng.choice([0, 500, 1000, 4000, 1234])
    if fixture == "fog":
        return look({"group": "fog", "value": {"level": rng.randrange(101)}, "fadeMs": fade,
                     "holdMs": hold, "then": "off"}, fixture=fixture)
    groups = []
    if rng.random() < 0.6:
        groups.append(color(fade, hold, rng.choice(["off", "stay"]), **{
            k: rng.randrange(256) for k in rng.sample("rgbw", rng.randrange(1, 5))}))
    if rng.random() < 0.6:
        groups.append(position(rng.uniform(0, 540), rng.uniform(-10, 190), rng.choice([0, 700, 2000]),
                               hold, rng.choice(["stay", "home"])))
    if rng.random() < 0.3:
        groups.append({"group": rng.choice(["output", "strobe"]), "value": {"level": rng.randrange(101)},
                       "fadeMs": fade, "holdMs": hold, "then": "off"})
    if rng.random() < 0.2:
        groups.append({"group": "macro", "value": {"value": 20}, "fadeMs": fade, "holdMs": hold,
                       "then": rng.choice(["off", "stay"])})
    if rng.random() < 0.2:
        groups.append({"group": "raw", "value": {"5": rng.randrange(256), "12": rng.randrange(256)},
                       "fadeMs": fade, "holdMs": hold, "then": "stay"})
    return look(*groups, fixture=fixture)       # sometimes empty, so left out


def main():
    rng = random.Random(174)
    cases = []
    for _ in range(60):
        fixtures = [head("f1", 1), apart("f2", 20), fogger("fog", 100)]
        looks = [(rng.randrange(0, 150) * 100, random_look(rng, rng.choice(["f1", "f1", "f2", "fog", "gone"])))
                 for _ in range(rng.randrange(1, 12))]
        events, _warnings = dmx.compile_show(fixtures, looks)
        player = Player(dmx.encode_events(events))
        used = [ch for f in fixtures for ch in dmx.Fixture(f).span]
        times = sorted({t for start, _ in looks for t in (start, start + 1)}
                       | {rng.randrange(0, 25000) for _ in range(20)})
        cases.append({"looks": looks, "times": times,
                      "levels": [bytes(player.levels(t)[ch] for ch in used).hex() for t in times]})
    fixtures = [head("f1", 1), apart("f2", 20), fogger("fog", 100)]
    OUT.parent.mkdir(exist_ok=True)
    OUT.write_text(json.dumps({"fixtures": fixtures, "cases": cases}, separators=(",", ":")) + "\n")
    print(f"{len(cases)} shows in {OUT}")


if __name__ == "__main__":
    main()
