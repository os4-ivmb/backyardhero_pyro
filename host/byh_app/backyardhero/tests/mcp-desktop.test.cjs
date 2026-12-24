const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const zlib = require('node:zlib');
const {
  configure, findCli, install, readKey, registration, trustedWindow,
} = require('../../../desktop/src/agentSetup');

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'byh-agent-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const id = randomUUID();
  const storage = {
    isEncryptionAvailable: () => true,
    encryptString: s => Buffer.from(s).reverse(),
    decryptString: b => b.reverse().toString(),
  };
  const calls = [];
  const opened = [];
  const shell = { openPath: async file => { opened.push(file); return ''; }, showItemInFolder: file => opened.push('show ' + file) };
  const options = { base, app: { isPackaged: true, getPath: () => base }, shell, storage,
    helper: '/Apps/mcp/byh-desktop.mjs', exe: "/Apps/Bob's Backyard Hero",
    register: async definition => calls.push(definition) };
  const result = { id, token: 'test-only', connections: [{ id, client: 'codex' }] };
  return { base, id, storage, calls, opened, options, result };
}

test('desktop stores an OS-encrypted key, rotates in place and deletes on revoke', async t => {
  const { base, id, storage, calls, options, result } = fixture(t);
  const complete = await configure(result, { action: 'create' }, options);
  assert.ok(complete.installed);
  assert.equal(calls.length, 1);
  assert.ok(!JSON.stringify([complete, calls]).includes(result.token));
  assert.equal(readKey(base, id, storage), result.token);
  assert.throws(() => readKey(base, '../escape', storage));
  const next = await configure({ ...result, token: 'new' }, { action: 'rotate', id }, options);
  assert.equal(next.rotated, true);
  assert.equal(readKey(base, id, storage), 'new');
  assert.equal(calls.length, 1);
  await configure({ connections: [] }, { action: 'revoke', id }, options);
  assert.throws(() => readKey(base, id, storage));
});

test('CLI install failure offers a shell-quoted command without exposing a bearer token', async t => {
  const { id, options, result } = fixture(t);
  for (const client of ['codex', 'claudeCode']) {
    const setup = registration(client, id, options, 'darwin');
    if (process.platform !== 'win32') {
      const words = execFileSync('sh', ['-c', setup.cli + '() { printf "%s\\n" "$@"; }; ' + setup.command], { encoding: 'utf8' });
      assert.deepEqual(words.trim().split('\n'), setup.args);
    }
    const expected = [options.exe, '--byh-mcp', id];
    assert.deepEqual(setup.args.slice(-3), expected);
    // Electron closes stdin in Windows app processes, so agents there need Node mode.
    const win = registration(client, id, options, 'win32');
    if (client === 'codex') {
      assert.equal(win.command, undefined);
      assert.deepEqual(win.codex.launch, {
        command: options.exe, args: [options.helper, id, options.base], env: { ELECTRON_RUN_AS_NODE: '1' },
      });
      continue;
    }
    assert.ok(win.command.includes("Bob''s"));
    assert.deepEqual(win.args.slice(-4), [options.exe, options.helper, id, options.base]);
    assert.equal(win.args[win.args.indexOf('--env') + 1], 'ELECTRON_RUN_AS_NODE=1');
  }
  result.connections[0].client = 'claudeCode';
  const manual = await configure(result, { action: 'create' }, { ...options, register: async () => { throw new Error(); } });
  assert.ok(manual.warning && manual.setup.command);
  assert.equal(manual.token, undefined);
});

test('unavailable OS encryption falls back to explicit manual setup', async t => {
  const { base, id, options, result, calls } = fixture(t);
  options.storage.isEncryptionAvailable = () => false;
  const fallback = await configure(result, { action: 'create' }, options);
  assert.equal(fallback.token, result.token);
  assert.ok(fallback.warning);
  assert.equal(calls.length, 0);
  assert.ok(!fs.existsSync(path.join(base, 'agent-keys', id)));
});

