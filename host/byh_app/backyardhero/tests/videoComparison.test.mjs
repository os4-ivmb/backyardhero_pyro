import test from "node:test";
import assert from "node:assert/strict";
import { createVideoSync, videoInRange, videoReference, withVideoOffset } from "../src/util/simulation/video.js";
import { hasSavedRender } from "../src/util/simulation/effects.js";
import { audioPeaks, waveformColumns } from "../src/util/simulation/waveform.js";

test("the file waveform captures both channels, short sounds and the final partial window", () => {
  const channels = [new Float32Array(321), new Float32Array(321)];
  channels[0][159] = -0.5;
  channels[1][160] = 1;
  channels[0][320] = 0.25;
  const data = audioPeaks({
    sampleRate: 16000, length: 321, duration: 321 / 16000,
    numberOfChannels: 2, getChannelData: c => channels[c],
  });
  assert.equal(data.rate, 100);
  assert.deepEqual([...data.peaks], [128, 255, 64]);
  assert.deepEqual(waveformColumns(data, 0, 0.04, 4), [128, 255, 64, null]);
});

test("waveforms retain peaks on a compressed ruler and leave empty time outside the video", () => {
  const data = { rate: 100, duration: 0.08, peaks: [0, 30, 75, 155, 45, 0, 85, 0] };
  assert.deepEqual(waveformColumns(data, 0, 0.08, 2), [155, 85]);
  assert.deepEqual(waveformColumns(data, -0.02, 0.06, 6), [null, null, 0, 30, 75, 155]);
  assert.deepEqual(waveformColumns(data, 0.05, 0.04, 4), [0, 85, 0, null]);
  assert.deepEqual(waveformColumns(data, 0.02, 0.02, 4), [75, 75, 155, 155]);
  assert.deepEqual(waveformColumns(data, 5, 10, 2), [null, null]);
});

test("the whole-item waveform follows video nudges and re-zeroing without a second section offset", () => {
  const item = { youtube_link: "https://youtu.be/M7lc1UVf-VE", youtube_link_start_sec: 4 };
  const peaks = new Uint8Array(2000);
  peaks[1360] = 255;
  const data = { rate: 100, duration: 20, peaks };
  const peakAt = (offset) => {
    const ref = videoReference({ ...item, metadata: withVideoOffset(item, offset) });
    return waveformColumns(data, ref.start + ref.offset, 10, 1000).indexOf(255);
  };
  assert.equal(peakAt(4.95), 465);
  assert.equal(peakAt(5), 460);
  assert.equal(peakAt(9.6), 0);
  assert.equal(peakAt(0), 960);
});

test("video offsets follow the linked video and leave timing and section metadata alone", () => {
  const item = {
    youtube_link: "https://youtu.be/M7lc1UVf-VE?t=4", youtube_link_start_sec: "4",
    metadata: JSON.stringify({ segments: [{ id: "a" }], unrelated: 1 }),
  };
  const saved = { ...item, metadata: withVideoOffset(item, -0.145) };
  assert.deepEqual(videoReference(saved), { videoId: "M7lc1UVf-VE", start: 4, offset: -0.145 });
  assert.equal(saved.youtube_link_start_sec, "4");
  assert.equal(hasSavedRender(saved), false);
  assert.deepEqual(withVideoOffset(saved, 0), JSON.parse(item.metadata));
  assert.equal(videoReference({ ...saved, youtube_link: "https://youtube.com/watch?v=abcdefghijk" }).offset, 0);
  assert.equal(videoReference({ youtube_link: "https://youtu.be/invalid" }), null);
  assert.equal(videoReference({}), null);
});

// Deliberately separate commands from player responses. YouTube can report
// the previous frame while the iframe processes a seek or a pause.
function setup() {
  const calls = [];
  const player = {
    state: 2, position: 0, length: 60,
    getCurrentTime() { return this.position; },
    getPlayerState() { return this.state; },
    getDuration() { return this.length; },
    seekTo(time, allowSeekAhead) { calls.push(["seek", time, allowSeekAhead]); },
    playVideo() { calls.push("play"); },
    pauseVideo() { calls.push("pause"); },
  };
  const clock = createVideoSync(player);
  const sync = (frame, now = 0) => clock.sync({
    time: 0, playing: false, duration: 10, origin: 4, length: player.length, ...frame,
  }, now);
  const read = (state, position, now) => {
    Object.assign(player, { state, position });
    return clock.read(now);
  };
  return { calls, player, sync, read, zeroAtCursor: clock.zeroAtCursor };
}

