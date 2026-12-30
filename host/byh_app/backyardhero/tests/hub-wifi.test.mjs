import assert from "node:assert/strict";
import test from "node:test";
import { validHubPassword, validNetworkName, wifiChanges } from "../src/util/hubWifi.js";

test("hub names count UTF-8 bytes and reject blank names and control characters", () => {
  for (const name of ["A", " Café ", "x".repeat(32), "é".repeat(16), "🎆".repeat(8)]) {
    assert.equal(validNetworkName(name), true);
  }
  for (const name of [null, "", "   ", "line\nbreak", "a\x7f", "\ud800", "é".repeat(16) + "x"]) {
    assert.equal(validNetworkName(name), false);
  }
});

test("new hub passwords are 8–63 printable ASCII characters", () => {
  for (const value of ["  test  ", "a".repeat(63), 'quotes"\\']) {
    assert.equal(validHubPassword(value), true);
  }
  for (const value of [null, "", "1234567", "a".repeat(64), "1234567é", "12345678\n", "1234567\x7f"]) {
    assert.equal(validHubPassword(value), false);
  }
});

test("blank passwords and unchanged names are omitted, with spaces preserved", () => {
  assert.deepEqual(wifiChanges("Hub", "Hub", ""), {});
  assert.deepEqual(wifiChanges("Hub", "Hub ", ""), { ssid: "Hub " });
  assert.deepEqual(wifiChanges("Hub", "Hub", "  test  "), { pass: "  test  " });
  assert.deepEqual(wifiChanges("Hub", "Next", "12345678"), { ssid: "Next", pass: "12345678" });
});
