import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "pc_daemon"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import dmx_compile as dmx  # noqa: E402
from dmx_fixtures import Player, color, fogger, head, look, position  # noqa: E402


def play(looks, fixtures=None, extra=()):
    events, warnings = dmx.compile_show(fixtures or [head()], looks, extra)
    return Player(dmx.encode_events(events)), warnings


def rgbw(levels, base=0):
    return levels[base + 7:base + 11]


def test_a_show_starts_at_the_resting_values():
    player, warnings = play([], extra=[head("spare", 200)])
    levels = player.levels(0)
    assert levels[1:5] == [127, 255, 127, 255]
    assert levels[200:204] == [127, 255, 127, 255]
    assert sum(levels[1:]) == 2 * (127 + 255) * 2
    assert not warnings


def test_a_saved_fixture_never_overrides_the_shows_own_addresses():
    player, _ = play([], extra=[head("spare", 2)])
    assert player.levels(0)[1:6] == [127, 255, 127, 255, 0]


def test_the_example_look():
    player, warnings = play([(12500, look(
        color(100, 5000, r=255), position(375, 130, 2000, 2000, "home")))])
    assert not warnings
    before, mid, held = player.levels(12499), player.levels(12550), player.levels(14600)
    assert rgbw(before) == [0, 0, 0, 0] and before[6] == 0
    assert mid[7] == 127 and mid[6] == 255          # color fades, the shutter jumps
    assert rgbw(held) == [255, 0, 0, 0]
    assert held[1] * 256 + held[2] == round(375 / 540 * 65535)
    after = player.levels(17600)
    assert rgbw(after) == [0, 0, 0, 0] and after[6] == 0
    assert player.levels(18500)[1:5] == [127, 255, 127, 255]
    # Five events for the look, after the resting ones.
    assert dmx.end_ms(dmx.compile_show([head()], [(12500, look(
        color(100, 5000, r=255), position(375, 130, 2000, 2000, "home")))])[0]) == 18500


def test_pan_and_tilt_move_as_one_sixteen_bit_number():
    player, _ = play([(0, look(position(540, 180, 10000)))])
    pans = [(lambda s: s[1] * 256 + s[2])(player.levels(t)) for t in range(0, 10001, 50)]
    assert pans == sorted(pans) and pans[-1] == 65535
    assert len(set(pans)) > 190


def test_the_later_look_takes_over_and_the_earlier_off_is_left_out():
    player, _ = play([(0, look(color(0, 10000, r=255))), (5000, look(color(0, 8000, b=255)))])
    assert rgbw(player.levels(4999)) == [255, 0, 0, 0]
    assert rgbw(player.levels(10001)) == [0, 0, 255, 0]
    assert player.levels(10001)[6] == 255
    assert rgbw(player.levels(13000)) == [0, 0, 0, 0] and player.levels(13000)[6] == 0


def test_a_look_right_after_another_blends_from_it():
    player, _ = play([(0, look(color(0, 1000, r=200))), (1000, look(color(1000, 1000, r=0, b=200)))])
    mid = player.levels(1500)
    assert (mid[7], mid[9], mid[6]) == (100, 100, 255)


def test_a_shorter_look_ends_the_group_even_if_the_first_was_longer():
    player, _ = play([(0, look(color(0, 10000, r=255))), (3000, look(color(0, 1000, b=255)))])
    after = player.levels(4000)
    assert rgbw(after) == [0, 0, 0, 0] and after[6] == 0


def test_stay_holds_until_the_next_look():
    player, _ = play([(0, look(color(0, 1000, "stay", r=255))), (60000, look(color(0, 1000, g=255)))])
    assert rgbw(player.levels(59999)) == [255, 0, 0, 0]
    assert rgbw(player.levels(61000)) == [0, 0, 0, 0]


def test_a_dimmer_picked_with_the_color_is_not_forced_open():
    player, _ = play([(0, look(color(0, 5000, r=255), {
        "group": "output", "value": {"level": 0}, "fadeMs": 0, "holdMs": 5000, "then": "off"}))])
    assert player.levels(100)[6] == 8


def test_a_running_dimmer_look_is_not_overridden_by_a_color():
    level = {"group": "output", "value": {"level": 50}, "fadeMs": 0, "holdMs": 4000, "then": "off"}
    player, _ = play([(0, look(level)), (2000, look(color(0, 5000, r=255)))])
    assert player.levels(3000)[6] == 71
    assert player.levels(4500)[6] == 255            # the color still needs it open
    assert player.levels(7000)[6] == 0


def test_two_colors_sharing_a_dimmer_keep_it_open():
    entry = head()
    mode = entry["type"]["mode"]
    mode["groups"].append({"id": "second", "type": "color", "channels": {"r": 12},
                           "opens": [{"channel": 6, "value": 255}]})
    second = {"group": "second", "value": {"r": 9}, "fadeMs": 0, "holdMs": 1000, "then": "off"}
    player, _ = play([(0, look(color(0, 5000, r=255))), (1000, look(second))], [entry])
    assert player.levels(2500)[6] == 255 and player.levels(2500)[12] == 0
    assert player.levels(5000)[6] == 0


def test_a_fade_never_runs_through_another_range():
    strobe = {"group": "strobe", "value": {"level": 100}, "fadeMs": 1000, "holdMs": 1000, "then": "off"}
    slower = {"group": "strobe", "value": {"level": 0}, "fadeMs": 1000, "holdMs": 1000, "then": "off"}
    player, _ = play([(0, look(strobe)), (2000, look(slower))])
    assert player.levels(1)[6] == 239               # closed to strobe jumps
    assert player.levels(2500)[6] == 187            # inside the strobe range it fades


