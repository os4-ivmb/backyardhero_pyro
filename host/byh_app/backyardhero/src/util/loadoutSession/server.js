// One Next server runs the cloud builder. Rooms live only in that process.
// All operations that change a seat or a check run synchronously after auth.
import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import QRCode from "qrcode";
import { z } from "zod";
import { checklist } from "../loadout.js";

const derive = promisify(scrypt);
const secret = () => randomBytes(24).toString("base64url");
const seatLifetime = 60_000;
const label = z.string().max(512);
const detail = z.string().max(16384).nullish();
const color = z.string().regex(/^#[a-f0-9]{6}$/i).nullish();
const count = z.int().positive();
const item = z.object({ name: label, detail, qty: count });
const pos = z.string().regex(/^(0|[1-9]\d{0,2})_(0|[1-9]\d{0,2})$/);
const number = z.int().nullish();

// Strip extra fields at every level. Helpers never receive the source show,
// local media paths, hardware configuration, or the owner's account details.
const creation = z.object({
  name: label,
  password: z.string().min(6).max(128).refine(value => value.trim().length >= 6),
  maxHelpers: count.max(50),
  hours: count.max(24),
  checked: z.array(z.string().max(64)).max(10000),
  plan: z.object({
    inventory: z.array(item),
    warnings: z.array(label),
    kits: z.array(z.object({
      id: label, name: label, color,
      shells: z.array(z.object({ number, description: detail, qty: count })),
    })),
    racks: z.array(z.object({
      name: label, cols: count.max(256), rows: count.max(256),
      cells: z.array(z.object({ pos, kit: label, number })),
      links: z.array(z.object({
        title: label, length: label.nullish(), color, zone: label.nullish(), target: count.nullish(),
        positions: z.array(pos),
      })),
    })),
    receivers: z.array(z.object({
      id: label, label: label.nullish(), slots: z.int().nullish(),
      cues: z.array(z.object({ target: count, items: z.array(item) })),
      // Hosts from before DMX receivers do not send it.
      lights: z.array(z.object({ name: label, detail, address: count.max(512) })).optional(),
    })),
  }),
});

export class SessionError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Older cloud builds return the Next.js HTML 404 page. Keep that distinct
// from a failed connection and never forward proxy HTML to the client.
export async function readCloudReply(response) {
  if (response.status === 404) {
    throw new SessionError(404, "Helper sessions are unavailable on this cloud builder (HTTP 404). Deploy the updated cloud builder.");
  }
  try {
    return await response.json();
  } catch {
    throw new SessionError(502, `Unexpected reply from the cloud builder (HTTP ${response.status}).`);
  }
}

function requireValid(condition, message = "Invalid loadout session request.") {
  if (!condition) throw new SessionError(400, message);
}

function validatePlan({ plan, checked }) {
  const kits = new Set(plan.kits.map(kit => kit.id));
  requireValid(kits.size === plan.kits.length);
  for (const rack of plan.racks) {
    const cells = new Set();
    for (const cell of rack.cells) {
      const [x, y] = cell.pos.split("_").map(Number);
      requireValid(kits.has(cell.kit) && x < rack.cols && y < rack.rows && !cells.has(cell.pos));
      cells.add(cell.pos);
    }
    requireValid(rack.links.every(link => link.positions.length && link.positions.every(p => cells.has(p))));
  }
  const keys = new Set(checklist(plan).stages.flat());
  requireValid(keys.size > 0 && keys.size <= 10000, "Share a loadout with 1–10,000 tasks.");
  requireValid(checked.every(key => keys.has(key)));
  return keys;
}

function status(room) {
  return {
    id: room.id, now: Date.now(), expiresAt: room.expiresAt,
    maxHelpers: room.maxHelpers, helpers: room.seats.size, version: room.version,
  };
}

function snapshot(room) {
  return { ...status(room), checks: Object.fromEntries(room.checks) };
}

function changed(room) {
  room.version++;
  for (const seat of room.seats.values()) for (const wake of seat.polls) wake();
}

function prune(room) {
  for (const [token, seat] of room.seats) {
    if (seat.until <= Date.now()) {
      room.seats.delete(token);
      for (const wake of seat.polls) wake();
      changed(room);
    }
  }
}

// A bounded long poll wakes immediately on a change. The timeout doubles
// as a heartbeat so disappearing phones release their seats automatically.
function wait(seat, signal) {
  // A duplicated tab may carry the original sessionStorage token. Let
  // both polls wait instead of making them continuously wake one another.
  if (seat.polls.size >= 3) throw new SessionError(429, "Too many open views.");
  return new Promise(resolve => {
    const timer = setTimeout(wake, 20000);
    function wake() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", wake);
      seat.polls.delete(wake);
      resolve();
    }
    seat.polls.add(wake);
    signal?.addEventListener("abort", wake, { once: true });
    if (signal?.aborted) wake();
  });
}

export const ownerActions = ["create", "status", "refresh", "close"];

