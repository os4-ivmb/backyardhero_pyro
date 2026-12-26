// The operator's Settings menu as plain JSON, for support tickets.
//
// Grouped like the Settings tabs. This is an allowlist: every field is named
// here, so a new setting (or a new secret) is never sent until someone adds it.
// Deliberately left out: WiFi name and password, cloud email and tokens, agent
// names and credentials, and the default show location (often a home address).
//
// Pure: diagnostics.js does the reading. Keep imports out so tests can load it.

const SWITCHES = ['arm', 'switch', 'manfire'];

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const orNull = (v) => v ?? null;

// Protocol safety knobs are numbers and booleans. Copying only those keeps new
// knobs flowing through without ever picking up free text.
function safetyKnobs(protocols) {
  const out = {};
  for (const [name, def] of Object.entries(protocols || {})) {
    out[name] = Object.fromEntries(
      Object.entries(def?.config || {})
        .filter(([, v]) => typeof v === 'number' || typeof v === 'boolean'),
    );
  }
  return out;
}

function receiverConfig(receivers, live) {
  const out = {};
  for (const r of receivers || []) {
    if (!r?.id || r.type === 'BILUSOCN_433_TX_ONLY') continue;
    const cfg = r.config_data || {};
    const status = live?.[r.id]?.status || {};
    out[r.id] = {
      fire_duration_ms: orNull(cfg.fire_duration_ms),
      tx_power_dbm: orNull(status.txPowerDbm ?? cfg.tx_power_dbm),
      rx_gain: orNull(status.rxGain ?? cfg.rx_gain),
    };
  }
  return out;
}

/**
 * @param {object} src
 * @param {object} src.systemConfig  merged systemcfg.json + user overrides
 * @param {object} src.preferences   `settings` from host_preferences.json
 * @param {object} src.daemonState   the daemon state file
 * @param {object[]} src.receivers   Receivers rows
 * @param {object} src.accessPoint   byh_ap_current.json (Pi only)
 * @param {object} src.cloudAccount  cloud_sync_account row
 * @param {object} src.agents        agent registry snapshot
 * @param {object} src.browser       settings kept in the reporter's browser
 */
export function buildSettingsSnapshot({
  systemConfig, preferences, daemonState, receivers, accessPoint, cloudAccount, agents, browser,
} = {}) {
  const system = systemConfig?.system || {};
  const daemon = { ...preferences, ...daemonState?.settings };
  const rf = daemon.rf || {};
  const audio = system.hostAudio || {};
  const location = systemConfig?.default_location;
  const overrides = daemonState?.gpio?.overrides || {};

  return {
    base: {
      led_brightness: orNull(daemon.led_brightness),
      bilusocn_repeats: orNull(daemon.rf433_repeat_ct),
      connection: {
        link: orNull(rf.link || system.dongle_link),
        port: orNull(rf.addr || system.dongle_port),
        baud: orNull(rf.baud || system.dongle_baud),
        hub_host: orNull(rf.hub_host || system.dongle_hub_host),
        protocol: orNull(system.dongle_protocol),
      },
      debug_mode: !!daemon.debug_mode,
      switch_overrides: Object.fromEntries(SWITCHES.map((key) => [key, {
        active: !!overrides[key]?.active,
        on: orNull(overrides[key]?.on),
      }])),
    },
    receivers: {
      scope: orNull(daemon.receiver_scope),
      scope_show_id: orNull(daemon.receiver_scope_show_id),
      ignored: daemon.receiver_ignored || [],
      radio: {
        channel: orNull(rf.current_channel),
        profile: orNull(rf.sx_profile),
        power_cap_dbm: orNull(rf.tx_power_cap_dbm),
        base_tx_power_dbm: orNull(rf.tx_power_dbm),
        base_rx_gain: orNull(rf.rx_gain),
      },
      config: receiverConfig(receivers, daemonState?.receivers),
    },
    network: accessPoint
      ? { access_point: { channel: orNull(accessPoint.channel), country: orNull(accessPoint.country) } }
      : null,
    cloud: { signed_in: !!cloudAccount?.refresh_token },
    agents: agents
      ? {
        enabled: !!agents.enabled,
        authentication_required: !!agents.required,
        connections: (agents.connections || []).map(({ client, scopes, paused }) => ({
          client, scopes, paused: !!paused,
        })),
      }
      : { enabled: false },
    debug: {
      receiver_timeout_ms: orNull(daemon.receiver_timeout_ms),
      command_response_timeout_ms: orNull(daemon.command_response_timeout_ms),
      clock_sync_interval_ms: orNull(daemon.clock_sync_interval_ms),
      rf_trace_level: orNull(rf.trace_level),
    },
    show: {
      host_audio: {
        enabled: !!audio.enabled,
        device_id: audio.deviceId || 'default',
        latency_ms: audio.deviceLatencyMs ?? 0,
      },
      simulation_previews: typeof browser?.simulation_previews === 'boolean'
        ? browser.simulation_previews : null,
      pre_fire_safety: safetyKnobs(systemConfig?.protocols),
      default_location_set: Number.isFinite(location?.lat) && Number.isFinite(location?.lng),
    },
  };
}

/** The merged system config without the operator's saved location. */
export function redactSystemConfig(config) {
  if (!isObject(config) || config.default_location == null) return config;
  return { ...config, default_location: 'REDACTED' };
}

// receiver_locations maps each receiver to its pin, plus `_meta` (the map view
// and its address) and `_audience`. All of them give away the site. Older shows
// use x/y instead of lat/lng.
const POSITION_KEYS = new Set(['lat', 'lng', 'x', 'y', 'address']);

function withoutPositions(locations) {
  const isText = typeof locations === 'string';
  let parsed = locations;
  if (isText) {
    try { parsed = JSON.parse(locations); } catch { return 'REDACTED'; }
  }
  if (parsed === null) return locations;
  if (!isObject(parsed)) return 'REDACTED';
  const out = Object.fromEntries(Object.entries(parsed).map(([key, pin]) => [
    key,
    isObject(pin)
      ? Object.fromEntries(Object.entries(pin).filter(([k]) => !POSITION_KEYS.has(k)))
      : 'REDACTED',
  ]));
  return isText ? JSON.stringify(out) : out;
}

/**
 * A Show row that is safe to send. Drops the launch code (a plaintext password)
 * and every map position, but keeps which receivers are on the map.
 */
export function redactShow(row) {
  const out = { ...row };
  if (out.authorization_code !== undefined) out.authorization_code = 'REDACTED';
  if (out.receiver_locations != null) out.receiver_locations = withoutPositions(out.receiver_locations);
  return out;
}
