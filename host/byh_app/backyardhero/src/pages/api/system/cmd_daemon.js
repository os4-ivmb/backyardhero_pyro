import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { ensureHardware } from '@/util/apiGuards';
import { COMMAND_DIR } from '@/util/paths';
import { writeCommandFile } from '@/util/commandFile';
import { isHubHost } from '@/util/dongleLink';
import { SYNC_TEST } from '@/util/syncTest';
import { isLockPassword } from '@/util/virtualSwitches';
import { virtualLockCommand } from '@/util/virtualSwitchLock';

// W1: This route used to write req.body verbatim into /tmp/d_cmd, making
// it an unauthenticated arbitrary-daemon-command proxy. We now enforce a
// strict server-side allowlist of command types with per-type schema
// validation. Unknown types (and the removed raw-SQL `db_query`) are
// rejected outright.
//
// NOTE: operator-session auth (gating fire/override/firmware behind a
// PIN) is tracked separately as Phase 2 security hardening (C4.2) and is
// intentionally NOT implemented here. This route's job is shape
// validation; it does not by itself make the surface authenticated.

const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v);
const isInt = (v) => Number.isInteger(v);
const isBool = (v) => typeof v === 'boolean';
const isStr = (v) => typeof v === 'string' && v.length > 0;
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// Each validator returns null on success or an error string. `ok` is a
// shorthand for "no extra fields required".
const ok = () => null;

