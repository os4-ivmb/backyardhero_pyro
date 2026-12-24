// Sync test: a click track in the console and matching beat flashes on the
// receivers, to set a show's audio offset before it is loaded. To the daemon
// it is a blank show, loaded and started like any other
// (pc_daemon/protocol_handler/sync_test.py, which has to match the numbers
// here), and published as `fw_state.sync_test`.

export const SYNC_TEST = {
  bpm: 80,
  firstBeatMs: 750,
  minSec: 10,
  maxSec: 60,
};

// Played like a show's own soundtrack. scripts/make-sync-click.py makes it.
export const CLICK_TRACKS = [{
  url: '/sync-test/click-80bpm.mp3',
  durationSec: 61.5,
  bpm: SYNC_TEST.bpm,
  firstBeatOffsetSec: SYNC_TEST.firstBeatMs / 1000,
}];

export function formatOffset(ms) {
  const v = Math.round(ms);
  if (v === 0) return '0 ms';
  return `${v > 0 ? '+' : '−'}${Math.abs(v)} ms`;
}

// Where a running test is: { startsIn, left } in whole seconds. `startsIn` is
// 0 once the first beat is due.
export function syncTestClock(test, nowMs) {
  const first = test.sst + test.first_ms;
  const end = first + test.count * test.interval_ms;
  return {
    startsIn: Math.max(0, Math.ceil((first - nowMs) / 1000)),
    left: Math.max(0, Math.ceil((end - Math.max(nowMs, first)) / 1000)),
  };
}
