const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { compileFunction } = require('node:vm');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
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
  const root = "/Apps/Bob's Backyard Hero/resources";
  const options = { base, app: { isPackaged: true, getPath: () => base }, storage,
    resources: { root, python: path.join(root, 'python', 'python.exe'), mcpHelper: path.join(root, 'launcher', 'agent_launch.py') },
    exe: "/Apps/Bob's Backyard Hero",
    register: async definition => calls.push(definition) };
  const result = { id, token: 'test-only', connections: [{ id, client: 'codex' }] };
  return { base, id, storage, calls, options, result };
}

test('BHAR-26: background invocations never start the desktop or focus a running copy', async () => {
  const exe = 'C:\\Apps\\Backyard Hero\\Backyard Hero.exe';
  const id = randomUUID();
  const base = 'C:\\Users\\Test User\\AppData\\Roaming\\Backyard Hero';
  const script = 'C:\\Apps\\Backyard Hero\\resources\\mcp\\byh-desktop.mjs';
  // Exercise the real entry point up to app.whenReady, without Electron,
  // services, windows or a real single-instance lock.
  const main = compileFunction(fs.readFileSync(require.resolve('../../../desktop/src/main'), 'utf8'), ['require', 'process']);
  const calls = [];
  function start(args) {
    const app = Object.assign(new EventEmitter(), {
      getVersion: () => 'test',
      requestSingleInstanceLock() { calls.push('lock'); return true; },
      whenReady() { calls.push('start'); return new Promise(() => {}); },
      isReady() { calls.push('focus'); return false; },
      exit(code) { calls.push(code); },
    });
    const load = name => {
      if (name === 'electron') return { app };
      if (name === 'fs') return { writeSync() { throw Error('pipe closed'); } };
      if (name === './log') return { patchConsole() {}, logger: { info() {}, warn() {} } };
      if (name === './agentHelper') return {
        run: async value => calls.push(['serve', value]), printKey: async value => calls.push(['key', value]),
      };
      if (name === './version') return require('../../../desktop/src/version');
      return name.startsWith('.') ? {} : require(name);
    };
    main(load, { platform: 'win32', env: {}, argv: [exe, ...args], on() {} });
    return app;
  }
  const background = [
    [script, id, base], [script], [script.toUpperCase(), id, base], ['"' + script + '" ' + id],
    ['C:/Apps/Backyard Hero/resources/mcp/byh-mcp.mjs'], ['-ISB', 'agent_launch.py', id, base],
    ['--byh-mcp=' + id], ['next_launch.js', 'server.js'],
  ];
  for (const args of background) {
    start(args);
    assert.deepEqual(calls.splice(0), [1]);
  }
  start(['--byh-mcp', id]);
  start(['--byh-mcp-key', id]);
  await Promise.resolve();
  assert.deepEqual(calls.splice(0), [['serve', id], ['key', id], 0, 0]);

  const primary = start([]);
  assert.deepEqual(calls.splice(0), ['lock', 'start']);
  for (const args of [...background, ['--byh-mcp', id], ['--byh-mcp-key', id]]) {
    primary.emit('second-instance', {}, [exe, '--original-process-start-time=123', ...args]);
  }
  assert.deepEqual(calls, []);
  primary.emit('second-instance', {}, [exe]);
  primary.emit('second-instance', {}, [exe, '--updated']);
  assert.deepEqual(calls, ['focus', 'focus']);
});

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
    // The client must never need to put the Windows GUI in Node mode.
    const win = registration(client, id, options, 'win32');
    const command = options.resources.python;
    const args = ['-ISB', path.join(options.resources.root, 'launcher', 'agent_launch.py'), id, options.base];
    if (client === 'codex') {
      assert.equal(win.command, undefined);
      assert.deepEqual(win.codex.launch, { command, args });
      continue;
    }
    assert.ok(win.command.includes("Bob''s"));
    assert.deepEqual(win.args.slice(-5), [command, ...args]);
    assert.ok(!win.args.includes('--env'));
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

