import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSettingsSnapshot, redactShow, redactSystemConfig } from '../src/util/settingsSnapshot.js';

const systemConfig = {
  system: {
    dongle_port: '/dev/ttyACM0', dongle_baud: 115200, dongle_protocol: 'BKYD_TS_HYBRID',
    dongle_link: 'usb', dongle_hub_host: '192.0.2.1', future_token: 'SECRET-system',
    hostAudio: { enabled: true, deviceId: 'plughw:1', deviceLatencyMs: 40, note: 'SECRET-audio' },
  },
  protocols: { BKYD_TS_HYBRID: { label: 'x', config: {
    min_battery_to_fire_pct: 30, require_continuity: false, key: 'SECRET-protocol',
  } } },
  default_location: { lat: 12.345678, lng: -98.765432, zoom: 18, address: 'SECRET-address' },
};

const sources = {
  systemConfig,
  preferences: { led_brightness: 10, rf433_repeat_ct: 8 },
  daemonState: {
    settings: {
      led_brightness: 70, receiver_timeout_ms: 30000, debug_mode: 1, receiver_ignored: ['RX9'],
      rf: { link: 'wireless', addr: '/dev/ttyACM1', current_channel: 85, trace_level: 2 },
    },
    gpio: { overrides: { arm: { active: true, on: false } } },
    receivers: { RX1: { status: { txPowerDbm: -6 } } },
  },
  receivers: [
    { id: 'RX1', type: 'BKYD_TS_24_1', config_data: { fire_duration_ms: 1500, tx_power_dbm: 0, rx_gain: 16 } },
    { id: 'BIL', type: 'BILUSOCN_433_TX_ONLY', config_data: {} },
  ],
  accessPoint: { ssid: 'SECRET-ssid', password: 'SECRET-password', channel: 6, country: 'US' },
  cloudAccount: { email: 'SECRET-email', url: 'x', refresh_token: 'SECRET-refresh', access_token: 'SECRET-access' },
  agents: { enabled: true, required: true, connections: [
    { id: 'SECRET-id', name: 'SECRET-name', client: 'codex', scopes: ['inventory'], paused: false },
  ] },
  browser: { simulation_previews: false, extra: 'SECRET-browser' },
};

test('the snapshot reports the settings menu, preferring what the daemon is using', () => {
  const s = buildSettingsSnapshot(sources);
  assert.equal(s.base.led_brightness, 70);
  assert.equal(s.base.bilusocn_repeats, 8);
  assert.equal(s.base.connection.link, 'wireless');
  assert.equal(s.base.connection.port, '/dev/ttyACM1');
  assert.equal(s.base.connection.hub_host, '192.0.2.1');
  assert.deepEqual(s.base.switch_overrides.arm, { active: true, on: false });
  assert.deepEqual(s.receivers.config, { RX1: { fire_duration_ms: 1500, tx_power_dbm: -6, rx_gain: 16 } });
  assert.deepEqual(s.receivers.ignored, ['RX9']);
  assert.deepEqual(s.network, { access_point: { channel: 6, country: 'US' } });
  assert.deepEqual(s.cloud, { signed_in: true });
  assert.deepEqual(s.agents.connections, [{ client: 'codex', scopes: ['inventory'], paused: false }]);
  assert.equal(s.debug.rf_trace_level, 2);
  assert.deepEqual(s.show, {
    host_audio: { enabled: true, device_id: 'plughw:1', latency_ms: 40 },
    simulation_previews: false,
    pre_fire_safety: { BKYD_TS_HYBRID: { min_battery_to_fire_pct: 30, require_continuity: false } },
    default_location_set: true,
  });
});

test('credentials, names and the saved location never leave', () => {
  const text = JSON.stringify([buildSettingsSnapshot(sources), redactSystemConfig({ default_location: systemConfig.default_location })]);
  assert.doesNotMatch(text, /SECRET|12\.345|98\.765/);
  assert.equal(systemConfig.default_location.lat, 12.345678);
});

test('missing sources still produce a complete snapshot', () => {
  const s = buildSettingsSnapshot({ systemConfig: null, daemonState: null, receivers: [{ error: 'x' }] });
  assert.deepEqual(Object.keys(s), ['base', 'receivers', 'network', 'cloud', 'agents', 'debug', 'show']);
  assert.equal(s.base.led_brightness, null);
  assert.equal(s.show.default_location_set, false);
  assert.deepEqual(s.receivers.config, {});
  assert.deepEqual(buildSettingsSnapshot().cloud, { signed_in: false });
});

test('a show keeps its record but loses its launch code and every map position', () => {
  const locations = {
    _meta: { lat: 12.345678, lng: -98.765432, zoom: 18, address: 'SECRET-address' },
    _audience: { lat: 12.345679, lng: -98.765433 },
    RX1: { lat: 12.345680, lng: -98.765434 },
    RX2: { x: 12.3456, y: 98.7654 },
  };
  const row = {
    id: 7, name: 'Show', authorization_code: 'SECRET-code', display_payload: '[{"zone":"RX1"}]',
    receiver_labels: '{"RX1":"Left"}', receiver_locations: JSON.stringify(locations),
  };
  const kept = { _meta: { zoom: 18 }, _audience: {}, RX1: {}, RX2: {} };
  const safe = redactShow(row);
  assert.deepEqual(safe, { ...row, authorization_code: 'REDACTED', receiver_locations: JSON.stringify(kept) });
  assert.doesNotMatch(JSON.stringify(safe), /SECRET|12\.345|98\.765/);
  assert.equal(row.authorization_code, 'SECRET-code');

  assert.deepEqual(redactShow({ receiver_locations: locations }).receiver_locations, kept);
  assert.equal(redactShow({ receiver_locations: '{"lat":12.345' }).receiver_locations, 'REDACTED');
  assert.deepEqual(redactShow({ id: 1, receiver_locations: null }), { id: 1, receiver_locations: null });
});
