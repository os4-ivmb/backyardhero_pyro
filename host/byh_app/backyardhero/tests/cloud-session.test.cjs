const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { transformSync } = require('next/dist/build/swc');

const email = 'operator@example.test';
const user = { id: 'operator', email };
const fresh = () => Response.json({
  access_token: 'new-access', refresh_token: 'new-refresh', token_type: 'bearer', expires_in: 3600, user,
});
const denied = (status = 401) => Response.json({ message: 'Rejected' }, { status });

// Run the real Supabase client and device account table with fake HTTP and
// an isolated in-memory DB. Load Next's server aliases without a dev server.
function fixture(t, reply, expiresIn = 3600) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const modules = { '@/util/sqldb': { getDb: () => db } };
  function load(name) {
    if (!name.startsWith('@/')) return require(name);
    if (modules[name]) return modules[name];
    const file = path.join(__dirname, '../src', name.slice(2) + '.js');
    const { code } = transformSync(fs.readFileSync(file, 'utf8'), {
      filename: file, module: { type: 'commonjs' }, jsc: { target: 'es2022' },
    });
    const exports = {};
    new Function('require', 'exports', code)(load, exports);
    return (modules[name] = exports);
  }
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push(new URL(url).pathname);
    return reply(calls.length, options);
  });
  const client = load('@/util/cloudSync/client');
  const state = load('@/util/cloudSync/state');
  const account = {
    email, url: client.getCloudConfig().url, refresh_token: 'old-refresh', access_token: 'old-access',
    expires_at: Math.floor(Date.now() / 1000) + expiresIn,
  };
  state.saveAccount(account);
  return { client, state, calls, account };
}

test('a saved token alone cannot produce a connected status, and revocation survives reload', async t => {
  const { client, state, calls } = fixture(t, n => denied(n === 1 ? 401 : 400));
  const status = await client.getStatus();
  assert.deepEqual(status, { configured: true, connected: false, reauth: true, unavailable: false, email });
  assert.equal(state.getAccount().access_token, null);
  assert.equal(state.getAccount().refresh_token, null);
  assert.deepEqual(await client.getStatus(), status);
  assert.deepEqual(calls, ['/auth/v1/user', '/auth/v1/token']);
  await assert.rejects(client.signIn(email, 'fake'), { status: 401 });
  assert.equal((await client.getStatus()).reauth, true);
  client.signOut();
  assert.equal((await client.getStatus()).reauth, false);
});

test('status verifies the access token without rotating a healthy login', async t => {
  const { client, state, calls } = fixture(t, () => Response.json(user));
  const [a, b] = await Promise.all([client.getStatus(), client.getStatus()]);
  assert.equal(a.connected, true);
  assert.deepEqual(b, a);
  assert.deepEqual(calls, ['/auth/v1/user']);
  assert.equal(state.getAccount().refresh_token, 'old-refresh');
  assert.doesNotMatch(JSON.stringify(a), /token|old-access|old-refresh/);
});

test('status, push and helper requests share a single renewal near expiry', async t => {
  const { client, state, calls } = fixture(t, fresh, 30);
  const [status, push, token] = await Promise.all([
    client.getStatus(), client.getAuthedClient(), client.withCloudAccess(async access => access),
  ]);
  assert.equal(status.connected, true);
  assert.equal(push.userId, user.id);
  assert.equal(token, 'new-access');
  assert.equal(state.getAccount().refresh_token, 'new-refresh');
  assert.deepEqual(calls, ['/auth/v1/token']);
});

test('a rejected cached access token gets one transparent retry with the new token', async t => {
  const { client, calls } = fixture(t, fresh);
  const sent = [];
  const response = await client.withCloudAccess(async token => {
    sent.push(token);
    return token === 'old-access' ? denied() : Response.json({ ok: true });
  });
  assert.equal(response.status, 200);
  assert.deepEqual(sent, ['old-access', 'new-access']);
  assert.deepEqual(calls, ['/auth/v1/token']);
});

test('failed renewal flags the account for sign-in and permits login without logout', async t => {
  const { client, state } = fixture(t, n => n === 1 ? denied(400) : n === 2 ? fresh() : Response.json(user), -1);
  await assert.rejects(client.getAuthedClient(), { status: 401 });
  assert.equal((await client.getStatus()).reauth, true);
  await client.signIn(email, 'fake');
  assert.equal((await client.getStatus()).connected, true);
  assert.equal(state.getAccount().refresh_token, 'new-refresh');
});

test('service outages and rate limits retain credentials and recover on the next check', async t => {
  const { client, state } = fixture(t, n => n === 1 ? denied(429) : Response.json(user));
  const status = await client.getStatus();
  assert.equal(status.connected, false);
  assert.equal(status.unavailable, true);
  assert.equal(status.reauth, false);
  assert.equal(state.getAccount().refresh_token, 'old-refresh');
  assert.equal((await client.getStatus()).connected, true);
});

test('failure to reach the service during renewal does not sign out the operator', async t => {
  const { client, state } = fixture(t, () => denied(500), -1);
  assert.equal((await client.getStatus()).unavailable, true);
  assert.equal(state.getAccount().refresh_token, 'old-refresh');
});

test('a late renewal cannot restore a logout or expire a replacement login', async t => {
  const { client, state, account } = fixture(t, n => n === 1 ? fresh() : denied(), -1);
  const pending = client.getAuthedClient();
  client.signOut();
  await assert.rejects(pending, { status: 409 });
  assert.equal(state.getAccount(), null);
  state.saveAccount(account);
  const retry = client.getAuthedClient();
  state.saveAccount({ ...account, refresh_token: 'replacement' });
  await assert.rejects(retry, { status: 409 });
  assert.equal(state.getAccount().refresh_token, 'replacement');
});

test('a second rejection ends retries and changes the icon state to reauthentication', async t => {
  const { client, calls, state } = fixture(t, fresh);
  const send = t.mock.fn(async () => denied());
  await assert.rejects(client.withCloudAccess(send), { status: 401 });
  assert.equal(send.mock.callCount(), 2);
  assert.equal(state.getAccount().refresh_token, null);
  assert.equal((await client.getStatus()).reauth, true);
  assert.deepEqual(calls, ['/auth/v1/token']);
});

test('a forbidden room or a service failure does not affect the cloud login or retry writes', async t => {
  const { client, calls, state } = fixture(t, fresh);
  for (const status of [403, 503]) {
    const send = t.mock.fn(async () => denied(status));
    assert.equal((await client.withCloudAccess(send)).status, status);
    assert.equal(send.mock.callCount(), 1);
  }
  assert.equal(state.getAccount().refresh_token, 'old-refresh');
  assert.deepEqual(calls, []);
});
