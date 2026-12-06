'use strict';

// Desktop-only wrapper for the Next standalone server. Electron spawns
//   <Electron> next_launch.js <path/to/server.js>
// with ELECTRON_RUN_AS_NODE=1 and a stdin pipe it never writes to. When the
// Electron main process goes away the pipe closes, and this process exits
// instead of keeping port 1776 (see byh_launch.py for the Python services).

const path = require('path');

const server = process.argv[2];
if (!server) {
  console.error('usage: next_launch.js <server.js>');
  process.exit(2);
}

if (process.env.BYH_PARENT_WATCH !== '0') {
  process.stdin.on('end', () => process.exit(0));
  process.stdin.on('error', () => process.exit(0));
  process.stdin.resume();
}

process.argv.splice(1, 2, path.resolve(server));
require(path.resolve(server));
