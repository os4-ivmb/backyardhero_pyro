'use strict';

/**
 * Sleep prevention and suspend/resume handling (T05).
 *
 * - While a show is loaded or running (<dataDir>/byh_show_state), or a
 *   dongle is connected and talking (<dataDir>/state: device_running), hold
 *   one powerSaveBlocker('prevent-app-suspension'): the screen may sleep,
 *   the computer must not. Sleep takes the dongle's USB port away and drops
 *   every receiver. On macOS a held power assertion also keeps the app (and
 *   the bridge and daemon it runs) out of App Nap, which otherwise delays
 *   serial reads while the window is hidden; the bundle also sets
 *   NSAppSleepDisabled (electron-builder.yml).
 * - The dongle reason is released DONGLE_HOLD_MS after the dongle goes
 *   quiet, so a brief stall doesn't flap the assertion.
 * - Log power events to main.log and record the last suspend/resume in
 *   <dataDir>/host_power.json.
 * - After a resume, ask the daemon to re-sync the dongle clock
 *   (resync_dongle command), and tell the operator if the computer slept
 *   during a running show (the daemon will have stopped it).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { powerSaveBlocker, powerMonitor, dialog } = require('electron');
const { readShowState, showActive } = require('./showstate');
const { logger } = require('./log');

const POLL_MS = 2000;
// Keep the blocker this long after the dongle was last seen running.
const DONGLE_HOLD_MS = 60 * 1000;
// A state file older than this is from a daemon that isn't running.
const STATE_MAX_AGE_MS = 30 * 1000;

/**
 * True when the daemon's last published state says the dongle is connected
 * and has sent something in the last 10 s, and that state is recent.
 */
function dongleRunning(dataDir, now = Date.now()) {
  try {
    const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'state'), 'utf8'));
    const lup = Number(state.daemon_lup);
    if (!Number.isFinite(lup) || now - lup > STATE_MAX_AGE_MS) return false;
    return state.device_running === true;
  } catch {
    return false;
  }
}

/**
 * Why the computer must stay awake right now, or null. Pure, for tests:
 * showState from byh_show_state, dongleSeenAt the last time the dongle was
 * seen running (ms, or 0).
 */
function wakeReason(showState, dongleSeenAt, now) {
  if (showActive(showState)) return `show ${showState}`;
  if (dongleSeenAt && now - dongleSeenAt <= DONGLE_HOLD_MS) return 'dongle connected';
  return null;
}

function writeJsonAtomic(file, value) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

/** Drop a command into the daemon's queue the same way the Next API does. */
function sendDaemonCommand(runDir, payload) {
  const dir = path.join(runDir, 'd_cmd');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${Date.now()}-${crypto.randomUUID()}.json`);
  writeJsonAtomic(file, { ...payload, cmd_id: crypto.randomUUID() });
  return file;
}

function initPower({ dataDir, runDir, getWindow = () => null, onShowState = () => {} }) {
  let blockerId = null;
  let blockerReason = null;
  let dongleSeenAt = 0;
  let lastState = null;
  let stateAtSuspend = null;
  const record = { last_suspend_at: null, last_resume_at: null, show_state_at_suspend: null };
  const powerFile = path.join(dataDir, 'host_power.json');
  const save = () => {
    try { writeJsonAtomic(powerFile, record); } catch { /* best effort */ }
  };

  const poll = () => {
    const state = readShowState(dataDir);
    if (state !== lastState) {
      logger.info(`show state: ${lastState || '(start)'} -> ${state}`);
      lastState = state;
      try { onShowState(state); } catch { /* ignore */ }
    }
    const now = Date.now();
    if (dongleRunning(dataDir, now)) dongleSeenAt = now;
    const reason = wakeReason(state, dongleSeenAt, now);
    if (reason) {
      if (blockerId == null || !powerSaveBlocker.isStarted(blockerId)) {
        blockerId = powerSaveBlocker.start('prevent-app-suspension');
        logger.info(`sleep prevention on (${reason})`);
      } else if (reason !== blockerReason) {
        logger.info(`sleep prevention kept (${reason})`);
      }
      blockerReason = reason;
    } else if (blockerId != null) {
      try { powerSaveBlocker.stop(blockerId); } catch { /* ignore */ }
      blockerId = null;
      blockerReason = null;
      logger.info('sleep prevention off (no show, dongle quiet)');
    }
  };
  poll();
  const timer = setInterval(poll, POLL_MS);

  const logEvent = (name) => () => logger.info(`power: ${name} (show ${readShowState(dataDir)})`);
  for (const name of ['lock-screen', 'unlock-screen', 'on-battery', 'on-ac']) {
    powerMonitor.on(name, logEvent(name));
  }

  powerMonitor.on('suspend', () => {
    stateAtSuspend = readShowState(dataDir);
    record.last_suspend_at = Date.now();
    record.show_state_at_suspend = stateAtSuspend;
    save();
    logger.warn(`power: suspend (show ${stateAtSuspend})`);
  });

  powerMonitor.on('resume', () => {
    record.last_resume_at = Date.now();
    save();
    const wasRunning = stateAtSuspend === 'running';
    stateAtSuspend = null;
    logger.warn(`power: resume (show ${readShowState(dataDir)})`);
    // Services are not restarted: the daemon and bridge recover their own
    // links. Ask the daemon to re-sync the dongle clock.
    try {
      sendDaemonCommand(runDir, { type: 'resync_dongle', reason: 'resume' });
      logger.info('sent resync_dongle to the daemon');
    } catch (err) {
      logger.error('could not send resync_dongle:', err.message);
    }
    if (wasRunning) {
      const win = getWindow();
      const opts = {
        type: 'warning',
        buttons: ['OK'],
        title: 'Computer slept during the show',
        message: 'This computer went to sleep while a show was running.',
        detail: 'The show was stopped when the computer woke up. Check the receivers before starting it again.',
      };
      (win && !win.isDestroyed() ? dialog.showMessageBox(win, opts) : dialog.showMessageBox(opts)).catch(() => {});
    }
  });

  return {
    stop() {
      clearInterval(timer);
      if (blockerId != null) {
        try { powerSaveBlocker.stop(blockerId); } catch { /* ignore */ }
        blockerId = null;
      }
    },
  };
}

module.exports = { initPower, sendDaemonCommand, dongleRunning, wakeReason, DONGLE_HOLD_MS };
