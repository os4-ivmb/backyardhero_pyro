'use strict';

const { app, safeStorage } = require('electron');
const { pathToFileURL } = require('node:url');
const fs = require('node:fs');
const path = require('node:path');
const { readKey } = require('./agentSetup');
const { resources } = require('./paths');

// This process only serves stdio. It must never create a window, take the
// single-instance lock, start hardware services or log to the protocol stream.
async function run(id) {
  app.dock?.hide();
  await app.whenReady();
  const base = app.getPath('userData');
  const { serveStdio } = await import(pathToFileURL(resources.mcpHelper).href);
  const origin = 'http://127.0.0.1:1776';
  await serveStdio(origin, async () => {
    // Avoid sending a credential to a different service using the app port
    // while BYH is closed. Re-read both files after restarts and rotations.
    const instance = fs.readFileSync(path.join(base, 'run', 'agent-instance'), 'utf8');
    const who = await fetch(origin + '/api/whoami', { redirect: 'error', signal: AbortSignal.timeout(4000) });
    if (!who.ok || !instance || (await who.json()).instance !== instance) throw new Error('Wrong host');
    return readKey(base, id, safeStorage);
  });
}

module.exports = { run };
