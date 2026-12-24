'use strict';

// Desktop-only. The renderer selects the client and permissions. It cannot
// supply executable paths, shell commands, credential filenames or config paths.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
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

const serverName = id => 'backyard-hero-' + id.slice(0, 8);

// `host` holds this installation's paths: { exe, base, helper }.
function registration(client, id, { exe, base, helper }, platform = process.platform) {
  const windows = platform === 'win32';
  const server = serverName(id);
  // See mcp/byh-desktop.mjs for why Windows needs plain Node mode.
  const launch = windows
    ? { command: exe, args: [helper, id, base], env: { ELECTRON_RUN_AS_NODE: '1' } }
    : { command: exe, args: ['--byh-mcp', id] };
  if (Object.hasOwn(jsonClients, client)) {
    const json = JSON.stringify({ mcpServers: { [server]: launch } }, null, 2);
    return { client, server, launch, json };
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

const plain = obj => obj && typeof obj === 'object' && !Array.isArray(obj);

// Claude Desktop creates this file when it first starts. On Windows its place
// depends on the installer and version, and a Store style install ignores the
// usual one, so look everywhere it has been.
function claudeConfigs(app, env, platform) {
  const appData = app.getPath('appData');
  const local = env.LOCALAPPDATA;
  const packages = ['Claude_pzs8sxrjxfjjc', 'AnthropicPBC.Claude_fnn82j28hfe8t'];
  return [
    ...(platform === 'win32' && local ? [
      ...packages.map(name => path.join(local, 'Claude-Data', name.toLowerCase())),
      ...packages.map(name => path.join(local, 'Packages', name, 'LocalCache', 'Roaming', 'Claude')),
      path.join(local, 'Claude-Data'),
    ] : []),
    path.join(appData, 'Claude'),
  ].map(dir => path.join(dir, 'claude_desktop_config.json')).filter(file => fs.existsSync(file));
}

// Antigravity is Google's local Gemini agent. Its app, IDE and CLI share one
// file, which may not exist until the first server is added. Gemini CLI keeps
// other things in ~/.gemini, so that folder alone doesn't mean it's installed.
function antigravityConfigs(app) {
  const dir = path.join(app.getPath('home'), '.gemini');
  const used = ['config', 'antigravity', 'antigravity-ide', 'antigravity-cli'];
  return used.some(name => fs.existsSync(path.join(dir, name))) ? [path.join(dir, 'config', 'mcp_config.json')] : [];
}

// Clients set up by editing a JSON settings file.
const jsonClients = {
  claudeDesktop: { name: 'Claude Desktop', configs: claudeConfigs },
  gemini: { name: 'Antigravity', configs: antigravityConfigs },
};

// Add or replace one server, or remove it when launch is missing. Everything
// else in the file stays as it was.
function editJsonConfig(name, file, server, launch) {
  const refuse = problem => {
    throw Object.assign(new Error(problem), { reason: `Backyard Hero left ${name}’s settings unchanged because ${problem}. The file is ${file}.` });
  };
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat && !launch) return;
  if (stat && !stat.isFile()) refuse('the settings file is a link');
  const text = stat ? fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '') : '';
  let config;
  try { config = text.trim() ? JSON.parse(text) : {}; } catch { refuse('the settings file isn’t valid JSON'); }
  if (!plain(config) || !plain(config.mcpServers ?? {})) refuse('the settings file has an unexpected format');
  const servers = { ...config.mcpServers };
  if (!launch && !Object.hasOwn(servers, server)) return;
  if (launch) servers[server] = launch;
  else delete servers[server];
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    atomicWrite(file, JSON.stringify({ ...config, mcpServers: servers }, null, 2) + '\n');
  } catch (err) {
    refuse(`the change was blocked (${err.code})`);
  }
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

async function install(setup, { app, again, resources, platform }, env = process.env, execute = promisify(execFile)) {
  if (setup.json) {
    const { name, configs } = jsonClients[setup.client];
    const files = configs(app, env, platform);
    if (!files.length) throw missing();
    // An old install can leave a damaged file behind, so try them all first.
    let failed;
    for (const file of files) {
      try { editJsonConfig(name, file, setup.server, setup.launch); } catch (err) { failed ??= err; }
    }
    if (failed) throw failed;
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

async function configure(result, operation, { app, storage, base, helper, resources,
  env = process.env, platform = process.platform, exe = process.execPath, register = install }) {
  if (result.error) return result;
  const { action } = operation;
  if (action === 'revoke') {
    fs.rmSync(keyFile(base, operation.id), { force: true });
    // The key is already useless, so a file we can't change is no problem.
    for (const { name, configs } of Object.values(jsonClients)) {
      for (const file of configs(app, env, platform)) {
        try { editJsonConfig(name, file, serverName(operation.id)); } catch {}
      }
    }
  }
  const again = action === 'register';
  if (!result.token && !again) return result;
  // 0.43.4 set up Claude Desktop with an extension file kept here.
  fs.rmSync(path.join(base, 'agent-extensions'), { recursive: true, force: true });
  const { token, ...state } = result;
  if (again) state.id = operation.id;
  const row = state.connections.find(c => c.id === state.id);
  if (!row) return { error: 'Connection no longer exists.' };
  const { client } = row;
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
    await register(setup, { app, again, resources, platform }, env);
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

module.exports = { configure, registration, install, findCli, readKey, trustedWindow };
