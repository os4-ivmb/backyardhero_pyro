// Only trusted product records enter the cache. Stale results are display-only.
import trust from './firmwareTrust.cjs';
import { FIRMWARE_PRODUCTS } from './firmwareVersion.js';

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


const DEVICES = FIRMWARE_PRODUCTS;

// Module-level cache survives across requests within a single server process.
// { receiver: { version, link, fetchedAt } | null, dongle: ..., omni: ... }
const cache = Object.fromEntries(DEVICES.map((d) => [d, null]));

async function fetchOne(device) {
  const resp = await fetch(BASE_URL + '/' + device + '/latest.json', {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), cache: 'no-store', redirect: 'error',
  });
  if (!resp.ok) throw new Error('Firmware feed HTTP ' + resp.status);
  return { ...trust.verifyRelease(device, await resp.json(), BASE_URL), fetchedAt: Date.now() };
}

function pick(entry, radio, pickUnknown) {
  const want = radio || (pickUnknown ? 'nrf24' : null);
  if (want && !entry.radios.includes(want))
    return { available: false, error: 'No compatible release for this radio' };
  return { ...entry };
}

export async function getLatest(device, { force = false, radio = null, pickUnknown = false } = {}) {
  if (!DEVICES.includes(device)) {
    return { device, available: false, stale: false, error: 'unknown device' };
  }
  const cached = cache[device];
  const fresh = cached && !cached.stale && Date.now() - cached.fetchedAt < TTL_MS;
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
      if (cache[device] === cached) cached.stale = true;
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
