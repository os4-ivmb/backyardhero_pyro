// Firmware version helpers (client-safe). Versions are plain integers
// everywhere: the dongle heartbeat `fw`, the receiver `fw_version`, and the
// `version` field in the static-site latest.json. Comparison is just
// running < latest, but every input can be null/undefined/string, so these
// helpers normalize and stay null-safe.

export function normalizeVersion(v) {
  if (v == null) return null;
  const n = parseInt(String(v), 10);
  return Number.isFinite(n) ? n : null;
}

/**
 * True only when we know both versions AND running is strictly older than
 * latest. Unknown inputs (null, non-numeric, or no latest fetched) return
 * false so the UI shows no warning rather than a misleading one.
 */
export function fwOutOfDate(running, latest) {
  const r = normalizeVersion(running);
  const l = normalizeVersion(latest);
  if (r == null || l == null) return false;
  return r < l;
}

// ---------------------------------------------------------------------------
// Firmware products. Versions are only comparable WITHIN a product: an omni
// at v35 and a dedicated receiver at v31 are on independent counters. The
// catalog is keyed by product, and the product is picked from the hardware's
// reported board type (+ role, for dedicated boards) -- never from the
// firmware number.
//
//   board type 0 (dedicated) + receiver role -> os4_receiver
//   board type 0 (dedicated) + dongle role   -> os4_dongle
//   board type 1 (omni)      + either role   -> byh_omni (one binary, role at boot)
//
// Board type comes from RECEIVER_CONFIG_RESPONSE reserved[1] (receivers,
// persisted as Receivers.board_type) and the dongle heartbeat `bt`
// (fw_state.dongle_board_type).
// ---------------------------------------------------------------------------

export const BOARD_TYPE_DEDICATED = 0;
export const BOARD_TYPE_OMNI = 1;

export const FIRMWARE_PRODUCTS = ['receiver', 'dongle', 'omni'];

// Filename prefix of each product's published .bin.
export const PRODUCT_BIN_PREFIX = {
  receiver: 'os4_receiver',
  dongle: 'os4_dongle',
  omni: 'byh_omni',
};

export const PRODUCT_LABEL = {
  receiver: 'receiver',
  dongle: 'dongle',
  omni: 'omni',
};

export function normalizeBoardType(bt) {
  if (bt == null) return null;
  const n = parseInt(String(bt), 10);
  return Number.isFinite(n) ? n : null;
}

/**
 * Catalog product for a board. role is "receiver" or "dongle". Returns null
 * when the board type is unknown (not reported yet) or unrecognized, so
 * callers show no update info rather than guess.
 */
export function firmwareProduct(boardType, role) {
  const bt = normalizeBoardType(boardType);
  if (bt === BOARD_TYPE_OMNI) return 'omni';
  if (bt === BOARD_TYPE_DEDICATED) {
    if (role === 'receiver') return 'receiver';
    if (role === 'dongle') return 'dongle';
  }
  return null;
}

/**
 * The latestFirmware store entry ({ available, version, ... }) that applies
 * to a board, or null when the product is unknown / nothing was fetched.
 */
export function latestForBoard(latestFirmware, boardType, role, radio = null) {
  const product = firmwareProduct(boardType, role);
  if (!product) return null;
  const entry = latestFirmware?.[product];
  if (!entry?.available) return null;
  // byh_omni v45+: the catalog names the newest image per radio (nRF24
  // omnis get the dual-radio image). An unknown radio gets the nRF24 line:
  // omnis before v37 don't report one and are all nRF24, and the dual image
  // runs on either radio. No per-radio pointers -> the product's latest.
  const name = RADIO_NAME[normalizeRadio(radio)] || 'nrf24';
  const r = entry.byRadio?.[name];
  if (!r && entry.radios?.length && !entry.radios.includes(name)) return null;
  return r ? { ...entry, version: r.version, link: r.link, radio: name } : entry;
}

/**
 * Product a .bin belongs to, judged by its published filename prefix
 * (os4_receiver_v.. / os4_dongle_v.. / byh_omni_v..). null for anything
 * else (latest.bin, renamed files) -- we can't tell, so we don't block.
 */
export function productFromFileName(name) {
  const base = String(name || '').split(/[\\/]/).pop().toLowerCase();
  for (const [product, prefix] of Object.entries(PRODUCT_BIN_PREFIX)) {
    if (base.startsWith(`${prefix}_v`)) return product;
  }
  return null;
}

/**
 * Error message when a manually-picked image is clearly for another product
 * than the board it's about to be flashed onto, else null. Only fires when
 * both the board type and the file's product are known.
 *
 * Type 1 (omni) is always trustworthy -- only omni v35+ reports it. Type 0
 * is ambiguous during rollout: omni firmware before v35 zero-fills the
 * field, so a "type 0" unit may really be an omni that needs byh_omni to
 * upgrade. Pass typeCertain=true only when the 0 was explicitly reported by
 * firmware that knows about board types (the dongle heartbeat's `bt`).
 */
