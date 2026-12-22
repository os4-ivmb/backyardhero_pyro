// byh_omni v44 radio power, shared by the rxcfg API routes and the settings
// UI. Mirrors devices/byh_omni/omni_radio_power.h.
//
// TX power is dBm at the radio chip's output pin:
//   * nRF24: four PA levels, -18 / -12 / -6 / 0 dBm (pre-v6 boards stop at
//     -6). Other values map to the nearest level.
//   * SX1280: -18 .. -3 dBm (lower if the board has a stored cap). The
//     RFX2401C front end adds about 25 dB, saturating near +22 dBm.
// RX gain byte: bits 0-3 SX1280 LNA gain (0 = automatic, 1..13 manual),
// bit 4 boost (SX1280 high-sensitivity mode; nRF24 LNA_HCURR, which only
// clone chips such as the Si24R1 act on).

export const RADIO_NRF24 = 0;
export const RADIO_SX1280 = 1;

export const TX_POWER_DBM_MIN = -18;
export const TX_POWER_DBM_MAX = 0;
export const SX_TX_POWER_DBM_MAX = -3;
export const RX_GAIN_BOOST = 0x10;
export const RX_GAIN_MASK = 0x0f;
export const RX_GAIN_MANUAL_MAX = 13;

export const NRF_PA_LEVELS = [
  { dbm: -18, label: "Min (-18 dBm)" },
  { dbm: -12, label: "Low (-12 dBm)" },
  { dbm: -6, label: "High (-6 dBm)" },
  { dbm: 0, label: "Max (0 dBm)" },
];

// byh_omni v45: SX1280 channels are 2400 + ch MHz, 0..100 (omni_sx.h
// SX_CH_MAX), the whole range the radio tunes.
export const SX_CH_MAX = 100;

// TX power cap choices (dBm at the SX1280; about +25 dB out of the RFX2401C).
export function powerCapOptions() {
  const out = [];
  for (let d = SX_TX_POWER_DBM_MAX; d >= TX_POWER_DBM_MIN; d--) {
    const outDbm = Math.min(d + 25, 22);
    out.push({ dbm: d, label: `${d} dBm (≈ ${outDbm > 0 ? "+" : ""}${outDbm} dBm out)` });
  }
  return out;
}

// TX power choices for a radio, up to `capDbm` (the most the device
// reports it allows; null = the radio's own maximum).
export function txPowerOptions(radio, capDbm) {
  if (radio === RADIO_SX1280) {
    const top = capDbm != null ? Math.min(capDbm, SX_TX_POWER_DBM_MAX) : SX_TX_POWER_DBM_MAX;
    const out = [];
    for (let d = top; d >= TX_POWER_DBM_MIN; d--) {
      out.push({ dbm: d, label: `${d} dBm (≈ ${Math.min(d + 25, 22) > 0 ? "+" : ""}${Math.min(d + 25, 22)} dBm out)` });
    }
    return out;
  }
  return NRF_PA_LEVELS.filter((l) => capDbm == null || l.dbm <= capDbm).reverse();
}

export function formatTxPower(radio, dbm) {
  if (dbm == null) return "—";
  if (radio === RADIO_SX1280) return `${dbm} dBm`;
  const lvl = NRF_PA_LEVELS.find((l) => l.dbm === dbm);
  return lvl ? lvl.label : `${dbm} dBm`;
}

export function formatRxGain(radio, g) {
  if (g == null) return "—";
  const boost = (g & RX_GAIN_BOOST) !== 0;
  if (radio === RADIO_SX1280) {
    const gain = g & RX_GAIN_MASK;
    const base = gain === 0 ? "Auto gain" : `Gain ${gain}/13`;
    return boost ? `${base}, high sensitivity` : base;
  }
  return boost ? "LNA boost on" : "LNA boost off";
}

// Optional radio power fields of an rxcfg request body, validated and copied
// onto the daemon command. Returns an error string or null.
export function applyRadioPower(body, cmd) {
  if (body.tx_power_dbm !== undefined && body.tx_power_dbm !== null) {
    const v = Number(body.tx_power_dbm);
    if (!Number.isInteger(v) || v < TX_POWER_DBM_MIN || v > TX_POWER_DBM_MAX) {
      return `tx_power_dbm must be an integer in [${TX_POWER_DBM_MIN}, ${TX_POWER_DBM_MAX}].`;
    }
    cmd.tx_power_dbm = v;
  }
  if (body.rx_gain !== undefined && body.rx_gain !== null) {
    const v = Number(body.rx_gain);
    if (!Number.isInteger(v) || v < 0 || v > (RX_GAIN_MASK | RX_GAIN_BOOST)) {
      return "rx_gain must be an integer in [0, 31].";
    }
    cmd.rx_gain = v;
  }
  return null;
}