const VALIDATORS = {
  // Raw serial injection. Kept for diagnostics; at minimum require a
  // string payload so a malformed body can't reach the dongle.
  serial: (b) => (isStr(b.data) ? null : 'serial requires string "data"'),

  manual_fire: (b) => {
    if (!isObj(b.data)) return 'manual_fire requires object "data"';
    const { zone, target, kind } = b.data;
    if (zone === undefined || target === undefined) {
      return 'manual_fire data requires "zone" and "target"';
    }
    if (kind !== undefined && !isStr(kind)) return 'manual_fire "kind" must be a string';
    return null;
  },

  // Control cues. The daemon checks the switches, the receiver and the rates.
  control_set: (b) => {
    if (!isStr(b.zone) || !isInt(b.target)) return 'control_set requires "zone" and an integer "target"';
    if (!isBool(b.on)) return 'control_set requires boolean "on"';
    if (!b.on) return null;
    if (b.mode === 'intermittent') {
      if (!isFiniteNumber(b.hz) || !isFiniteNumber(b.duty)) return 'control_set requires numeric "hz" and "duty"';
    } else if (b.mode !== 'sustained') {
      return 'control_set "mode" must be sustained or intermittent';
    }
    if (b.for_ms !== undefined && !(isInt(b.for_ms) && b.for_ms > 0)) return 'control_set "for_ms" must be a positive integer';
    return null;
  },
  control_keep: (b) => (Array.isArray(b.cues) && b.cues.every((c) => isObj(c) && isStr(c.zone) && isInt(c.cue))
    ? null : 'control_keep requires "cues": [{ zone, cue }]'),
  control_all_off: ok,

  // Lights. Each command carries the fixtures it needs with their device
  // types, so the daemon can send at once. It checks the contents itself.
  dmx_look: (b) => (Array.isArray(b.looks) && b.looks.length && b.looks.every((l) =>
    isObj(l) && isStr(l.receiver) && isObj(l.fixture) && Array.isArray(l.groups))
    ? null : 'dmx_look requires "looks": [{ receiver, fixture, groups }]'),
  dmx_release: (b) => (Array.isArray(b.targets) && b.targets.every((t) =>
    isObj(t) && isStr(t.receiver) && Array.isArray(t.fixtures))
    ? null : 'dmx_release requires "targets": [{ receiver, fixtures }]'),
  dmx_channels: (b) => {
    if (!isStr(b.receiver)) return 'dmx_channels requires string "receiver"';
    if (!isInt(b.channel) || b.channel < 1 || b.channel > 512) return 'dmx_channels "channel" must be 1 to 512';
    if (!Array.isArray(b.values) || !b.values.length || !b.values.every((v) => isInt(v) && v >= 0 && v <= 255)) {
      return 'dmx_channels "values" must be a list of 0 to 255';
    }
    if (b.hold_ms !== undefined && !(isInt(b.hold_ms) && b.hold_ms >= 0 && b.hold_ms <= 655350)) {
      return 'dmx_channels "hold_ms" must be 0 to 655350';
    }
    return null;
  },

  // Manual-sequence console heartbeat: drives the dongle's run LED.
  sequence_run: (b) => (isBool(b.active) ? null : 'sequence_run requires boolean "active"'),

  delegate_launch: (b) => (isBool(b.do_it) ? null : 'delegate_launch requires boolean "do_it"'),

  start_show: ok,
  stop_show: ok,
  pause_show: ok,
  stop_schedule: ok,
  unload_show: ok,
  abort_show_load: ok,
  reload_receivers: ok,
  ota_flash_abort: ok,
  dongle_flash_continue: ok,
  dongle_flash_abort: ok,

  schedule: (b) => (Array.isArray(b.schedule) ? null : 'schedule requires array "schedule"'),

  // Click track and beat flashes for setting a show's audio offset. The
  // daemon refuses it while any receiver holds a show.
  sync_test_start: (b) => {
    if (!isInt(b.id)) return 'sync_test_start requires an integer "id"';
    if (!isFiniteNumber(b.duration_s) || b.duration_s <= 0 || b.duration_s > SYNC_TEST.maxSec) {
      return `sync_test_start "duration_s" must be more than 0 and at most ${SYNC_TEST.maxSec}`;
    }
    if (b.offset_ms !== undefined && !isFiniteNumber(b.offset_ms)) return 'sync_test_start "offset_ms" must be a number';
    return null;
  },
  sync_test_offset: (b) => (isFiniteNumber(b.offset_ms) ? null : 'sync_test_offset requires numeric "offset_ms"'),
  sync_test_stop: ok,

  load_show: (b) => (b.id !== undefined && b.id !== null ? null : 'load_show requires "id"'),

  select_serial: (b) => {
    if (!isStr(b.device)) return 'select_serial requires string "device"';
    if (b.baud === undefined || isNaN(Number(b.baud))) return 'select_serial requires numeric "baud"';
    if (b.link !== undefined && b.link !== 'usb' && b.link !== 'wireless') {
      return 'select_serial "link" must be usb or wireless';
    }
    if (b.link === 'wireless' && !isHubHost(b.host)) {
      return 'select_serial wireless requires a hub IP address or hostname';
    }
    return null;
  },

  // Soft-reboot the dongle's ESP32-S2 over the serial link (firmware
  // acks then calls esp_restart). No payload beyond the type.
  reboot_dongle: ok,

  set_brightness: (b) => (isFiniteNumber(Number(b.brightness)) ? null : 'set_brightness requires numeric "brightness"'),
  set_receiver_timeout: (b) => (isFiniteNumber(Number(b.timeout_ms)) ? null : 'set_receiver_timeout requires numeric "timeout_ms"'),
  set_command_response_timeout: (b) => (isFiniteNumber(Number(b.timeout_ms)) ? null : 'set_command_response_timeout requires numeric "timeout_ms"'),
  set_clock_sync_interval: (b) => (isFiniteNumber(Number(b.interval_ms)) ? null : 'set_clock_sync_interval requires numeric "interval_ms"'),
  set_debug_mode: (b) => (isFiniteNumber(Number(b.debug_mode)) ? null : 'set_debug_mode requires numeric "debug_mode"'),
  set_rf433_repeat: (b) => (isFiniteNumber(Number(b.repeat_ct)) ? null : 'set_rf433_repeat requires numeric "repeat_ct"'),

  set_gpio_override: (b) => {
    if (!['arm', 'switch', 'manfire'].includes(b.key)) {
      return 'set_gpio_override "key" must be one of arm|switch|manfire';
    }
    if (b.active !== undefined && !isBool(b.active)) return 'set_gpio_override "active" must be boolean';
    if (b.on !== undefined && !isBool(b.on)) return 'set_gpio_override "on" must be boolean';
    return null;
  },

  // Switchless base: the footer's virtual switches. `session` is the base
  // session the operator was looking at; the daemon refuses any other.
  set_virtual_switch: (b) => {
    if (!isStr(b.session)) return 'set_virtual_switch requires string "session"';
    if (!['arm', 'switch', 'manfire'].includes(b.key)) {
      return 'set_virtual_switch "key" must be one of arm|switch|manfire';
    }
    return isBool(b.on) ? null : 'set_virtual_switch requires boolean "on"';
  },
  lock_virtual_switches: (b) => {
    if (!isStr(b.session)) return 'lock_virtual_switches requires string "session"';
    return isLockPassword(b.password) ? null : 'Enter a password.';
  },
  unlock_virtual_switches: (b) => {
    if (!isStr(b.session)) return 'unlock_virtual_switches requires string "session"';
    if (!isStr(b.lock_id)) return 'unlock_virtual_switches requires string "lock_id"';
    return isLockPassword(b.password) ? null : 'Enter a password.';
  },

  retry_receiver: (b) => (isStr(b.ident) ? null : 'retry_receiver requires string "ident"'),

  set_receiver_scope: (b) => {
    if (b.idents !== null && !(Array.isArray(b.idents) && b.idents.every(isStr))) {
      return 'set_receiver_scope requires "idents": array of strings, or null';
    }
    if (b.show_id !== undefined && b.show_id !== null && !isInt(b.show_id)) {
      return 'set_receiver_scope "show_id" must be an integer when present';
    }
    return null;
  },

  // Receivers page "Ignore" toggle. The daemon refuses it while a show is
  // staged or loaded.
  set_receiver_ignored: (b) => {
    if (!isStr(b.ident)) return 'set_receiver_ignored requires string "ident"';
    if (!isBool(b.ignored)) return 'set_receiver_ignored requires boolean "ignored"';
    return null;
  },

  fetch_receiver_config: (b) => {
    if (b.ident !== undefined && b.ident !== null && b.ident !== '' && !isStr(b.ident)) {
      return 'fetch_receiver_config "ident" must be a string when present';
    }
    if (b.fire_duration_ms !== undefined && b.fire_duration_ms !== null && isNaN(Number(b.fire_duration_ms))) {
      return 'fetch_receiver_config "fire_duration_ms" must be numeric when present';
    }
    if (b.tx_power_dbm != null && !isInt(Number(b.tx_power_dbm))) {
      return 'fetch_receiver_config "tx_power_dbm" must be an integer when present';
    }
    if (b.rx_gain != null && !isInt(Number(b.rx_gain))) {
      return 'fetch_receiver_config "rx_gain" must be an integer when present';
    }
    return null;
  },

  // byh_omni v44: the base's own radio power.
  // os4_dongle v37 / byh_omni v47: RF trace level on the dongle.
  set_rf_trace: (b) => {
    const v = Number(b.level);
    return isInt(v) && v >= 0 && v <= 2 ? null : 'set_rf_trace "level" must be 0, 1 or 2';
  },

  set_dongle_radio_power: (b) => {
    const hasTx = b.tx_power_dbm != null;
    const hasRx = b.rx_gain != null;
    if (!hasTx && !hasRx) return 'set_dongle_radio_power needs "tx_power_dbm" and/or "rx_gain"';
    if (hasTx) {
      const v = Number(b.tx_power_dbm);
      if (!isInt(v) || v < -18 || v > 0) return 'set_dongle_radio_power "tx_power_dbm" must be an int -18..0';
    }
    if (hasRx) {
      const v = Number(b.rx_gain);
      if (!isInt(v) || v < 0 || v > 31) return 'set_dongle_radio_power "rx_gain" must be an int 0..31';
    }
    return null;
  },

  // byh_omni v45 (T9): give the base the host's RF2 network key (USB only;
  // the daemon reads the key itself, it never passes through here).
  provision_dongle_key: ok,

  // byh_omni v45: system-wide SX1280 TX power cap (base + receivers).
  set_radio_power_cap: (b) => {
    const v = Number(b.cap_dbm);
    if (!isInt(v) || v < -18 || v > -3) return 'set_radio_power_cap "cap_dbm" must be an int -18..-3';
    return null;
  },

  // byh_omni v45 (T13): staged channel / link-profile change.
  stage_rf_settings: (b) => {
    const ch = Number(b.channel);
    const p = Number(b.profile);
    if (!isInt(ch) || ch < 0 || ch > 100) return 'stage_rf_settings "channel" must be an int 0..100';
    if (!isInt(p) || p < 0 || p > 3) return 'stage_rf_settings "profile" must be an int 0..3';
    return null;
  },
  commit_rf_switch: (b) => {
    if (b.delay_ms !== undefined) {
      const d = Number(b.delay_ms);
      if (!isInt(d) || d < 600 || d > 10000) return 'commit_rf_switch "delay_ms" must be an int 600..10000';
    }
    if (b.force !== undefined && typeof b.force !== 'boolean') return 'commit_rf_switch "force" must be a boolean';
    return null;
  },
  cancel_rf_stage: () => null,

  set_rf_channel: (b) => {
    const ch = Number(b.channel);
    if (!isInt(ch) || ch < 0 || ch > 125) return 'set_rf_channel "channel" must be an int 0..125';
    return null;
  },

  ota_flash_start: (b) => {
    if (!isStr(b.ident)) return 'ota_flash_start requires string "ident"';
    if (!isStr(b.image_path)) return 'ota_flash_start requires string "image_path"';
    if (b.rate !== undefined && isNaN(Number(b.rate))) return 'ota_flash_start "rate" must be numeric when present';
    return null;
  },

  dongle_flash_start: (b) => {
    if (!['app', 'full'].includes(b.mode)) return 'dongle_flash_start "mode" must be app|full';
    if (!isObj(b.files) || Object.keys(b.files).length === 0) {
      return 'dongle_flash_start requires non-empty object "files"';
    }
    return null;
  },

  scan_radio: (b) => {
    for (const k of ['passes', 'ch_start', 'ch_end']) {
      if (b[k] !== undefined && isNaN(Number(b[k]))) return `scan_radio "${k}" must be numeric when present`;
    }
    return null;
  },
};

