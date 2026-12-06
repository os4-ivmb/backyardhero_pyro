'use strict';

const fs = require('fs');
const path = require('path');

const STATES = new Set(['idle', 'loaded', 'running']);

/**
 * The daemon's "is a show in progress" marker, <dataDir>/byh_show_state.
 * Returns 'idle' | 'loaded' | 'running'; 'idle' on any error.
 */
function readShowState(dataDir) {
  try {
    const v = fs.readFileSync(path.join(dataDir, 'byh_show_state'), 'utf8').trim();
    return STATES.has(v) ? v : 'idle';
  } catch {
    return 'idle';
  }
}

const showActive = (state) => state === 'loaded' || state === 'running';

module.exports = { readShowState, showActive };
