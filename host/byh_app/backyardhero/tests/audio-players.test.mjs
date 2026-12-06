// T24: the host-audio player lookup the Settings card and console warn from.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { findOnPath, playerStatus, playerFor } from '../src/util/audioPlayers.js';

test('finds executables on PATH and reports which players exist', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'byh-players-'));
  try {
    const name = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
    fs.writeFileSync(path.join(dir, name), '');
    fs.chmodSync(path.join(dir, name), 0o755);
    // Present but not executable: not a usable player.
    if (process.platform !== 'win32') fs.writeFileSync(path.join(dir, 'ffplay'), '');
    const env = { PATH: dir, PATHEXT: '.EXE' };
    assert.equal(findOnPath('ffmpeg', env), path.join(dir, name));
    assert.deepEqual(playerStatus(env), { ffplay: false, ffmpeg: true });
    assert.deepEqual(playerStatus({ PATH: '' }), { ffplay: false, ffmpeg: false });
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

test('default output needs ffplay, a named device needs ffmpeg', () => {
  assert.equal(playerFor('default'), 'ffplay');
  assert.equal(playerFor(undefined), 'ffplay');
  assert.equal(playerFor('plughw:1,0'), 'ffmpeg');
});