export function createSessionService() {
  const rooms = new Map();
  let deriving = 0;
  async function passwordHash(password, salt) {
    if (deriving >= 16) throw new SessionError(429, "Please retry in a few seconds.");
    deriving++;
    try {
      return await derive(password, salt, 32);
    } finally {
      deriving--;
    }
  }

  function remove(room) {
    rooms.delete(room.id);
    clearTimeout(room.timer);
    changed(room);
  }

  function live(id) {
    const room = rooms.get(id);
    if (room && room.expiresAt > Date.now()) {
      prune(room);
      return room;
    }
    if (room) remove(room);
    throw new SessionError(410, "This helper session has ended.");
  }

  async function create(body, owner, origin) {
    const input = creation.safeParse(body);
    requireValid(input.success, "Check the loadout, password, helper limit and duration.");
    const { name, password, maxHelpers, hours, plan, checked } = input.data;
    const keys = validatePlan(input.data);
    const id = secret();
    const link = new URL("/builder/helpers/" + id, origin).href;
    const hash = await passwordHash(password, id);
    const qr = await QRCode.toDataURL(link, { width: 360, margin: 4 });
    if (rooms.size >= 100 || [...rooms.values()].filter(r => r.owner === owner).length >= 5) {
      throw new SessionError(429, "Too many active sessions. Close one or try again later.");
    }
    const now = Date.now();
    const duration = hours * 3600000;
    const room = {
      id, owner, name, plan, keys, hash, maxHelpers, expiresAt: now + duration,
      invite: { link, qr }, seats: new Map(), version: 1, attempts: [],
      checks: new Map(checked.map(key => [key, { name: "Host", at: now }])),
    };
    rooms.set(id, room);
    room.timer = setTimeout(() => remove(room), duration);
    room.timer.unref();
    return { ...status(room), ...room.invite };
  }

  async function join(room, body) {
    const name = typeof body.name === "string" && body.name.trim();
    requireValid(name && name.length <= 48 && !/[\x00-\x1f]/.test(name) && name.toLowerCase() !== "host",
      "Enter a helper name other than Host (up to 48 characters).");
    requireValid(typeof body.password === "string" && body.password.length <= 128);
    room.attempts = room.attempts.filter(at => at > Date.now() - 60000);
    if (room.attempts.length >= 15) throw new SessionError(429, "Too many attempts. Wait a minute and try again.");
    const matches = timingSafeEqual(await passwordHash(body.password, room.id), room.hash);
    if (!matches) {
      room.attempts.push(Date.now());
      throw new SessionError(401, "Incorrect session password.");
    }
    live(room.id); // May have closed, filled up or expired during verification.
    if (room.seats.size >= room.maxHelpers) throw new SessionError(409, "Session full. Try again when a helper leaves.");
    if ([...room.seats.values()].some(s => s.name.toLowerCase() === name.toLowerCase())) {
      throw new SessionError(409, "That name is in use. Add a last initial or choose another name.");
    }
    const token = secret();
    room.seats.set(token, { name, until: Date.now() + seatLifetime, polls: new Set() });
    changed(room);
    return { ...snapshot(room), token, helper: name, name: room.name, plan: room.plan };
  }

  function member(room, token) {
    const seat = room.seats.get(token);
    if (!seat) throw new SessionError(401, "Your place was released. Join again to continue.");
    seat.until = Date.now() + seatLifetime;
    return seat;
  }

  return async function handle(body, { owner, origin, signal } = {}) {
    const { action, id, token } = body;
    if (ownerActions.includes(action) && !owner) throw new SessionError(401, "Sign in to the Contributor Hub.");
    if (action === "create") return create(body, owner, origin);
    const room = live(id);
    if (ownerActions.includes(action)) {
      if (owner !== room.owner) throw new SessionError(403, "Only the session owner can do that.");
      if (action === "status") return { ...status(room), ...(body.invite && room.invite) };
      if (action === "close") {
        remove(room);
        return status(room);
      }
      return { ...status(room), checked: [...room.checks.keys()] };
    }
    if (action === "join") return join(room, body);
    const seat = member(room, token);
    if (action === "leave") {
      room.seats.delete(token);
      for (const wake of seat.polls) wake();
      changed(room);
      return {};
    }
    if (action === "resume") return { ...snapshot(room), token, helper: seat.name, name: room.name, plan: room.plan };
    if (action === "sync") {
      if (body.version === room.version) await wait(seat, signal);
      member(live(id), token);
      return body.version === room.version ? status(room) : snapshot(room);
    }
    requireValid(action === "check" && room.keys.has(body.key) && typeof body.done === "boolean");
    // Idempotent writes prevent simultaneous taps from undoing each other
    // or replacing the first helper's attribution.
    if (room.checks.has(body.key) !== body.done) {
      if (body.done) room.checks.set(body.key, { name: seat.name, at: Date.now() });
      else room.checks.delete(body.key);
      changed(room);
    }
    return snapshot(room);
  };
}