function findPython() {
  for (const bin of ['python3', 'python', 'python3.12', 'python3.13', 'python3.11']) {
    try {
      return execFileSync(bin, ['-ISB', '-c', 'import sys, tomllib; print(sys.executable)'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch { /* Try a Python with tomllib, as shipped in the desktop app. */ }
  }
}

test('Windows paired clients use the bundled launcher even without client environment settings', t => {
  const { base, id, options } = fixture(t);
  const python = findPython();
  if (!python) return t.skip('requires Python 3.11+');
  const installDir = path.join(base, "Renée O'Neil", 'Backyard Hero');
  const root = path.join(installDir, 'resources');
  fs.mkdirSync(path.join(root, 'launcher'), { recursive: true });
  fs.copyFileSync(path.resolve(__dirname, '../../../desktop/launcher/agent_launch.py'),
    path.join(root, 'launcher', 'agent_launch.py'));
  // A stand-in for Electron verifies its mode and the inherited stdio pipes.
  fs.copyFileSync(process.execPath, path.join(installDir, 'Backyard Hero.exe'), fs.constants.COPYFILE_FICLONE);
  fs.mkdirSync(path.join(root, 'mcp'));
  fs.writeFileSync(path.join(root, 'mcp', 'byh-desktop.mjs'), `
    if (process.env.ELECTRON_RUN_AS_NODE !== '1') process.exit(1);
    for await (const line of process.stdin) process.stdout.write(JSON.stringify([line.toString(), ...process.argv.slice(2)]));
  `);
  fs.writeFileSync(path.join(root, 'mcp', 'byh-mcp.mjs'), 'console.log(process.env.ELECTRON_RUN_AS_NODE, process.env.BYH_URL)');
  options.resources = { python, root, mcpHelper: path.join(root, 'launcher', 'agent_launch.py') };
  const { launch } = registration('codex', id, options, 'win32').codex;
  for (const client of ['claudeDesktop', 'gemini']) {
    assert.deepEqual(registration(client, id, options, 'win32').launch, launch);
  }
  const { ELECTRON_RUN_AS_NODE, ...env } = process.env;
  const opts = { env, input: 'ping', encoding: 'utf8', timeout: 10000 };
  const out = execFileSync(launch.command, launch.args, opts);
  assert.deepEqual(JSON.parse(out), ['ping', id, base]);
  env.BYH_URL = 'http://127.0.0.1:1777';
  const manual = execFileSync(launch.command, [...launch.args.slice(0, 2), '--manual'], opts);
  assert.equal(manual.trim(), '1 ' + env.BYH_URL);
});

test('Windows Codex registers without a CLI and preserves existing settings on retry or failure', async t => {
  const { base, id, options, result } = fixture(t);
  const python = findPython();
  if (!python) return t.skip('requires Python 3.11+');
  const env = { ...process.env, PATH: '', CODEX_HOME: '' };
  options.platform = 'win32';
  const installDir = path.join(base, "Renée O'Neil", 'Backyard Hero');
  const root = path.join(installDir, 'resources');
  fs.mkdirSync(path.join(root, 'launcher'), { recursive: true });
  fs.copyFileSync(path.resolve(__dirname, '../../../desktop/launcher/register_codex.py'),
    path.join(root, 'launcher', 'register_codex.py'));
  options.resources = { python, root, mcpHelper: path.join(root, 'launcher', 'agent_launch.py') };
  options.register = (setup, context) => install(setup, context, env, async (bin, args, opts) => {
    assert.equal(bin, python);
    assert.ok(!JSON.stringify(args).includes(result.token));
    return { stdout: execFileSync(bin, args, { ...opts, encoding: 'utf8' }) };
  });
  const first = await configure(result, { action: 'create' }, options);
  assert.ok(first.installed, first.warning);
  const { server, launch } = first.setup.codex;
  assert.deepEqual(launch, { command: python, args: ['-ISB', path.join(root, 'launcher', 'agent_launch.py'), id, base] });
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
  const legacy = [
    '[mcp_servers.' + server + ']',
    'command = ' + JSON.stringify(path.join(installDir, 'Backyard Hero.exe')),
    'args = [' + [path.join(root, 'mcp', 'byh-desktop.mjs'), id, base].map(v => JSON.stringify(v)).join(', ') + ']',
    '[mcp_servers.' + server + '.env]', '"ELECTRON_RUN_AS_NODE" = "1"', '',
  ].join('\r\n');
  const prefix = '\uFEFF' + before + '\r\n\r\n';
  const suffix = '\r\n# keep this too\r\n[other]\r\nflag = true\r\n';
  fs.writeFileSync(custom, prefix + legacy + suffix);
  assert.ok((await retry()).installed);
  assert.equal(fs.readFileSync(custom, 'utf8'), prefix + contents + suffix);
  for (const existing of ['[broken', 'mcp_servers = {}', '[mcp_servers."' + server + '"]\ncommand = "private"',
    legacy.replace(id, randomUUID()), legacy + 'CUSTOM = "keep"', legacy.replace('args =', '# keep\r\nargs =')]) {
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

test('Claude Desktop setup edits every settings file in use and keeps the rest of it', async t => {
  const { base, id, options, result } = fixture(t);
  const local = path.join(base, 'Local');
  const store = path.join(local, 'Packages', 'Claude_pzs8sxrjxfjjc', 'LocalCache', 'Roaming', 'Claude');
  const moved = path.join(local, 'Claude-Data', 'claude_pzs8sxrjxfjjc');
  const roaming = path.join(base, 'Claude');
  const file = dir => path.join(dir, 'claude_desktop_config.json');
  const read = dir => JSON.parse(fs.readFileSync(file(dir)));
  for (const dir of [store, moved, roaming]) fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(base, 'agent-extensions'));
  Object.assign(options, { register: install, platform: 'win32', env: { LOCALAPPDATA: local } });
  result.connections[0].client = 'claudeDesktop';
  const { token, ...state } = result;

  const missing = await configure(result, { action: 'create' }, options);
  assert.ok(missing.missing && !missing.installed, 'folders without a settings file are not in use');
  assert.ok(!fs.existsSync(file(roaming)));
  assert.ok(!fs.existsSync(path.join(base, 'agent-extensions')));

  const other = { command: 'keep' };
  fs.writeFileSync(file(store), '\uFEFF' + JSON.stringify({ theme: 'dark', mcpServers: { other } }));
  fs.writeFileSync(file(moved), '');
  const again = () => configure(state, { action: 'register', id }, options);
  assert.ok((await again()).installed);
  const { server, launch } = registration('claudeDesktop', id, options, 'win32');
  assert.deepEqual(read(store), { theme: 'dark', mcpServers: { other, [server]: launch } });
  assert.deepEqual(read(moved), { mcpServers: { [server]: launch } });
  assert.ok((await again()).installed, 'setting up twice replaces our own entry');
  assert.ok(!fs.readFileSync(file(store), 'utf8').includes(token));

  fs.writeFileSync(file(moved), '{invalid');
  fs.writeFileSync(file(store), JSON.stringify({ theme: 'dark', mcpServers: { other } }));
  const failed = await again();
  assert.match(failed.warning, /isn’t valid JSON/);
  assert.ok(failed.warning.includes(file(moved)) && failed.setup.json);
  assert.equal(fs.readFileSync(file(moved), 'utf8'), '{invalid');
  assert.deepEqual(read(store).mcpServers[server], launch, 'a damaged leftover does not block the others');

  await configure({ connections: [] }, { action: 'revoke', id }, options);
  assert.deepEqual(read(store), { theme: 'dark', mcpServers: { other } });
  assert.equal(fs.readFileSync(file(moved), 'utf8'), '{invalid');
  assert.ok((await configure({ connections: [] }, { action: 'register', id }, options)).error);
  assert.ok((await again()).error, 'the key is gone');
});

test('Gemini setup edits the Antigravity file, creates it if needed and cleans up on revoke', async t => {
  const { base, id, options, result } = fixture(t);
  const gemini = path.join(base, '.gemini');
  const file = path.join(gemini, 'config', 'mcp_config.json');
  const read = () => JSON.parse(fs.readFileSync(file));
  Object.assign(options, { register: install, env: {} });
  result.connections[0].client = 'gemini';
  const { token, ...state } = result;
  const again = () => configure(state, { action: 'register', id }, options);

  // Gemini CLI alone also has a .gemini folder.
  fs.mkdirSync(gemini);
  fs.writeFileSync(path.join(gemini, 'settings.json'), '{}');
  const missing = await configure(result, { action: 'create' }, options);
  assert.ok(missing.missing && missing.setup.json && !missing.installed);
  await configure({ connections: [] }, { action: 'revoke', id: randomUUID() }, options);
  assert.deepEqual(fs.readdirSync(gemini), ['settings.json']);

  fs.mkdirSync(path.join(gemini, 'antigravity-cli'));
  assert.ok((await again()).installed);
  for (const platform of ['darwin', 'win32']) {
    options.platform = platform;
    assert.ok((await again()).installed);
    const { server, launch } = registration('gemini', id, options, platform);
    assert.deepEqual(read(), { mcpServers: { [server]: launch } });
  }
  assert.ok(!fs.readFileSync(file, 'utf8').includes(token));

  const other = { serverUrl: 'https://example.com/mcp' };
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { other } }));
  assert.ok((await again()).installed);
  assert.equal(Object.keys(read().mcpServers).length, 2);
  await configure({ connections: [] }, { action: 'revoke', id }, options);
  assert.deepEqual(read(), { mcpServers: { other } });

  await configure(result, { action: 'create' }, options);
  fs.writeFileSync(file, '{invalid');
  assert.match((await again()).warning, /Antigravity’s settings unchanged.*isn’t valid JSON/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{invalid');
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
  assert.match(JSON.parse(out).error.message, /not open/);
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

test('the desktop helper names the step that failed and never prints the key', async t => {
  const { base, id } = fixture(t);
  const http = require('node:http');
  const { spawn } = require('node:child_process');
  let instance = 'other';
  const server = http.createServer((req, res) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ instance })); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  fs.mkdirSync(path.join(base, 'run'));
  fs.writeFileSync(path.join(base, 'run', 'agent-instance'), 'mine');
  const helper = pathToFileURL(path.join(__dirname, '../../../mcp/byh-desktop.mjs')).href;
  const key = 'byh_' + 'k'.repeat(43);
  const ask = async failing => {
    const script = `import { serveDesktop, keyReader } from ${JSON.stringify(helper)};
      serveDesktop(${JSON.stringify(base)}, ${failing}, 'http://127.0.0.1:${server.address().port}');`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script]);
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.stdin.end('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
    await new Promise(resolve => child.on('close', resolve));
    return { message: JSON.parse(out).error.message, err };
  };
  assert.match((await ask('null')).message, /Another copy/);
  instance = 'mine';
  assert.match((await ask(`keyReader(${JSON.stringify(base)}, ${JSON.stringify(id)})`)).message, /was removed/);
  const failed = await ask(`async () => { throw Object.assign(new Error('app stopped'), { code: 1, stdout: '${key}' }); }`);
  assert.match(failed.message, /could not read the key/);
  assert.match(failed.err, /app stopped.*exit 1/);
  assert.ok(!failed.err.includes(key));
});
