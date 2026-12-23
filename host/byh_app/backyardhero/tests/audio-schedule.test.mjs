// Live multi-song playback: every song starts at its place on the show clock.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { liveAudioSpot, scheduledTrackStarts } from '../src/utils/audioTracks.js';

const tracks = [{ durationSec: 180.5 }, { durationSec: 200 }, { durationSec: 90 }];

test('each song starts after the lengths of the songs before it', () => {
  assert.deepEqual(scheduledTrackStarts(tracks), [0, 180.5, 380.5]);
  assert.deepEqual(scheduledTrackStarts([]), []);
});

test('songs after one of unknown length have no scheduled start', () => {
  assert.deepEqual(
    scheduledTrackStarts([{ durationSec: 10 }, { durationSec: null }, { durationSec: 30 }, {}]),
    [0, 10, null, null],
  );
});

test('finds the song and position the soundtrack should be at', () => {
  assert.deepEqual(liveAudioSpot(tracks, -3), { index: 0, localTime: 0 });
  assert.deepEqual(liveAudioSpot(tracks, 180.25), { index: 0, localTime: 180.25 });
  assert.deepEqual(liveAudioSpot(tracks, 180.5), { index: 1, localTime: 0 });
  assert.deepEqual(liveAudioSpot(tracks, 381), { index: 2, localTime: 0.5 });
  assert.equal(liveAudioSpot(tracks, 470.5), null);
  assert.equal(liveAudioSpot([], 0), null);
});

test('an unknown length keeps the position in that song', () => {
  assert.deepEqual(
    liveAudioSpot([{ durationSec: 10 }, {}, { durationSec: 30 }], 500),
    { index: 1, localTime: 490 },
  );
});