test("setting 3D zero during a section pauses on the current video frame and resets the whole item", () => {
  const { calls, player, sync, read, zeroAtCursor } = setup();
  // Saved start 4, previous offset 2 and section start 3.
  sync({ time: 1, origin: 9, playing: true });
  read(1, 10.125, 100);
  calls.length = 0;
  player.position = 10.375;
  const offset = zeroAtCursor(4, 350);
  assert.equal(offset, 6.375);
  sync({ time: 0, playing: false, origin: 4 + offset }, 350);
  assert.deepEqual(calls.splice(0), ["pause"]);
  assert.equal(read(1, 10.38, 400), undefined);
  assert.equal(read(2, 10.38, 450), undefined);
  sync({ time: 2, origin: 4 + offset }, 500);
  assert.deepEqual(calls, [["seek", 12.375, true], "pause"]);
});

test("YouTube can play beyond the preview to find a new zero or move back to video zero", () => {
  const { calls, player, sync, read, zeroAtCursor } = setup();
  sync({ time: 10 });
  read(2, 14, 100);
  calls.length = 0;
  assert.deepEqual(read(1, 21.25, 500), { time: 10, playing: false });
  assert.deepEqual(calls, []);
  assert.equal(zeroAtCursor(4, 500), 17.25);
  player.position = 0;
  assert.equal(zeroAtCursor(4, 650), -4);
  player.position = NaN;
  assert.equal(zeroAtCursor(4, 750), undefined);
  assert.deepEqual(calls, ["pause", "pause"]);
});

test("zero follows a paused timeline seek even if YouTube reports its opening time until play", () => {
  const { sync, read, zeroAtCursor } = setup();
  sync({ time: 1.936, origin: 8.95 });
  read(2, 10.886, 50);
  sync({ time: 2.75, origin: 11.95 }, 200);
  assert.equal(read(2, 10.886, 4000), undefined);
  assert.equal(zeroAtCursor(4, 4050), 10.7);
});

test("section playback uses the item's video start, signed offset and first effect time", () => {
  const { calls, sync, read } = setup();
  const origin = 4 + 2.25 + 3;
  sync({ time: 1, origin });
  assert.deepEqual(calls.splice(0), [["seek", 10.25, true], "pause"]);
  assert.equal(read(2, 10.25, 50), undefined);
  sync({ time: 1, origin, playing: true }, 100);
  assert.equal(read(3, 10.25, 150), undefined);
  const tick = read(1, 10.5, 350);
  assert.deepEqual(tick, { time: 1.25, playing: true });
  sync({ ...tick, origin }, 350);
  assert.deepEqual(calls.splice(0), ["play"]);
  sync({ ...tick, origin: origin - 1 }, 400);
  assert.deepEqual(calls.splice(0), [["seek", 9.5, true], "play"]);
});

test("scrubbing ignores stale video samples and native play, pause and seek do not echo back", () => {
  const { calls, sync, read } = setup();
  sync({ time: 2 });
  sync({ time: 5 }, 30);
  assert.equal(read(2, 6, 50), undefined);
  assert.equal(read(1, 9, 100), undefined);
  assert.equal(read(2, 9, 150), undefined);
  assert.deepEqual(calls.splice(0), [["seek", 6, true], "pause", ["seek", 9, true], "pause"]);
  for (const [now, state, position] of [[200, 1, 9.25], [250, 2, 9.5], [300, 2, 7.25]]) {
    const tick = read(state, position, now);
    assert.deepEqual(tick, { time: position - 4, playing: state === 1 });
    sync(tick, now);
  }
  assert.deepEqual(calls, []);
  sync({ time: 0 }, 350);
  assert.deepEqual(calls, [["seek", 4, true], "pause"]);
});

test("clip boundaries park YouTube once and let the preview run independently", () => {
  const { calls, sync, read, player } = setup();
  const clip = { origin: -1, playing: true };
  assert.equal(videoInRange(0.5, -1, 60), false);
  sync(clip);
  sync({ ...clip, time: 0.5 }, 500);
  assert.deepEqual(calls.splice(0), [["seek", 0, true], "pause"]);
  assert.equal(videoInRange(1, -1, 60), true);
  sync({ ...clip, time: 1 }, 1000);
  assert.deepEqual(calls.splice(0), [["seek", 0, true], "play"]);
  assert.deepEqual(read(1, 0.25, 1250), { time: 1.25, playing: true });
  player.length = 3;
  const end = read(0, 3, 4000);
  assert.deepEqual(end, { time: 4, playing: true });
  assert.equal(videoInRange(end.time, -1, 3), false);
  sync({ ...clip, ...end }, 4000);
  sync({ ...clip, time: 4.25 }, 4250);
  assert.deepEqual(calls.splice(0), [["seek", 3, true], "pause"]);
  assert.equal(read(0, 3, 4300), undefined);
  assert.equal(videoInRange(2, 4, 0), true);
  assert.equal(videoInRange(2, 4, 5), false);
});

test("playback stops both players at the end of the selected preview", () => {
  const { calls, sync, read } = setup();
  sync({ time: 9.75, playing: true });
  read(1, 13.75, 50);
  const end = read(1, 14.01, 310);
  assert.deepEqual(end, { time: 10, playing: false });
  sync(end, 310);
  assert.deepEqual(calls, [["seek", 13.75, true], "play", "pause"]);
});
