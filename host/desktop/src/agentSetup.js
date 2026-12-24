'use strict';

// Desktop-only. The renderer selects the client and permissions. It cannot
// supply executable paths, shell commands, credential filenames or config paths.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { zip } = require('./zip');
const { cleanPythonEnv } = require('./pyenv');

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

// `host` holds this installation's paths: { exe, base, helper }.
function registration(client, id, { exe, base, helper }, platform = process.platform) {
  const windows = platform === 'win32';
  const server = 'backyard-hero-' + id.slice(0, 8);
  // See mcp/byh-desktop.mjs for why Windows needs plain Node mode.
  const launch = windows
    ? { command: exe, args: [helper, id, base], env: { ELECTRON_RUN_AS_NODE: '1' } }
    : { command: exe, args: ['--byh-mcp', id] };
  if (client === 'claudeDesktop') {
    const json = JSON.stringify({ mcpServers: { [server]: launch } }, null, 2);
    return { server, launch, json, extension: extensionFile(base, id) };
  }
  const codex = client === 'codex' ? { server, launch } : undefined;
  if (codex && windows) return { codex, windows };
  const cli = client === 'codex' ? 'codex' : 'claude';
  const scope = client === 'codex' ? [] : ['--scope', 'user'];
  const env = Object.entries(launch.env || {}).flatMap(([key, value]) => ['--env', key + '=' + value]);
  // Claude's --env takes several values, so another option has to follow it.
  const args = ['mcp', 'add', ...env, ...(client === 'codex' ? [] : ['--transport', 'stdio']), ...scope,
    server, '--', exe, ...launch.args];
  const quote = value => /^[a-zA-Z0-9./_-]+$/.test(value) ? value :
    "'" + value.replaceAll("'", windows ? "''" : "'\\''") + "'";
  return { cli, args, remove: ['mcp', 'remove', ...scope, server], windows, codex,
    command: [cli, ...args].map(quote).join(' ') };
}

function extensionFile(base, id) {
  keyFile(base, id); // rejects anything but a connection id
  return path.join(base, 'agent-extensions', 'backyard-hero-' + id.slice(0, 8) + '.mcpb');
}

// Claude Desktop installs a .mcpb file with one click. Its config file is not
// an option: Microsoft Store style installs on Windows read a private copy
// and ignore the usual one. The extension only names this app and connection.
// It never contains the key.
function writeExtension({ server, launch, extension }, name, platform = process.platform) {
  const manifest = {
    manifest_version: '0.3',
    name: server,
    display_name: 'Backyard Hero' + (name && name !== 'Claude Desktop' ? ` (${name})` : ''),
    version: '1.0.0',
    description: 'Read your fireworks inventory and saved shows, and propose changes for you to review.',
    author: { name: 'Backyard Hero' },
    icon: 'icon.png',
    server: { type: 'binary', entry_point: 'about.txt', mcp_config: launch },
    tools_generated: true,
    compatibility: { platforms: [platform] },
  };
  fs.mkdirSync(path.dirname(extension), { recursive: true, mode: 0o700 });
  atomicWrite(extension, zip({
    'manifest.json': JSON.stringify(manifest, null, 2),
    'icon.png': fs.readFileSync(path.join(__dirname, 'agent-icon.png')),
    'about.txt': 'This extension starts the Backyard Hero app installed on this computer.\n',
  }));
}

const missing = () => Object.assign(new Error('Client not found'), { missing: true });

function findCli(name, home, env = process.env, platform = process.platform) {
  // Dock launches lack Homebrew and user-local paths, and an app that was
  // already open when a CLI was installed still has the old PATH.
  const local = env.LOCALAPPDATA;
  const paths = [path.join(home, '.local', 'bin'), ...((env.PATH || '').split(path.delimiter)),
    ...(platform === 'win32' ? local ? [
      path.join(local, 'Programs', 'OpenAI', 'Codex', 'bin'),
      path.join(local, 'Microsoft', 'WinGet', 'Links'),
    ] : [] : [
      '/opt/homebrew/bin', '/usr/local/bin',
      '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS',
    ]),
  ].filter(dir => path.isAbsolute(dir));
  const find = file => paths.map(dir => path.join(dir, file)).find(p => fs.existsSync(p));
  const bin = find(platform === 'win32' ? name + '.exe' : name);
  if (!bin && platform === 'win32' && find(name + '.cmd')) {
    throw Object.assign(new Error(), { reason: `The ${name} command was installed with npm, which Backyard Hero can’t run for you.` });
  }
  if (!bin) throw missing();
  return { bin, paths };
}