// Requests that must not reach disk as sent: builds the command to write.
const PREPARE = {
  lock_virtual_switches: virtualLockCommand,
  unlock_virtual_switches: virtualLockCommand,
};

// Explicitly rejected command types (documented so the rejection is
// intentional, not an oversight). db_query was an arbitrary-SQL hole.
const REJECTED = new Set(['db_query']);

export default async function handler(req, res) {
  if (!ensureHardware(res)) return;
  if (req.method !== 'POST') {
    res.setHeader('Allow', ['POST']);
    return res.status(405).end(`Method ${req.method} Not Allowed`);
  }

  const body = req.body;
  if (!isObj(body)) {
    return res.status(400).json({ error: 'Body must be a JSON object.' });
  }

  const type = body.type;
  if (!isStr(type)) {
    return res.status(400).json({ error: 'Command "type" is required.' });
  }

  if (REJECTED.has(type)) {
    return res.status(403).json({ error: `Command type "${type}" is not permitted.` });
  }

  const validate = VALIDATORS[type];
  if (!validate) {
    return res.status(400).json({ error: `Unknown command type "${type}".` });
  }

  const validationError = validate(body);
  if (validationError) {
    return res.status(400).json({ error: validationError });
  }

  try {
    const folderPath = COMMAND_DIR;
    if (!fs.existsSync(folderPath)) {
      fs.mkdirSync(folderPath, { recursive: true });
    }

    // W5 race fix: same-millisecond commands used to collide on a
    // `${Date.now()}.json` name and silently overwrite each other. The
    // UUID suffix makes each command file unique; the daemon still
    // processes them in sorted (≈chronological) order.
    const fileName = `${Date.now()}-${crypto.randomUUID()}.json`;
    const filePath = path.join(folderPath, fileName);

    // W5(perf): stamp a correlation id so the client can confirm the
    // daemon actually consumed THIS command (it echoes the id back via
    // state.last_command_ack). A 200 here only proves the file was
    // written; the ack proves it was picked up. Honour a caller-supplied
    // cmd_id if present so the client can pre-generate one for its
    // pending-tracking before the request resolves.
    const cmdId = isStr(body.cmd_id) ? body.cmd_id : crypto.randomUUID();
    const command = PREPARE[type] ? await PREPARE[type](body) : body;
    const payload = { ...command, cmd_id: cmdId };

    // Write under a temp name and rename into place: the daemon wakes on
    // directory changes now (T16), so it must never see a half-written
    // file. It skips dotfiles and *.tmp; rename(2) is atomic.
    writeCommandFile(filePath, payload);

    return res.status(200).json({ message: 'Commanded successfully.', cmd_id: cmdId });
  } catch (error) {
    console.error('cmd_daemon write failed:', error);
    return res.status(500).json({ error: 'Failed to command.' });
  }
}
