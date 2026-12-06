'use strict';

/**
 * main.log for the Electron main process (and the updater).
 *
 * Timestamped UTC lines appended to <logDir>/main.log, rotated to main.log.1
 * at 5 MB. Never throws. Lines logged before the log directory is known are
 * buffered and flushed by init(). console.log/warn/error are routed here too,
 * while still printing to the terminal for `npm start`.
 */

const fs = require('fs');
const path = require('path');
const util = require('util');

const MAX_BYTES = 5 * 1024 * 1024;
const EARLY_BUFFER_MAX = 500;

let file = null;
let fd = null;
let bytes = 0;
const early = [];
let consolePatched = false;
const original = { log: console.log, warn: console.warn, error: console.error };

function open() {
  try {
    fd = fs.openSync(file, 'a');
    bytes = fs.fstatSync(fd).size;
  } catch {
    fd = null;
  }
}

function rotate() {
  try { fs.closeSync(fd); } catch { /* ignore */ }
  fd = null;
  try {
    try { fs.unlinkSync(`${file}.1`); } catch { /* ignore */ }
    fs.renameSync(file, `${file}.1`);
  } catch {
    // Locked (Windows): truncate rather than grow without bound.
    try { fs.truncateSync(file, 0); } catch { /* ignore */ }
  }
  open();
}

function writeLine(line) {
  if (!file) {
    early.push(line);
    if (early.length > EARLY_BUFFER_MAX) early.shift();
    return;
  }
  try {
    if (fd == null) open();
    if (fd == null) return;
    if (bytes >= MAX_BYTES) rotate();
    if (fd == null) return;
    const b = Buffer.from(line);
    bytes += fs.writeSync(fd, b, 0, b.length);
  } catch {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    fd = null;
  }
}

function format(level, args) {
  const text = util.format(...args);
  return `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${text}\n`;
}

function log(level, ...args) {
  writeLine(format(level, args));
}

const logger = {
  info: (...a) => log('info', ...a),
  warn: (...a) => log('warn', ...a),
  error: (...a) => log('error', ...a),
  debug: (...a) => log('debug', ...a),
  /** Prefixed child logger (for electron-updater's `logger` option). */
  child(prefix) {
    return {
      info: (...a) => log('info', prefix, ...a),
      warn: (...a) => log('warn', prefix, ...a),
      error: (...a) => log('error', prefix, ...a),
      debug: (...a) => log('debug', prefix, ...a),
    };
  },
};

function patchConsole() {
  if (consolePatched) return;
  consolePatched = true;
  const wrap = (level, orig) => (...args) => {
    log(level, ...args);
    try { orig.apply(console, args); } catch { /* EPIPE when no terminal */ }
  };
  console.log = wrap('info', original.log);
  console.warn = wrap('warn', original.warn);
  console.error = wrap('error', original.error);
}

/** Point the log at <logDir>/main.log and flush anything logged so far. */
function init(logDir) {
  file = path.join(logDir, 'main.log');
  open();
  const pending = early.splice(0);
  for (const line of pending) writeLine(line);
}

function close() {
  if (fd != null) {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    fd = null;
  }
}

module.exports = { logger, init, patchConsole, close, _format: format };
