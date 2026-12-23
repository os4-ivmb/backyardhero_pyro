const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  configure, readKey, registration, installClaudeDesktop, trustedWindow,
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
  const options = { base, app: { isPackaged: true }, storage, exe: "/Apps/Bob's Backyard Hero",
    register: async definition => calls.push(definition) };
  const result = { id, token: 'test-only', connections: [{ id, client: 'codex' }] };
  return { base, id, storage, calls, options, result };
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
    const setup = registration(client, id, options.exe, 'darwin');
    if (process.platform !== 'win32') {
      const words = execFileSync('sh', ['-c', setup.cli + '() { printf "%s\\n" "$@"; }; ' + setup.command], { encoding: 'utf8' });
      assert.deepEqual(words.trim().split('\n'), setup.args);
    }
    const expected = [options.exe, '--byh-mcp', id];
    assert.deepEqual(setup.args.slice(-3), expected);
    assert.ok(registration(client, id, options.exe, 'win32').command.includes("Bob''s"));
  }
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

test('Claude Desktop registration preserves existing settings and refuses malformed or conflicting files', t => {
  const { base, id, options } = fixture(t);
  const setup = registration('claudeDesktop', id, options.exe);
  fs.mkdirSync(path.join(base, 'Claude'));
  const file = path.join(base, 'Claude', 'claude_desktop_config.json');
  fs.writeFileSync(file, JSON.stringify({ theme: 'dark', mcpServers: { other: { command: 'keep' } } }));
  installClaudeDesktop(base, setup);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), {
    theme: 'dark', mcpServers: { other: { command: 'keep' }, [setup.server]: setup.launch },
  });
  assert.throws(() => installClaudeDesktop(base, setup));
  fs.writeFileSync(file, '{invalid');
  assert.throws(() => installClaudeDesktop(base, setup));
  assert.equal(fs.readFileSync(file, 'utf8'), '{invalid');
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
