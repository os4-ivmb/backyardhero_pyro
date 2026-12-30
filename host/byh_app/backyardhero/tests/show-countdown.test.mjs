import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { DEFAULT_SHOW_COUNTDOWN, MIN_SHOW_COUNTDOWN, validShowCountdown } from "../src/util/showCountdown.js";

test("the show countdown defaults to 25 seconds in the UI and base config", () => {
  const config = JSON.parse(readFileSync(new URL("../../../config/systemcfg.json", import.meta.url)));
  assert.equal(DEFAULT_SHOW_COUNTDOWN, 25);
  assert.equal(config.protocols.BKYD_TS_HYBRID.config.show_start_countdown_seconds, DEFAULT_SHOW_COUNTDOWN);
});

test("show countdown accepts whole seconds starting at five", () => {
  assert.equal(MIN_SHOW_COUNTDOWN, 5);
  for (const seconds of [5, 6, 10, 25, 120]) assert.equal(validShowCountdown(seconds), true);
  for (const value of [null, "", "5", true, -1, 0, 4, 4.9, 5.5, NaN, Infinity, 2 ** 53]) {
    assert.equal(validShowCountdown(value), false);
  }
});