// Codex on Windows reads its per-user settings even without a CLI on PATH.
// Use the TOML parser in our bundled Python. The helper only receives the
// launch definition, never the key. Don't surface config contents or stderr.
async function installCodex({ server, launch }, home, resources, env, execute) {
  const directory = env.CODEX_HOME || path.join(home, '.codex');
  const reasons = {
    invalid: 'Backyard Hero couldn’t add a server to the current Codex configuration. The file was left unchanged.',
    conflict: 'A server with this name already exists in Codex. Check its settings before making changes.',
    changed: 'Codex settings changed during setup. Close Codex and try again.',
    unsupported: 'Backyard Hero needs a local Codex settings folder to finish automatically.',
  };
  let status;
  try {
    const { stdout } = await execute(resources.python, [
      '-ISB', path.join(resources.root, 'launcher', 'register_codex.py'), directory, server, JSON.stringify(launch),
    ], { windowsHide: true, timeout: 15000, env: cleanPythonEnv(env) });
    status = stdout.trim();
  } catch {
    status = 'unavailable';
  }
  if (status !== 'ok') {
    const reason = reasons[status] || 'Backyard Hero couldn’t write to your Codex settings.';
    throw Object.assign(new Error(reason), { reason });
  }
}

async function install(setup, { app, shell, name, again, resources }, env = process.env, execute = promisify(execFile)) {
  if (setup.extension) {
    writeExtension(setup, name);
    if (await shell.openPath(setup.extension)) throw missing();
    return;
  }
  // Never invoke a shell, run a script from the working directory or pass a
  // key as a CLI argument.
  const home = app.getPath('home');
  if (setup.codex && setup.windows) {
    return installCodex(setup.codex, home, resources, env, execute);
  }
  const { bin, paths } = findCli(setup.cli, home, env);
  const options = { windowsHide: true, timeout: 30000, cwd: home, env: { ...env, PATH: paths.join(path.delimiter) } };
  // Setting up again replaces our own entry, which may not exist.
  if (again) await execute(bin, setup.remove, options).catch(() => {});
  await execute(bin, setup.args, options);
}

function failure(err) {
  if (err.reason) return err.reason;
  if (err.killed) return 'The setup command took too long.';
  // execFile puts the whole command line in message, so prefer its output.
  const text = String(err.stderr || err.code || '').replace(/\x1b\[[0-9;]*m/g, '').trim();
  return text && `The error was: ${text.length > 300 ? text.slice(0, 300) + '…' : text}`;
}

async function configure(result, operation, { app, shell, storage, base, helper, resources,
  platform = process.platform, exe = process.execPath, register = install }) {
  if (result.error) return result;
  const { action } = operation;
  if (action === 'revoke') {
    fs.rmSync(keyFile(base, operation.id), { force: true });
    fs.rmSync(extensionFile(base, operation.id), { force: true });
  }
  const again = action === 'register' || action === 'reveal';
  if (!result.token && !again) return result;
  const { token, ...state } = result;
  if (again) state.id = operation.id;
  const row = state.connections.find(c => c.id === state.id);
  if (!row) return { error: 'Connection no longer exists.' };
  const { client, name } = row;
  if (client === 'other') return result;
  if (!app.isPackaged || process.env.APPIMAGE || /^\/Volumes\/Backyard Hero|\/AppTranslocation\//.test(exe)) {
    return { ...result, warning: 'Automatic setup requires a permanent desktop installation.' };
  }
  const setup = registration(client, state.id, { exe, base, helper }, platform);
  if (again) {
    if (!fs.existsSync(keyFile(base, state.id))) return { error: 'The saved key is missing. Replace the key, then try again.' };
  } else {
    try {
      saveKey(base, state.id, token, storage);
    } catch {
      return { ...result, warning: 'Secure credential storage is unavailable. Use manual setup.' };
    }
  }
  const manual = setup.json ? { json: setup.json } :
    { command: setup.command, windows: setup.windows, codex: setup.codex };
  if (action === 'rotate') return { ...state, setup: manual, rotated: true };
  try {
    if (action === 'reveal') {
      writeExtension(setup, name);
      shell.showItemInFolder(setup.extension);
    } else {
      await register(setup, { app, shell, name, again, resources });
    }
    return { ...state, setup: manual, installed: true };
  } catch (err) {
    if (err.missing) return { ...state, setup: manual, missing: true };
    return { ...state, setup: manual,
      warning: ['Automatic setup could not finish.', failure(err), 'Use the steps below.'].filter(Boolean).join(' ') };
  }
}

function trustedWindow(event, window, origin) {
  return Boolean(window && !window.isDestroyed() && event.sender === window.webContents &&
    event.senderFrame && event.senderFrame === window.webContents.mainFrame &&
    event.senderFrame.url.split(/[?#]/, 1)[0] === origin);
}

module.exports = { configure, registration, install, findCli, writeExtension, readKey, trustedWindow };
