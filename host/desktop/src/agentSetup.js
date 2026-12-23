'use strict';

// Desktop-only. The renderer selects the client and permissions. It cannot
// supply executable paths, shell commands, credential filenames or config paths.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

function keyFile(base, id) {
  if (typeof id !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) throw new Error('Invalid connection');
  return path.join(base, 'agent-keys', id);
}

function atomicWrite(file, contents) {
  const tmp = file + '.' + randomUUID();
  fs.writeFileSync(tmp, contents, { flag: 'wx', mode: 0o600 });
  try { fs.renameSync(tmp, file); }
  finally { fs.rmSync(tmp, { force: true }); }
}

function saveKey(base, id, token, storage) {
  if (!storage.isEncryptionAvailable() || (process.platform === 'linux' && storage.getSelectedStorageBackend?.() === 'basic_text')) {
    throw new Error('No OS key store');
  }
  const file = keyFile(base, id);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  atomicWrite(file, storage.encryptString(token));
}

function readKey(base, id, storage) {
  return storage.decryptString(fs.readFileSync(keyFile(base, id)));
}

function registration(client, id, exe, platform = process.platform) {
  const server = 'backyard-hero-' + id.slice(0, 8);
  const launch = { command: exe, args: ['--byh-mcp', id] };
  const json = JSON.stringify({ mcpServers: { [server]: launch } }, null, 2);
  if (client === 'claudeDesktop') return { server, launch, json };
  const cli = client === 'codex' ? 'codex' : 'claude';
  const flags = client === 'codex' ? [] : ['--transport', 'stdio', '--scope', 'user'];
  const args = ['mcp', 'add', ...flags, server, '--', exe, ...launch.args];
  const quote = value => /^[a-zA-Z0-9./_-]+$/.test(value) ? value :
    "'" + value.replaceAll("'", platform === 'win32' ? "''" : "'\\''") + "'";
  return { cli, args, command: [cli, ...args].map(quote).join(' '), windows: platform === 'win32' };
}

function installClaudeDesktop(appData, { server, launch }) {
  const file = path.join(appData, 'Claude', 'claude_desktop_config.json');
  const plain = obj => obj && typeof obj === 'object' && !Array.isArray(obj);
  let config = {};
  if (fs.existsSync(file)) {
    if (!fs.lstatSync(file).isFile()) throw new Error('Unsupported config');
    config = JSON.parse(fs.readFileSync(file, 'utf8'));
  }
  if (!plain(config)) throw new Error('Invalid config');
  if (!Object.hasOwn(config, 'mcpServers')) config.mcpServers = {};
  if (!plain(config.mcpServers) || Object.hasOwn(config.mcpServers, server)) throw new Error('Existing config');
  config.mcpServers[server] = launch;
  atomicWrite(file, JSON.stringify(config, null, 2) + '\n');
}

async function install(setup, app, env = process.env, execute = promisify(execFile)) {
  if (setup.json) return installClaudeDesktop(app.getPath('appData'), setup);
  // Dock launches lack Homebrew and user-local paths. Never invoke a shell,
  // run a script from the working directory or pass a key as a CLI argument.
  const home = app.getPath('home');
  const paths = [path.join(home, '.local', 'bin'), ...((env.PATH || '').split(path.delimiter)),
    '/opt/homebrew/bin', '/usr/local/bin',
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS',
  ].filter(dir => path.isAbsolute(dir));
  const file = setup.cli + (process.platform === 'win32' ? '.exe' : '');
  const bin = paths.map(dir => path.join(dir, file)).find(p => fs.existsSync(p));
  if (!bin) throw new Error('CLI not found');
  await execute(bin, setup.args, {
    windowsHide: true, timeout: 15000, cwd: home, env: { ...env, PATH: paths.join(path.delimiter) },
  });
}

async function configure(result, operation, { app, storage, base, exe = process.execPath, register = install }) {
  if (result.error) return result;
  if (operation.action === 'revoke') {
    fs.rmSync(keyFile(base, operation.id), { force: true });
  }
  if (!result.token) return result;
  const { token, ...state } = result;
  const { client } = state.connections.find(c => c.id === state.id);
  if (client === 'other') return result;
  if (!app.isPackaged || process.env.APPIMAGE || /^\/Volumes\/Backyard Hero|\/AppTranslocation\//.test(exe)) {
    return { ...result, warning: 'Automatic setup requires a permanent desktop installation.' };
  }
  const setup = registration(client, state.id, exe);
  try {
    saveKey(base, state.id, token, storage);
  } catch {
    return { ...result, warning: 'Secure credential storage is unavailable. Use manual setup.' };
  }
  const manual = setup.json ? { json: setup.json } : { command: setup.command, windows: setup.windows };
  if (operation.action === 'rotate') return { ...state, setup: manual, rotated: true };
  try {
    await register(setup, app);
    return { ...state, setup: manual, installed: true };
  } catch {
    return { ...state, setup: manual, warning: 'Automatic setup could not finish. Use the steps below.' };
  }
}

function trustedWindow(event, window, origin) {
  return Boolean(window && !window.isDestroyed() && event.sender === window.webContents &&
    event.senderFrame && event.senderFrame === window.webContents.mainFrame &&
    event.senderFrame.url.split(/[?#]/, 1)[0] === origin);
}

module.exports = { configure, registration, install, installClaudeDesktop, readKey, trustedWindow };
