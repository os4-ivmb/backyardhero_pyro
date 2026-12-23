import test from "node:test";
import assert from "node:assert/strict";
import { changedViews, liveUpdates } from "../src/util/agent/live.js";
import { watchChanges } from "../src/util/agent/notifications.js";
import { pendingReviews } from "../src/util/agent/inbox.js";

const initial = { instance: "one", drafts: 0, reviews: 0, inventory: 0, profiles: 0, dmx: 0, shows: 0 };

test("the badge counts remaining decisions while keeping a single link per batch", () => {
  const show = { id: "43214236-1234-4010-8822-123456789abc" };
  const batch = { id: "aebea2f1-8093-4852-9850-e7f9d478cb59", count: 3, expires: 100 };
  const invalid = { id: "../invalid", count: 10 };
  const rows = pendingReviews([show, invalid], [batch, invalid, { ...batch, count: 0 }], 99);
  assert.deepEqual(rows, { drafts: [show], reviews: [batch], count: 4 });
  assert.equal(pendingReviews([], [{ ...batch, count: 1 }], 99).count, 1);
  assert.equal(pendingReviews([], [batch], 100).count, 0);
});

test("separate route bundles share a stream, including missed notifications after reconnect", async t => {
  const { notifyChanges } = await import("../src/util/agent/notifications.js?other-route");
  const versions = [];
  const stop = watchChanges(version => versions.push(version));
  t.after(stop);
  notifyChanges("drafts");
  assert.deepEqual(changedViews(versions[0], versions[1]), ["drafts"]);
  stop();
  notifyChanges("reviews", "inventory", "profiles");
  assert.equal(versions.length, 2);
  t.after(watchChanges(version => versions.push(version)));
  assert.deepEqual(changedViews(versions[1], versions[2]), ["reviews", "inventory", "profiles"]);
  assert.deepEqual(changedViews(versions[2], versions[2]), []);
  assert.deepEqual(changedViews(initial, { ...initial, instance: "new" }),
    ["drafts", "reviews", "inventory", "profiles", "dmx", "shows"]);
});

function client(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls = [];
  const actions = Object.fromEntries(Object.keys(initial).slice(1).map(key => [key, () => calls.push(key)]));
  let loaded = false;
  const updates = liveUpdates(actions, () => loaded);
  t.after(() => updates.close());
  const flush = async () => {
    t.mock.timers.tick(100);
    await Promise.resolve();
    await Promise.resolve();
    return calls.splice(0);
  };
  return { updates, actions, flush, setLoaded(value) { loaded = value; updates.request(); } };
}

test("coalesces a burst into one list refresh, skips idle reads and stops on unmount", async t => {
  const { updates, flush } = client(t);
  updates.receive(initial);
  assert.deepEqual(await flush(), ["drafts", "reviews"]);
  for (let reviews = 1; reviews <= 50; reviews++) updates.receive({ ...initial, reviews });
  assert.deepEqual(await flush(), ["reviews"]);
  assert.deepEqual(await flush(), []);
  updates.receive({ ...initial, reviews: 51 });
  updates.close();
  assert.deepEqual(await flush(), []);
});

test("an event during an in-flight read cannot be lost or overwritten", async t => {
  const { updates, actions, flush } = client(t);
  let done;
  const gate = new Promise(resolve => { done = resolve; });
  const read = actions.reviews;
  actions.reviews = () => { read(); return gate; };
  updates.receive(initial);
  assert.deepEqual(await flush(), ["drafts", "reviews"]);
  updates.receive({ ...initial, reviews: 1 });
  assert.deepEqual(await flush(), []);
  done();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(await flush(), ["reviews"]);
});

test("failed requests wait for a reconnect or focus without polling", async t => {
  const { updates, actions, flush } = client(t);
  const read = actions.drafts;
  actions.drafts = () => { read(); return false; };
  updates.receive(initial);
  assert.deepEqual(await flush(), ["drafts", "reviews"]);
  assert.deepEqual(await flush(), []);
  actions.drafts = read;
  updates.receive(initial);
  assert.deepEqual(await flush(), ["drafts"]);
  updates.request();
  assert.deepEqual(await flush(), []);
});

test("a loaded show defers library changes but keeps the review menu current", async t => {
  const { updates, setLoaded, flush } = client(t);
  updates.receive(initial);
  await flush();
  setLoaded(true);
  updates.receive({ ...initial, reviews: 1, inventory: 1, profiles: 1, shows: 1 });
  assert.deepEqual(await flush(), ["reviews"]);
  assert.deepEqual(await flush(), []);
  setLoaded(false);
  assert.deepEqual(await flush(), ["inventory", "profiles", "shows"]);
  assert.deepEqual(await flush(), []);
});