def test_a_choice_jumps():
    choice = {"group": "macro", "value": {"value": 20}, "fadeMs": 1000, "holdMs": 0, "then": "off"}
    player, _ = play([(0, look(choice))])
    assert player.levels(0)[11] == 20


def test_bad_looks_are_left_out_with_a_warning():
    player, warnings = play([(0, look(color(r=255), fixture="gone")),
                             (0, look({"group": "nope"})), (0, {"fixture": "f1"}), (0, look(color(r=255)))])
    assert len(warnings) == 3
    assert rgbw(player.levels(0)) == [255, 0, 0, 0]
    _, warnings = dmx.compile_show([{"id": "f9", "name": "Old", "address": 1}, head("f2", 505)], [])
    assert len(warnings) == 2


def test_fog_has_to_end():
    entry = {"group": "fog", "value": {"level": 100}, "fadeMs": 0}
    for bad in ({"holdMs": None}, {"holdMs": 0}):
        with pytest.raises(dmx.DmxError):
            dmx.compile_manual(dmx.Fixture(fogger()), look({**entry, **bad}, fixture="fog"))
    player, _ = play([(0, look({**entry, "holdMs": 500, "then": "stay"}, fixture="fog"))], [fogger()])
    assert player.levels(499)[100] == 255 and player.levels(500)[100] == 0


def test_the_encoding_matches_the_spec():
    events = [dmx.Event(1000, dmx.Run(1, bytes([0xBF, 0x40]), dmx.KIND_PAIRS, 2000, 0)),
              dmx.Event(1000, dmx.Run(512, b"\xff", dmx.KIND_SEPARATE, 0, 0))]
    data = dmx.encode_events(events)
    assert data.hex() == "e8030000" "c800" "0004" "01" "bf40" + "e8030000" "0000" "ff01" "00" "ff"
    assert dmx.show_crc(b"123456789") == 0xCBF43926


def test_a_show_that_is_too_big_is_refused():
    with pytest.raises(dmx.DmxError, match="131072"):
        dmx.encode_events([dmx.Event(0, dmx.Run(1, bytes(256), dmx.KIND_SEPARATE, 0, 0))] * 500)


# --- Manual looks

def lines(look_, limit=23, **kwargs):
    runs, returns, _opened = dmx.compile_manual(dmx.Fixture(head()), look_, **kwargs)
    return dmx.set_lines("RX12", runs, limit), returns


def test_the_manual_example_needs_three_messages():
    sent, returns = lines(look(position(375, 130, 2000, 2000, "home"), color(100, 5000, r=255)))
    assert sent == ["dmxset RX12 1 2000 0 w:b1c6b8e3",
                    "dmxset RX12 7 100 5000 ff000000",
                    "dmxset RX12 6 0 5100 ff"]
    [back] = returns
    assert (back.delay_ms, back.fade_ms) == (4000, 2000)
    assert back.levels == {1: 127, 2: 255, 3: 127, 4: 255} and back.pairs == {1, 3}


def test_until_changed_leaves_no_hold_or_return():
    sent, returns = lines(look(color(0, None, r=1, g=1, b=1, w=1)))
    assert sent == ["dmxset RX12 7 0 0 01*4", "dmxset RX12 6 0 0 ff"] and not returns


def test_off_with_no_hold_still_ends():
    sent, _ = lines(look(color(0, 0, r=255)))
    assert sent[0].split()[4] == "10"               # 0 would mean stay


def test_an_opened_channel_outlasts_a_shorter_look():
    sent, _ = lines(look(color(0, 1000, r=255)), opened_until=lambda ch, value: 9000)
    assert sent[-1] == "dmxset RX12 6 0 9000 ff"
    sent, _ = lines(look(color(0, 1000, r=255)), opened_until=lambda ch, value: None)
    assert sent[-1] == "dmxset RX12 6 0 0 ff"


def test_a_manual_fade_needs_a_known_level_on_a_channel_with_ranges():
    dim = {"group": "output", "value": {"level": 100}, "fadeMs": 500, "holdMs": 1000, "then": "off"}
    assert lines(look(dim))[0] == ["dmxset RX12 6 0 1500 86"]
    assert lines(look(dim), level_of=lambda ch: 20)[0] == ["dmxset RX12 6 500 1000 86"]


def test_long_runs_are_split_to_fit_a_message():
    run = dmx.Run(1, bytes(range(50)), dmx.KIND_SEPARATE, 0, 0)
    assert [len(line.split()[-1]) // 2 for line in dmx.set_lines("A", [run], 23)] == [23, 23, 4]
    pairs = dmx.Run(1, bytes(range(24)), dmx.KIND_PAIRS, 100, 0)
    split = dmx.set_lines("A", [pairs], 23)
    assert [line.split()[2] for line in split] == ["1", "23"]
    assert len(split[0].split()[-1]) == 2 + 44
    assert len(dmx.set_lines("A", [dmx.Run(1, bytes(256), dmx.KIND_SAME, 0, 0)], 23)) == 1


def test_random_shows_match_a_simple_model():
    """Levels between looks are right for any mix of looks on two groups."""
    import random
    rng = random.Random(7)
    for _ in range(300):
        looks = [(rng.randrange(0, 200) * 100, look(color(0, rng.randrange(1, 60) * 100,
                  rng.choice(["off", "stay"]), r=rng.randrange(1, 256)))) for _ in range(8)]
        player, _ = play(looks)
        for t in range(50, 26000, 700):
            begun = [(s, i, l["groups"][0]) for i, (s, l) in enumerate(looks) if s <= t]
            want = 0
            if begun:
                s, _, g = max(begun, key=lambda b: b[:2])
                if g["then"] == "stay" or t < s + g["holdMs"]:
                    want = g["value"]["r"]
            got = player.levels(t)
            assert (got[7], got[6]) == (want, 255 if want else 0), (t, looks)