// byh_omni v45 SX1280 link quality (rxupd `rsd` / `rsu` -> status.rssiDown /
// rssiUp). RSSI is dBm at the SX1280 pin, after the RFX2401C LNA. The bands
// are rough and profile-independent; FLRC needs more signal than LoRa.
export const LINK_RSSI_GOOD_DBM = -75;
export const LINK_RSSI_FAIR_DBM = -88;

// The weaker of the two directions, or null if neither was measured.
export function linkWorstRssi(status) {
  const vals = [status?.rssiDown, status?.rssiUp].filter((v) => typeof v === "number");
  return vals.length ? Math.min(...vals) : null;
}

export function linkQualityTone(rssi) {
  if (rssi == null) return "text-gray-400";
  if (rssi >= LINK_RSSI_GOOD_DBM) return "text-green-400";
  if (rssi >= LINK_RSSI_FAIR_DBM) return "text-amber-400";
  return "text-red-400";
}

export function formatLinkQuality(status) {
  const fmt = (v) => (typeof v === "number" ? `${v}` : "—");
  return `↓${fmt(status?.rssiDown)} ↑${fmt(status?.rssiUp)} dBm`;
}

// Continuous colour for an RSSI reading, on the same bands as
// linkQualityTone: full green at -60 dBm or better, still green at
// LINK_RSSI_GOOD_DBM, amber halfway to LINK_RSSI_FAIR_DBM, red there or
// worse. null -> undefined (caller falls back to its own tone).
const LINK_COLOR_STOPS = [
  { dbm: -60, hue: 120 },
  { dbm: LINK_RSSI_GOOD_DBM, hue: 90 },
  { dbm: LINK_RSSI_FAIR_DBM, hue: 0 },
];
export function linkRssiColor(rssi) {
  if (typeof rssi !== "number") return undefined;
  const [g, m, r] = LINK_COLOR_STOPS;
  let hue;
  if (rssi >= g.dbm) hue = g.hue;
  else if (rssi <= r.dbm) hue = r.hue;
  else {
    const [hi, lo] = rssi >= m.dbm ? [g, m] : [m, r];
    hue = lo.hue + ((rssi - lo.dbm) / (hi.dbm - lo.dbm)) * (hi.hue - lo.hue);
  }
  return `hsl(${Math.round(hue)} 80% 55%)`;
}

// byh_omni v45 (T13 / T15): SX1280 link profiles (omni_sx.h Profile).
// sensDbm is the datasheet sensitivity at the chip, rounded; airUs the
// rough on-air time of a 20-byte frame. Both are guides for choosing, not
// measurements of this system.
export const SX_PROFILES = [
  { id: 0, label: "FLRC 1.3 Mb/s", sensDbm: -98, airUs: 200, note: "fastest, shortest range" },
  { id: 1, label: "FLRC 650 kb/s", sensDbm: -101, airUs: 330, note: "default" },
  { id: 2, label: "FLRC 325 kb/s", sensDbm: -104, airUs: 650, note: "more range" },
  { id: 3, label: "LoRa SF7", sensDbm: -112, airUs: 11500, note: "most range; each exchange takes about 10 ms longer" },
];

// The margin a link should keep over sensitivity for fading and bodies in
// the way.
export const SX_LINK_MARGIN_DB = 15;

export function sxProfileLabel(id) {
  if (id == null) return "—";
  const p = SX_PROFILES.find((x) => x.id === Number(id));
  return p ? p.label : `Profile ${id}`;
}

// The weakest RSSI (dBm) across receivers, from both directions.
// `links` = [{ rssiDown, rssiUp }]; missing values are skipped.
export function weakestRssi(links) {
  let worst = null;
  for (const l of links || []) {
    for (const v of [l?.rssiDown, l?.rssiUp]) {
      if (typeof v === "number" && (worst == null || v < worst)) worst = v;
    }
  }
  return worst;
}

// The fastest profile that keeps SX_LINK_MARGIN_DB over sensitivity at the
// weakest RSSI. RSSI barely depends on the profile, so the reading taken on
// the current one is compared with each one's sensitivity.
// Returns { id, marginDb } or null without readings.
export function recommendSxProfile(links) {
  const worst = weakestRssi(links);
  if (worst == null) return null;
  for (const p of SX_PROFILES) {
    const margin = worst - p.sensDbm;
    if (margin >= SX_LINK_MARGIN_DB) return { id: p.id, marginDb: margin };
  }
  const last = SX_PROFILES[SX_PROFILES.length - 1];
  return { id: last.id, marginDb: worst - last.sensDbm };
}
