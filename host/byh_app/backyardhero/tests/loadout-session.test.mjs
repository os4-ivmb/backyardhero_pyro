import assert from "node:assert/strict";
import test from "node:test";
import { buildLoadout, checklist } from "../src/util/loadout.js";
import { createSessionService, readCloudReply } from "../src/util/loadoutSession/server.js";
import { age, remaining } from "../src/util/loadoutSession/client.js";

const owner = { owner: "account", origin: "https://cloud.example.org" };
const plan = buildLoadout({ items: [
  { type: "COMET", name: "Star", zone: "RX2", target: 7 },
  { type: "RACK_SHELLS", rackId: "east", rackCells: ["0_0"], zone: "RX2", target: 4 },
] }, [{ id: "east", name: "East", x_rows: 1, y_rows: 1, cells: { "0_0": { shellId: "kit", shellNumber: 3 } } }]);
const create = {
  action: "create", name: "Practice", hours: 1, maxHelpers: 2, password: "skyblue",
  plan: { ...plan, audio: "private", inventory: plan.inventory.map(row => ({ ...row, image: "private" })) },
  checked: ["i0"],
};
const join = { action: "join", name: "Pat", password: create.password };

test("the local proxy distinguishes a missing builder deployment from connection and account errors", async () => {
  const html = "<html>Not found</html>";
  await assert.rejects(readCloudReply(new Response(html, { status: 404 })),
    { status: 404, message: /Deploy the updated cloud builder/ });
  await assert.rejects(readCloudReply(new Response(html, { status: 503 })),
    { status: 502, message: /HTTP 503/ });
  const error = { error: "Sign in to the Contributor Hub." };
  assert.deepEqual(await readCloudReply(Response.json(error, { status: 401 })), error);
});

test("only a signed-in owner can create, inspect, pull or close a session", async () => {
  const run = createSessionService();
  await assert.rejects(run(create), { status: 401 });
  for (const invalid of [{ maxHelpers: 0 }, { maxHelpers: 51 }, { hours: 0.5 }, { hours: 25 }, { password: "   " },
    { checked: ["i999"] }, { plan: { ...plan, kits: [] } }]) {
    await assert.rejects(run({ ...create, ...invalid }, owner), { status: 400 });
  }
  const room = await run(create, owner);
  const { id } = room;
  assert.equal(room.link, owner.origin + "/builder/helpers/" + id);
  assert.match(room.qr, /^data:image\/png;base64,iVBOR/);
  assert.ok(Math.abs(room.expiresAt - room.now - 3600000) < 1000);
  assert.equal(room.helpers, 0);
  for (const action of ["status", "refresh", "close"]) {
    await assert.rejects(run({ action, id }), { status: 401 });
    await assert.rejects(run({ action, id }, { owner: "other" }), { status: 403 });
  }
  await assert.rejects(run({ ...join, id, password: "bad" }), { status: 401 });
  await assert.rejects(run({ ...join, id, name: " " }), { status: 400 });
  await assert.rejects(run({ action: "resume", id }), { status: 401 });
  const guest = await run({ ...join, id });
  assert.deepEqual(checklist(guest.plan), checklist(plan));
  assert.equal(guest.checks.i0.name, "Host");
  assert.doesNotMatch(JSON.stringify(guest), /private|skyblue|account|password/);
  await run({ action: "close", id }, owner);
});

test("long polls wake on checks, undos and closure, with server-side attribution and consistent owner pulls", async () => {
  const run = createSessionService();
  const { id } = await run(create, owner);
  const pat = await run({ ...join, id });
  const sam = await run({ ...join, id, name: "Sam" });
  const sync = { action: "sync", id, token: sam.token };
  const check = { action: "check", id, key: "c0/0", done: true, token: pat.token, name: "Spoofed" };
  const waiting = run({ ...sync, version: sam.version });
  const result = await run(check);
  assert.deepEqual(await waiting, result);
  assert.equal(result.checks[check.key].name, "Pat");
  assert.equal(typeof result.checks[check.key].at, "number");
  assert.deepEqual(await run({ ...check, token: sam.token }), result);
  await assert.rejects(run({ ...check, key: "invalid" }), { status: 400 });
  await assert.rejects(run({ ...check, token: "bad" }), { status: 401 });
  const marks = checklist(plan).stages.flat();
  await Promise.all(marks.map(key => run({ ...check, key })));
  const refresh = () => run({ id, action: "refresh" }, owner);
  assert.deepEqual(new Set((await refresh()).checked), new Set(marks));
  const undo = await run({ ...check, done: false, token: sam.token });
  assert.ok(!(await refresh()).checked.includes(check.key));
  assert.equal(undo.checks[check.key], undefined);
  const finished = assert.rejects(run({ ...sync, version: undo.version }), { status: 410 });
  await run({ id, action: "close" }, owner);
  await finished;
  await assert.rejects(run(check), { status: 410 });
  await assert.rejects(run({ ...join, id }), { status: 410 });
});

