'use strict';

const { app, safeStorage } = require('electron');
const { pathToFileURL } = require('node:url');
const { readKey } = require('./agentSetup');
const { resources } = require('./paths');

// These processes only serve an agent. They must never create a window, take
// the single-instance lock, start hardware services or log to stdout.
async function ready() {
  app.dock?.hide();
  await app.whenReady();
  return app.getPath('userData');
}

// macOS and Linux. Windows agents start mcp/byh-desktop.mjs instead.
async function run(id) {
  const base = await ready();
  const { serveDesktop } = await import(pathToFileURL(resources.mcpDesktopHelper).href);
  await serveDesktop(base, () => readKey(base, id, safeStorage));
}

// Windows only: hands the key to byh-desktop.mjs over its private pipe.
async function printKey(id) {
  if (process.platform !== 'win32') throw new Error('Not needed here');
  const base = await ready();
  await new Promise(resolve => process.stdout.write(readKey(base, id, safeStorage), resolve));
}

module.exports = { run, printKey };
