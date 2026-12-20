import assert from "node:assert/strict";
import test from "node:test";
import useCloudSyncStore from "../src/store/useCloudSyncStore.js";

const signedIn = { connected: true, email: "operator@example.test" };
const signedOut = { connected: false };
const { getState, getInitialState, setState } = useCloudSyncStore;

test.beforeEach(() => setState(getInitialState()));

test("host login and logout update the shared account immediately", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async (url) =>
    Response.json(url.endsWith("/login") ? signedIn : signedOut));
  const { refreshStatus, login, logout } = getState();
  await refreshStatus();
  assert.equal(getState().status.connected, false);
  await login(signedIn.email, "test-password");
  assert.deepEqual(getState().status, signedIn);
  await logout();
  assert.deepEqual(getState().status, signedOut);
  assert.deepEqual(fetch.mock.calls.map(({ arguments: [url, opts] }) => [url, opts.method || "GET"]), [
    ["/api/sync/status", "GET"],
    ["/api/sync/login", "POST"],
    ["/api/sync/logout", "POST"],
  ]);
});

test("a late status response cannot restore an account after logout", async (t) => {
  let resolveStatus;
  const status = new Promise((resolve) => { resolveStatus = resolve; });
  t.mock.method(globalThis, "fetch", async (url) =>
    url.endsWith("/status") ? status : Response.json(signedOut));
  setState({ status: signedIn });
  const refresh = getState().refreshStatus();
  await getState().logout();
  resolveStatus(Response.json(signedIn));
  await refresh;
  assert.deepEqual(getState().status, signedOut);
});

test("failed logout leaves the account connected and available for retry", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ error: "Sign-out failed." }, { status: 500 }));
  setState({ status: signedIn });
  await assert.rejects(getState().logout(), /Sign-out failed/);
  assert.deepEqual(getState().status, signedIn);
  assert.equal(getState().pending, null);
});

test("logout cannot interrupt a push started in Settings", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true }));
  setState({ status: signedIn });
  const push = getState().push();
  assert.equal(getState().pending, "push");
  await assert.rejects(getState().logout(), /busy/);
  await push;
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(getState().status, signedIn);
  assert.equal(getState().pending, null);
});

test("a status outage removes the green indicator without asking for credentials", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("Offline"); });
  setState({ status: signedIn });
  await getState().refreshStatus();
  assert.deepEqual(getState().status, { connected: false, unavailable: true, email: signedIn.email });
  fetch.mock.mockImplementation(async () => Response.json(signedIn));
  await getState().refreshStatus();
  assert.deepEqual(getState().status, signedIn);
  assert.equal(getState().statusError, null);
});

test("a rejected push immediately switches Settings and the icon to sign-in", async t => {
  const expired = { connected: false, reauth: true, email: signedIn.email };
  t.mock.method(globalThis, "fetch", async url => url.endsWith("/push")
    ? Response.json({ error: "Session expired" }, { status: 401 }) : Response.json(expired));
  setState({ status: signedIn });
  await assert.rejects(getState().push(), /expired/);
  assert.deepEqual(getState().status, expired);
});

test("a helper password failure leaves the organizer alone, an owner rejection rechecks the account", async t => {
  const { sessionRequest } = await import("../src/util/loadoutSession/client.js");
  const expired = { connected: false, reauth: true, email: signedIn.email };
  const fetch = t.mock.method(globalThis, "fetch", async url => url.endsWith("/status")
    ? Response.json(expired) : Response.json({ error: "Denied" }, { status: 401 }));
  setState({ status: signedIn });
  await assert.rejects(sessionRequest("join", {}), { status: 401 });
  assert.deepEqual(getState().status, signedIn);
  assert.equal(fetch.mock.callCount(), 1);
  await assert.rejects(sessionRequest("create", {}), { status: 401 });
  assert.deepEqual(getState().status, expired);
  assert.equal(fetch.mock.callCount(), 3);
});