test("concurrent joins respect capacity, reloading keeps a seat, abandoned seats and rooms expire", async t => {
  const run = createSessionService();
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const { id } = await run({ ...create, maxHelpers: 1 }, owner);
  const results = await Promise.allSettled(["Alex", "Mel"].map(name => run({ ...join, id, name })));
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(results.find(r => r.status === "rejected").reason.status, 409);
  const { token } = results.find(r => r.status === "fulfilled").value;
  assert.equal((await run({ action: "resume", id, token })).helpers, 1);
  const status = () => run({ action: "status", id }, owner);
  assert.equal((await status()).helpers, 1);
  now += 61000;
  assert.equal((await status()).helpers, 0);
  await assert.rejects(run({ action: "resume", id, token }), { status: 401 });
  const replacement = await run({ ...join, id });
  await run({ action: "leave", id, token: replacement.token });
  assert.equal((await status()).helpers, 0);
  now += 3600000;
  await assert.rejects(status(), { status: 410 });
});

test("duration and attribution use seconds, minutes and hours", () => {
  assert.equal(age(59000), "59s ago");
  assert.equal(age(61000), "1m ago");
  assert.equal(remaining(3601000), "1h 1m left");
  assert.equal(remaining(500), "1m left");
});

test("a helper token stays in one session and a second view does not poll in a loop", async () => {
  const run = createSessionService();
  const { id } = await run(create, owner);
  const other = await run(create, owner);
  const { token, version } = await run({ ...join, id });
  await assert.rejects(run({ action: "sync", token, id: other.id }), { status: 401 });
  await assert.rejects(run({ ...join, id, name: " pat " }), { status: 409 });
  const sync = { action: "sync", id, version, token };
  const views = [run(sync), run(sync)];
  await new Promise(resolve => setImmediate(resolve));
  const result = await run({ action: "check", id, token, key: "r0/0_0", done: true });
  assert.deepEqual(await Promise.all(views), [result, result]);
  const pending = assert.rejects(run({ ...sync, version: result.version }), { status: 401 });
  await run({ action: "leave", id, token });
  await pending;
  await run({ action: "close", id }, owner);
  await run({ action: "close", id: other.id }, owner);
});

test("password attempts are limited and a closed session cannot admit an in-flight join", async t => {
  const run = createSessionService();
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const { id } = await run(create, owner);
  for (let i = 0; i < 15; i++) await assert.rejects(run({ ...join, id, password: "bad" }), { status: 401 });
  await assert.rejects(run({ ...join, id }), { status: 429 });
  now += 61000;
  const late = assert.rejects(run({ ...join, id }), { status: 410 });
  await run({ action: "close", id }, owner);
  await late;
});

test("helpers can check off a light's address", async () => {
  const run = createSessionService();
  const type = { id: "a/b", manufacturer: "A", model: "B", mode: { name: "1", channels: [{}], groups: [] } };
  const dmx = buildLoadout({ items: [], showReceivers: [{ id: "RX9", kind: "dmx", fixtures: [{ id: "f1", name: "Par", address: 5, type }] }] });
  const room = await run({ ...create, plan: dmx, checked: ["d0/0"] }, owner);
  const guest = await run({ ...join, id: room.id });
  assert.equal(guest.plan.receivers[0].lights[0].address, 5);
  assert.equal(guest.checks["d0/0"].name, "Host");
  await run({ action: "close", id: room.id }, owner);
});

test("helpers can check off a control cue", async () => {
  const run = createSessionService();
  const control = { type: "CONTROL", name: "Fog relay", zone: "RX2", startTime: 1, duration: 2, control: { cue: 3, mode: "sustained" } };
  const room = await run({ ...create, plan: buildLoadout({ items: [control] }), checked: [] }, owner);
  const guest = await run({ ...join, id: room.id });
  assert.deepEqual(guest.plan.receivers[0].cues[0].items.map(i => i.name), ["Fog relay"]);
  assert.ok((await run({ action: "check", id: room.id, key: "c0/0", done: true, token: guest.token })).checks["c0/0"]);
  await run({ action: "close", id: room.id }, owner);
});