test('Windows Codex registers without a CLI and preserves existing settings on retry or failure', async t => {
  const { base, id, options, result } = fixture(t);
  let python;
  for (const bin of ['python3', 'python', 'python3.12', 'python3.13', 'python3.11']) {
    try {
      python = execFileSync(bin, ['-ISB', '-c', 'import sys, tomllib; print(sys.executable)'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      break;
    } catch { /* Try a Python with tomllib, as shipped in the desktop app. */ }
  }
  if (!python) return t.skip('requires Python 3.11+');
  const env = { ...process.env, PATH: '', CODEX_HOME: '' };
  options.platform = 'win32';
  options.exe = "C:\\Users\\Renée O'Neil\\Backyard Hero\\Backyard Hero.exe";
  options.helper = path.win32.join(path.win32.dirname(options.exe), 'resources', 'mcp', 'byh-desktop.mjs');
  options.resources = { python, root: path.resolve(__dirname, '../../../desktop') };
  options.register = (setup, context) => install(setup, context, env, async (bin, args, opts) => {
    assert.equal(bin, python);
    assert.ok(!JSON.stringify(args).includes(result.token));
    return { stdout: execFileSync(bin, args, { ...opts, encoding: 'utf8' }) };
  });
  const first = await configure(result, { action: 'create' }, options);
  assert.ok(first.installed, first.warning);
  const { server, launch } = first.setup.codex;
  assert.deepEqual(launch, { command: options.exe, args: [options.helper, id, base], env: { ELECTRON_RUN_AS_NODE: '1' } });
  const file = path.join(base, '.codex', 'config.toml');
  const contents = fs.readFileSync(file, 'utf8');
  assert.ok(!JSON.stringify(first).includes(result.token) && !contents.includes(result.token));
  const parsed = execFileSync(python, ['-ISB', '-c',
    'import tomllib,json,sys; print(json.dumps(tomllib.load(open(sys.argv[1], "rb"))))', file]);
  assert.deepEqual(JSON.parse(parsed), { mcp_servers: { [server]: launch } });

  const retry = () => configure({ connections: result.connections }, { action: 'register', id }, options);
  assert.ok((await retry()).installed);
  assert.equal(fs.readFileSync(file, 'utf8'), contents);
  env.CODEX_HOME = path.join(base, 'custom profile');
  fs.mkdirSync(env.CODEX_HOME);
  const custom = path.join(env.CODEX_HOME, 'config.toml');
  const before = '# keep this comment\r\n[mcp_servers.other]\r\ncommand = "other"';
  fs.writeFileSync(custom, before);
  assert.ok((await retry()).installed);
  assert.equal(fs.readFileSync(custom, 'utf8'), before + '\r\n\r\n' + contents);
  for (const existing of ['[broken', 'mcp_servers = {}', '[mcp_servers."' + server + '"]\ncommand = "private"']) {
    fs.writeFileSync(custom, existing);
    const failed = await retry();
    assert.ok(failed.warning && !failed.installed && !failed.missing);
    assert.deepEqual(failed.setup.codex, first.setup.codex);
    assert.equal(failed.setup.command, undefined);
    assert.doesNotMatch(failed.warning, /private|test-only|Traceback/);
    assert.equal(fs.readFileSync(custom, 'utf8'), existing);
  }
  assert.equal(fs.readFileSync(file, 'utf8'), contents);
  assert.equal(readKey(base, id, options.storage), result.token);
});

// Reads the stored entries back through the central directory, as unzip does.
function unzip(file) {
  const buf = fs.readFileSync(file);
  const end = buf.length - 22;
  assert.equal(buf.readUInt32LE(end), 0x06054b50);
  const files = {};
  let at = buf.readUInt32LE(end + 16);
  for (let i = 0; i < buf.readUInt16LE(end + 10); i++) {
    assert.equal(buf.readUInt32LE(at), 0x02014b50);
    const [crc, size, nameLength, start] = [buf.readUInt32LE(at + 16), buf.readUInt32LE(at + 24), buf.readUInt16LE(at + 28), buf.readUInt32LE(at + 42)];
    const name = buf.toString('utf8', at + 46, at + 46 + nameLength);
    assert.equal(buf.readUInt32LE(start), 0x04034b50);
    const data = buf.subarray(start + 30 + nameLength, start + 30 + nameLength + size);
    assert.equal(zlib.crc32(data), crc);
    files[name] = data;
    at += 46 + nameLength;
  }
  return files;
}

test('Claude Desktop gets an extension without the key, which can be reopened, shown and revoked', async t => {
  const { base, id, opened, options, result } = fixture(t);
  options.register = install;
  result.connections[0].client = 'claudeDesktop';
  const complete = await configure(result, { action: 'create' }, options);
  assert.ok(complete.installed);
  const [file] = opened;
  const files = unzip(file);
  const manifest = JSON.parse(files['manifest.json']);
  const { launch } = registration('claudeDesktop', id, options);
  assert.deepEqual(manifest.server.mcp_config, launch);
  assert.ok(files[manifest.icon].length && files[manifest.server.entry_point].length);
  assert.ok(!fs.readFileSync(file).includes(result.token));
  const { token, ...state } = result;
  assert.ok((await configure(state, { action: 'register', id }, options)).installed);
  await configure(state, { action: 'reveal', id }, options);
  assert.deepEqual(opened, [file, file, 'show ' + file]);
  options.shell.openPath = async () => 'no application';
  const missing = await configure(state, { action: 'register', id }, options);
  assert.ok(missing.missing && !missing.installed);
  await configure({ connections: [] }, { action: 'revoke', id }, options);
  assert.ok(!fs.existsSync(file));
  assert.ok((await configure({ connections: [] }, { action: 'register', id }, options)).error);
  assert.ok((await configure(state, { action: 'register', id }, options)).error, 'the key is gone');
});

test('a missing CLI is reported as missing, and trying again finds a new install', async t => {
  const { base, id, options, result } = fixture(t);
  result.connections[0].client = 'claudeCode';
  const env = { PATH: path.join(base, 'empty') };
  const ran = [];
  const execute = async (bin, args) => { ran.push([bin, args[1]]); };
  // This computer may have a real CLI in the fixed folders, so use a made-up name.
  options.register = (setup, context) => install({ ...setup, cli: 'byh-test-cli' }, context, env, execute);
  const first = await configure(result, { action: 'create' }, options);
  assert.equal(first.missing, true);
  assert.equal(first.warning, undefined);
  assert.equal(first.token, undefined);
  const bin = path.join(base, '.local', 'bin', 'byh-test-cli' + (process.platform === 'win32' ? '.exe' : ''));
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, '');
  const { token, ...state } = result;
  const second = await configure(state, { action: 'register', id }, options);
  assert.ok(second.installed && !second.missing);
  assert.deepEqual(ran, [[bin, 'remove'], [bin, 'add']]);
});

test('a CLI that fails shows its own error, and an npm shim is not called missing', async t => {
  const { base, options, result } = fixture(t);
  result.connections[0].client = 'claudeCode';
  options.register = async () => { throw Object.assign(new Error('Command failed: secret args'), { stderr: 'Config is locked\n' }); };
  const failed = await configure(result, { action: 'create' }, options);
  assert.match(failed.warning, /Config is locked/);
  assert.doesNotMatch(failed.warning, /secret args/);
  assert.ok(!failed.missing && failed.setup.command);
  fs.writeFileSync(path.join(base, 'claude.cmd'), '');
  assert.throws(() => findCli('claude', base, { PATH: base }, 'win32'), err => !err.missing && /npm/.test(err.reason));
  assert.throws(() => findCli('codex', base, { PATH: base }, 'win32'), err => err.missing);
});

test('the desktop bridge accepts only the main window and its own top-level page', () => {
  const origin = 'http://127.0.0.1:1776/';
  const mainFrame = { url: origin };
  const sender = { mainFrame };
  const window = { webContents: sender, isDestroyed: () => false };
  const event = { sender, senderFrame: mainFrame };
  assert.ok(trustedWindow(event, window, origin));
  assert.equal(trustedWindow({ ...event, sender: {} }, window, origin), false);
  assert.equal(trustedWindow({ ...event, senderFrame: { url: origin } }, window, origin), false);
  mainFrame.url = 'http://127.0.0.1:17761/';
  assert.equal(trustedWindow(event, window, origin), false);
});

test('the Windows helper answers over stdio and rereads the key only after a change', async t => {
  const { base, id } = fixture(t);
  const helper = path.join(__dirname, '../../../mcp/byh-desktop.mjs');
  // No app owns this folder, so the reply is an error. It must still arrive.
  const out = execFileSync(process.execPath, [helper, id, base], { input: '{"jsonrpc":"2.0","id":7,"method":"ping"}\n', encoding: 'utf8' });
  assert.equal(JSON.parse(out).id, 7);
  const { keyReader } = await import(pathToFileURL(helper).href);
  const file = path.join(base, 'agent-keys', id);
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, 'x');
  let asked = 0;
  const read = keyReader(base, id, async () => 'key ' + ++asked);
  assert.deepEqual([await read(), await read()], ['key 1', 'key 1']);
  fs.utimesSync(file, 1, 1);
  assert.equal(await read(), 'key 2');
  fs.rmSync(file);
  await assert.rejects(read());
});
