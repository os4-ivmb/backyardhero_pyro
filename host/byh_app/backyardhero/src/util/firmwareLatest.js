// Server-side resolver for the per-device firmware `latest.json` published on
// the static site by the firmware deploy scripts (ownerutils/deploy_*_firmware
// -> write_latest_manifest). Shape of each remote file:
//
//   { "version": "21",
//     "link": "https://backyard-hero.com/download/firmware/dongle/os4_dongle_v21.bin" }
//
// One file per firmware *product* (see FIRMWARE_PRODUCTS in firmwareVersion):
// receiver/ and dongle/ are the dedicated os4 boards (type 0), omni/ is the
// byh_omni image used by omni boards in either role (type 1).
//
// This module fetches those files on the host (Next.js server), caches the
// result in-process with a TTL so we don't hammer the static site, and is
// offline-safe: a failed refresh falls back to the last good value (flagged
// `stale`) or reports `available: false` rather than throwing. Both the
// firmware_latest GET route and the flash_latest POST route share it so the
// version surfaced to the UI and the bin we download to flash always agree.

const BASE_URL = (
  process.env.BYH_FIRMWARE_BASE_URL ||
  'https://backyard-hero.com/download/firmware'
).replace(/\/+$/, '');

// Long TTL: firmware changes rarely, and a manual "Check for updates" button
// passes force=true to bypass this. 6h keeps the static site untouched during
// normal operation while still catching a release within a day.
const TTL_MS = 6 * 60 * 60 * 1000;

// Fail fast when there's no internet -- the warnings/buttons are best-effort.
const FETCH_TIMEOUT_MS = 4000;

import { FIRMWARE_PRODUCTS } from './firmwareVersion';

const DEVICES = FIRMWARE_PRODUCTS;

// Module-level cache survives across requests within a single server process.
// { receiver: { version, link, fetchedAt } | null, dongle: ..., omni: ... }
const cache = Object.fromEntries(DEVICES.map((d) => [d, null]));

function parseVersion(v) {
  const n = parseInt(String(v), 10);
  return Number.isFinite(n) ? n : null;
}

async function fetchOne(device) {
  const url = `${BASE_URL}/${device}/latest.json`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const resp = await fetch(url, { signal: controller.signal, cache: 'no-store' });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    const version = parseVersion(data && data.version);
    const link = data && typeof data.link === 'string' ? data.link : null;
    if (version == null || !link) throw new Error('malformed latest.json');
    // byh_omni v45+: optional per-radio pointers ({ nrf24: {version, link},
    // sx1280: {...} }), so a board is offered the newest image its radio can
    // run (nRF24 omnis: the dual-radio image).
    const byRadio = {};
    if (data && data.by_radio && typeof data.by_radio === 'object') {
      for (const [radio, entry] of Object.entries(data.by_radio)) {
        const v = parseVersion(entry && entry.version);
        if (v != null && entry && typeof entry.link === 'string') byRadio[radio] = { version: v, link: entry.link };
      }
    }
    const radios = Array.isArray(data && data.radios) ? data.radios.filter((r) => typeof r === 'string') : null;
    return { version, link, radios, byRadio, fetchedAt: Date.now() };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolve the latest firmware for a device, using the cache when fresh.
 * Never throws. Returns:
 *   { device, available, version?, link?, fetchedAt?, stale }
 *   - available:false => we have no data at all (never fetched successfully)
 *   - stale:true      => served cached data after a failed/forced refresh
 */
// The entry for one radio ('nrf24' / 'sx1280'), else the product's latest.
// pickUnknown: with no radio, use the nRF24 line (see latestForBoard).
function pick(entry, radio, pickUnknown = false) {
  const want = radio || (pickUnknown ? 'nrf24' : null);
  const r = want && entry.byRadio ? entry.byRadio[want] : null;
  const base = { byRadio: entry.byRadio || null, radios: entry.radios || null };
  return r ? { ...base, version: r.version, link: r.link, radio: want } : { ...base, version: entry.version, link: entry.link };
}

export async function getLatest(device, { force = false, radio = null, pickUnknown = false } = {}) {
  if (!DEVICES.includes(device)) {
    return { device, available: false, stale: false, error: 'unknown device' };
  }
  const cached = cache[device];
  const fresh = cached && Date.now() - cached.fetchedAt < TTL_MS;
  if (cached && fresh && !force) {
    return {
      device,
      available: true,
      ...pick(cached, radio, pickUnknown),
      fetchedAt: cached.fetchedAt,
      stale: false,
    };
  }
  try {
    const fetched = await fetchOne(device);
    cache[device] = fetched;
    return {
      device,
      available: true,
      ...pick(fetched, radio, pickUnknown),
      fetchedAt: fetched.fetchedAt,
      stale: false,
    };
  } catch {
    if (cached) {
      return {
        device,
        available: true,
        ...pick(cached, radio, pickUnknown),
        fetchedAt: cached.fetchedAt,
        stale: true,
      };
    }
    return { device, available: false, stale: true };
  }
}