export function imageMismatchError(fileName, boardType, role, { typeCertain = false } = {}) {
  const want = firmwareProduct(boardType, role);
  const got = productFromFileName(fileName);
  if (!want || !got || want === got) return null;
  if (want !== 'omni' && !typeCertain) return null;
  return (
    `${fileName} is ${PRODUCT_BIN_PREFIX[got]} firmware, but this ${role} is ` +
    `${want === 'omni' ? 'an omni' : `a dedicated board`} and needs ` +
    `${PRODUCT_BIN_PREFIX[want]}_v<N>.bin.`
  );
}

// ---------------------------------------------------------------------------
// Radios (v37). Omni v11 boards carry an SX1280 instead of the nRF24. The
// board type stays 1 (one byh_omni image drives both), so the catalog is
// unchanged; what differs is the radio:
//   * a receiver only talks to a base with the same radio (status `rd`,
//     Receivers.radio, fw_state.dongle_radio), and
//   * an SX1280 board needs an image that drives the SX1280. byh_omni v37+
//     writes "byh-omni <fw> nrf24,sx1280" into the app descriptor's
//     `version`; older images carry just "byh-omni" and drive the nRF24 only.
// ---------------------------------------------------------------------------
export const RADIO_NRF24 = 0;
export const RADIO_SX1280 = 1;
export const RADIO_NAME = { [RADIO_NRF24]: 'nrf24', [RADIO_SX1280]: 'sx1280' };
export const RADIO_LABEL = { [RADIO_NRF24]: 'nRF24', [RADIO_SX1280]: 'SX1280' };

export function normalizeRadio(rd) {
  if (rd == null) return null;
  const n = parseInt(String(rd), 10);
  return Number.isFinite(n) ? n : null;
}

// esp_app_desc_t sits at 0x20 (after the 24-byte image header and the first
// 8-byte segment header): magic, secure_version, reserv1[2], version[32],
// project_name[32].
const APP_DESC_OFFSET = 0x20;
const APP_DESC_MAGIC = 0xabcd5432;

// Works on a Node Buffer or any Uint8Array (this module is client-safe).
function cString(bytes, start, len) {
  let out = '';
  for (let i = start; i < start + len && i < bytes.length; i++) {
    if (bytes[i] === 0) break;
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

/** { project, version } from an ESP32 app image, or null if it doesn't parse. */
export function parseAppDesc(buf) {
  if (!buf || buf.length < APP_DESC_OFFSET + 80 || buf[0] !== 0xe9) return null;
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const magic = (bytes[APP_DESC_OFFSET] | (bytes[APP_DESC_OFFSET + 1] << 8) |
    (bytes[APP_DESC_OFFSET + 2] << 16) | (bytes[APP_DESC_OFFSET + 3] << 24)) >>> 0;
  if (magic !== APP_DESC_MAGIC) return null;
  return {
    version: cString(bytes, APP_DESC_OFFSET + 16, 32),
    project: cString(bytes, APP_DESC_OFFSET + 48, 32),
  };
}

/** Radios an app image drives (array of 'nrf24' / 'sx1280'). */
export function imageRadios(buf) {
  const desc = parseAppDesc(buf);
  const parts = (desc?.version || '').split(/\s+/);
  if (parts.length >= 3 && parts[0] === 'byh-omni') {
    const list = parts[2].split(',').filter(Boolean);
    if (list.length) return list;
  }
  return ['nrf24'];
}

/**
 * Error message when an image can't drive the board's radio, else null.
 * Unknown radio (not reported yet) is not blocked here; the daemon checks
 * again before streaming.
 */
export function radioMismatchError(buf, radio, role) {
  const rd = normalizeRadio(radio);
  if (rd == null) return null;
  const want = RADIO_NAME[rd];
  const have = imageRadios(buf);
  if (want && have.includes(want)) return null;
  const v = parseAppDesc(buf)?.version || 'this image';
  return (
    `This ${role} has an ${RADIO_LABEL[rd] || `radio ${rd}`} radio, but ` +
    `'${v}' only drives ${have.join(', ')}. Use byh_omni v37 or newer.`
  );
}

export function flashActive(job) {
  return !!job?.phase && !['idle', 'done', 'aborted', 'error'].includes(job.phase);
}

// Classify a local selection by the build's suffixes. The server validates
// the actual bytes independently of filenames and browser-side hints.
export function receiverUsbFiles(files, mode) {
  const result = {};
  let stem;
  for (const file of files) {
    const match = /^(.+?)(?:\.(bootloader|partitions|boot_app0))?\.bin$/i.exec(file.name);
    if (!match || !file.size || file.size > 1310720) throw new Error('Select valid firmware .bin files.');
    const kind = match[2]?.toLowerCase() || 'app';
    if (result[kind] || (stem && stem !== match[1])) throw new Error('Select one matching build.');
    result[kind] = file;
    stem = match[1];
  }
  if (mode === 'app' && (!result.app || files.length !== 1))
    throw new Error('Select only the application .bin for an update.');
  if (mode === 'full' && Object.keys(result).length !== 4)
    throw new Error('Select all four .bin files from one build.');
  return result;
}
