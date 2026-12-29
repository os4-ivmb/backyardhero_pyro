import useStateFields from "@/store/useStateFields";
import useAppStore from "@/store/useAppStore"
import useStateAppStore, { serverElapsedMs, getReceiverTimeoutMs, isLmtOnline } from "@/store/useStateAppStore";
import { asyncAlert, asyncConfirm } from "@/components/common/AsyncPrompt";
import { Badge } from "@/design/Badge";
import { Button } from "@/design/Button";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { 
  MdBatteryFull, 
  MdBatteryAlert, 
  MdBatteryUnknown, 
  MdSignalWifi4Bar, 
  MdSignalWifiOff, 
  MdPlayArrow,
  MdAssignment,
  MdLock,
  MdLockOpen,
  MdRefresh,
  MdWarning,
  MdAdd,
  MdClose,
  MdSettingsBackupRestore,
  MdDelete,
  MdBlock,
} from 'react-icons/md';
import { FaSpinner } from 'react-icons/fa';
import { FaCircleQuestion, FaTriangleExclamation } from 'react-icons/fa6';
import ShowHealth from "../homepanel/ShowHealth";
import ReceiverCueGrid from "./ReceiverCueGrid";
import { cueHasContinuity } from "@/util/receiverCues";
import { isPollableReceiver } from "@/util/receivers";
import { toAsciiDigits } from "@/util/digits";
import {
  SHOW_RECEIVER_STATUS,
  isBilusocnEntry,
  BILUSOCN_ZONE_CUES,
  BILUSOCN_RANGE_STARTS,
  BILUSOCN_RANGE_LEN,
} from "@/util/showReceivers";
import ReceiverLights from "@/components/dmx/ReceiverLights";
import FixtureCheck from "@/components/dmx/FixtureCheck";
import { reportsDmx } from "@/util/dmx";
import useShowReceiverVerification from "@/util/useShowReceiverVerification";
import { fwOutOfDate, latestForBoard, RADIO_LABEL } from "@/util/firmwareVersion";
import { formatTxPower, formatLinkQuality, linkRssiColor, linkWorstRssi, sxProfileLabel, RADIO_SX1280 } from "@/util/radioPower";

// FW_VERSION: Frontend version tracking for ReceiverDisplay component
// v1.0.0: Initial version - Basic receiver display with battery, connectivity, and cue status
// v1.1.0: Added health bar at top of receiver cards displaying successPercent (0-100% with red-to-green gradient)
// v1.2.0: Increased connection timeout threshold from 5 seconds to 10 seconds
// v1.3.0: Added latency scale bar (1s=100%/green, 10s=0%/red) with smooth animations, moved health bar to bottom with percentage text
// v1.4.0: DB-backed receivers; lock-toggle edit mode (label, enable, cue count); per-receiver retry button; daemon reload on save
// v1.5.0: Drop the analog freshness bar in favour of a 3-tone status (green/orange/red) keyed off raw seconds, plus a top-level segmented bar with one segment per enabled receiver.
// v1.5.1: Tighten cue chip sizing and force a 5-wide cue grid on receiver cards.
// v1.5.2: Use px-3 cue chip padding for a little more breathing room inside the 5-wide grid.
// v1.6.0: Receiver-reported config (paired with receiver FW v22+ / dongle FW v16+):
//   * Per-receiver "fetch config" icon button on actively connected cards.
//   * Dropped the manual "# Cues" input -- cues_data is now auto-derived from
//     the receiver's NUM_BOARDS detection (cues_available in the rxcfg
//     response). The card surfaces FW / board version and the live
//     cue-count read so operators have a single source of truth.
// v1.7.0: Add an optional "Force zones" override in the edit panel
//   (multiples of 8, plus "Don't force"). When set, persisted into
//   config_data.force_cues_available; the daemon ignores subsequent
//   NUM_BOARDS reads for the cues_data sync, and the UI displays the
//   forced count with a "(forced)" suffix.
// v1.8.0: Per-receiver "Ignore" toggle on the card action row. An ignored
//   receiver gets no daemon traffic (forgotten on the dongle, skipped by
//   every send path); un-ignoring re-registers it. Locked while a show is
//   staged or loaded. Ignored receivers drop out of the freshness strip,
//   the offline count and the status-bar receiver totals.
// v1.8.1: "Hide Ignored" header checkbox moves ignored receivers into a
//   collapsed "Ignored Receivers" section (locked page only; a staged show's
//   own receivers stay in its grid).
// v1.9.0: Lay out receiver cues in physical eight-output modules.
// v1.10.0: DMX receivers list and edit their lights in place of cues.
// v1.11.0: Show live DMX detection on both cue and DMX receiver cards.
const FW_VERSION = "1.11.0";

// Selectable values for the "Force zones" override on non-Bilusocn
// receivers. 0 means "no override" -- read the receiver's NUM_BOARDS
// detection. The non-zero values are multiples of 8 because every
// physical cue board is 8 outputs (NUM_LEDS = 8 * NUM_BOARDS), so
// forcing a non-multiple has no useful interpretation on the wire.
const FORCE_ZONES_OPTIONS = [0, 8, 16, 24, 32, 40, 48, 56, 64];

// Read the host-side cue-count override out of a receiver row's
// config_data, returning 0 when unset / invalid (the "Don't force"
// option). Only accepts positive integers; the daemon enforces the
// same on persistence.
function getForceCuesAvailable(receiver) {
  const v = receiver?.config_data?.force_cues_available;
  if (v == null) return 0;
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

// "Effective" cue count = forced override (when set) or the
// receiver-reported cues_available. Returns null when neither is
// known (operator hasn't fetched cfg yet AND nothing's pinned).
function effectiveCueCount(receiver) {
  const forced = getForceCuesAvailable(receiver);
  if (forced > 0) return forced;
  const reported = receiver?.cues_available;
  return reported == null ? null : reported;
}

// Discrete freshness tones. Operators were misreading the analog bar as
// "the radio is laggy" when it was just polling cadence; the discrete
// version makes "is this receiver still talking to me?" unambiguous.
//   green : last seen <= 4s
//   orange: 4s < last seen <= 8s
//   red   : last seen > 8s, or no lmt at all
const FRESHNESS_OK_MS   = 4000;
const FRESHNESS_WARN_MS = 8000;
function freshnessTone(freshnessMs) {
  if (freshnessMs == null || !Number.isFinite(freshnessMs)) return 'danger';
  if (freshnessMs <= FRESHNESS_OK_MS)   return 'ok';
  if (freshnessMs <= FRESHNESS_WARN_MS) return 'warn';
  return 'danger';
}
const TONE_DOT_BG = {
  ok:     'bg-green-500',
  warn:   'bg-orange-500',
  danger: 'bg-red-500',
};
const TONE_TEXT = {
  ok:     'text-green-400',
  warn:   'text-orange-400',
  danger: 'text-red-400',
};

// Helper: derive the cue count from a receiver's cues_data map. With the
// current "id-as-zone" convention each receiver has exactly one zone, so we
// just take the length of its first array. This stays consistent with how
// the edit UI writes back changes (1..N under the receiver's id zone).
function cueCountFromCues(cuesObj) {
  if (!cuesObj) return 0;
  const firstZone = Object.keys(cuesObj)[0];
  if (!firstZone) return 0;
  const arr = cuesObj[firstZone];
  return Array.isArray(arr) ? arr.length : 0;
}

function buildCuesData(ident, count) {
  const safe = Math.max(0, Math.min(256, parseInt(count, 10) || 0));
  return { [ident]: Array.from({ length: safe }, (_, i) => i + 1) };
}

// ---------------------------------------------------------------------------
// Bilusocn 4ch (BILUSOCN_433_TX_ONLY) legacy helpers.
//
// New 433MHz zones are configured per-show in the show builder; the
// daemon synthesizes 4-cue receiver rows on the fly at stage time. The
// helpers below only exist to render any pre-rework Bilusocn rows that
// still live in the DB so operators can recognise + delete them.
// ---------------------------------------------------------------------------
const BILUSOCN_TYPE = 'BILUSOCN_433_TX_ONLY';
const DEFAULT_BILUSOCN_ZONE = 1;
const DEFAULT_BILUSOCN_RANGE_START = 1;

function isBilusocnType(type) {
  return type === BILUSOCN_TYPE;
}

// Friendly names for the add-receiver type dropdown. The raw type keys
// (e.g. "BKYD_TS_24_1") are an internal/hardware detail; operators just
// want to pick "BYH Receiver". Falls back to the config-provided label,
// then the raw key.
const TYPE_DISPLAY_LABELS = {
  BKYD_TS_24_1: 'BYH Receiver',
};

function typeDisplayLabel(type, cfgLabel) {
  return TYPE_DISPLAY_LABELS[type] || cfgLabel || type;
}

// Pulls { zone, rangeStart } out of a cues_data map. Falls back to the
// defaults (zone 1, range 1-4) when the map is empty or malformed so the
// edit UI always has sane initial values.
function parseBilusocnCues(cuesObj) {
  if (!cuesObj) {
    return { zone: DEFAULT_BILUSOCN_ZONE, rangeStart: DEFAULT_BILUSOCN_RANGE_START };
  }
  const zoneKey = Object.keys(cuesObj)[0];
  if (!zoneKey) {
    return { zone: DEFAULT_BILUSOCN_ZONE, rangeStart: DEFAULT_BILUSOCN_RANGE_START };
  }
  const zone = parseInt(zoneKey, 10) || DEFAULT_BILUSOCN_ZONE;
  const arr = cuesObj[zoneKey];
  const rangeStart =
    Array.isArray(arr) && arr.length > 0
      ? Number(arr[0]) || DEFAULT_BILUSOCN_RANGE_START
      : DEFAULT_BILUSOCN_RANGE_START;
  return { zone, rangeStart };
}

// Build a cues_data payload of the form { "<zone>": [start, start+1, +2, +3] }.
function buildBilusocnCuesData(zone, rangeStart) {
  const z = Math.max(1, Math.min(256, parseInt(zone, 10) || DEFAULT_BILUSOCN_ZONE));
  const start = parseInt(rangeStart, 10) || DEFAULT_BILUSOCN_RANGE_START;
  return {
    [String(z)]: Array.from({ length: BILUSOCN_RANGE_LEN }, (_, i) => start + i),
  };
}

function SingleReceiver({
  rcv_name,
  receiver,
  showMapping,
  showId,
  receiverLabel,
  // Edit-mode props (all optional)
  editMode = false,
  pendingEdit, // { label?, enabled?, cueCount? } | undefined
  onPendingEditChange, // (id, patch) => void
  onRetry, // (id) => void
  retryBusy = false,
  // Delete (edit-mode only)
  onDelete, // (id) => Promise<void> | void
  deleteBusy = false,
  // Receiver-config fetch (FW v22+ / dongle FW v16+)
  onFetchConfig, // (id) => Promise<void> | void
  fetchConfigBusy = false,
  // When true, render the per-card debug info row (Cues / FW / Board /
  // Fire ms). Off by default to keep the live status grid scannable;
  // toggled from the Receivers page header by the operator.
  debugDisplay = false,
  // Latest published receiver firmware version (from latest.json). Null when
  // unknown (offline / not fetched). Drives the "update available" badge.
  latestFirmware = null,
  // "Ignore" toggle: an ignored receiver gets no traffic from the daemon.
  // `ignoreLockedReason` is set (and the toggle disabled) while a show is
  // staged or loaded.
  ignored = false,
  onToggleIgnore, // (id, nextIgnored) => void
  ignoreBusy = false,
  ignoreLockedReason = null,
}) {
  // The freshness calculation below compares `Date.now()` against
  // `receiver.status.lmt` which the daemon stamps with the Pi's wall
  // clock. On an offline-boot Pi (no NTP, no RTC) that clock can be
  // hours behind the browser, making every lmt look stale. Subscribe
  // to just `_clockOffsetMs` so the calc lives in a single clock domain
  // without triggering a re-render on every state tick.
  const clockOffsetMs = useStateAppStore(
    (s) => s.clockOffsetMs,
  );

  // Defensive: callers occasionally pass undefined when the row they index
  // by `id` doesn't exist in the local `receivers` map (e.g. Bilusocn-zone
  // show entries, which are intentionally not DB-backed and shouldn't reach
  // this component -- see filter on the verification render loop below).
  // Hooks above ran unconditionally so this early return is safe.
  if (!receiver) return null;

  let isSynced = false;
  if(receiver.drift){
    if(receiver.drift < 5000){
      isSynced = true;
    }
  }

  // Calculate battery level from status if available (convert 0–256 into a percentage)
  let batteryLevel;
  if (receiver.status && receiver.status.battery != null) {
    batteryLevel = Math.floor((receiver.status.battery / 256) * 100);
  } else {
    batteryLevel = receiver.battery || "N/A";
  }

  // `freshness` (ms): wall-clock time since the dongle last heard from
  // this receiver. Bounded below by the dongle's TDMA poll cadence
  // (clock_sync_interval_ms / numReceivers). Surfaced only as a tone on
  // the WiFi icon -- the literal number was just visual noise that
  // operators were misreading as RF lag.
  let isConnectionGood;
  let freshness = null;
  if (receiver.status && receiver.status.lmt) {
    freshness = Date.now() - clockOffsetMs - receiver.status.lmt;
    isConnectionGood = (freshness <= getReceiverTimeoutMs());
  } else {
    isConnectionGood = receiver.connectionStatus === "good";
  }
  const tone = freshnessTone(freshness);
  const lfx = freshness != null ? (freshness / 1000).toFixed(1) : "—";

  // Get successPercent for health bar (0-100)
  const successPercent = receiver.status?.successPercent ?? null;
  const healthPercent = successPercent !== null ? Math.max(0, Math.min(100, successPercent)) : null;

  // Determine battery styling and icon based on level
  const batteryClass =
    typeof batteryLevel === 'number'
      ? batteryLevel > 20
        ? 'text-green-400'
        : 'text-red-400'
      : 'text-gray-400';

  const BatteryIcon =
    typeof batteryLevel === 'number'
      ? batteryLevel > 20
        ? MdBatteryFull
        : MdBatteryAlert
      : MdBatteryUnknown;

  // SX1280 link RSSI (dBm), when the receiver reports it. Drives the signal
  // icon's colour (worst direction) and the compact ↓/↑ readout beside it.
  const rssiDown = typeof receiver.status?.rssiDown === 'number' ? receiver.status.rssiDown : null;
  const rssiUp = typeof receiver.status?.rssiUp === 'number' ? receiver.status.rssiUp : null;
  const linkWorst = linkWorstRssi(receiver.status);

  // RF protocol: radio chip, plus the link profile for SX1280.
  const radio = receiver.status?.radio ?? receiver.radio ?? null;
  const radioLabel = radio != null ? (RADIO_LABEL[radio] || `radio ${radio}`) : null;
  const sxProfile = receiver.status?.sxProfile;
  const rfProtocol = radioLabel
    ? (radio === RADIO_SX1280 && sxProfile != null ? `${radioLabel} · ${sxProfileLabel(sxProfile)}` : radioLabel)
    : null;

  const firstZone = Object.keys(receiver.cues || {})[0]
  // Disabled receivers (DB row enabled=false) render at lower opacity even if
  // they happen to have stale status data; they're not being polled.
  const isEnabled = receiver.enabled !== false;
  const dimmed = !isEnabled || ignored || !isConnectionGood;
  const bgColor = "bg-gray-800" + (dimmed ? " opacity-50" : " opacity-100")

  // Pending edit values (fall back to current values on the row).
  const editLabel = pendingEdit?.label !== undefined
    ? pendingEdit.label
    : (receiver.label || rcv_name);
  const editEnabled = pendingEdit?.enabled !== undefined
    ? pendingEdit.enabled
    : isEnabled;
  const editCueCount = pendingEdit?.cueCount !== undefined
    ? pendingEdit.cueCount
    : cueCountFromCues(receiver.cues);

  // Bilusocn 4ch modules have a shared zone and a fixed 4-cue range
  // (dipswitched). Surface the zone + range explicitly instead of "# Cues"
  // since it can never not be 4.
  const isBilusocn = isBilusocnType(receiver.type);
  const bilusocnCurrent = isBilusocn ? parseBilusocnCues(receiver.cues) : null;

  // A receiver with a list of lights, even an empty one, runs DMX.
  const fixtures = pendingEdit?.fixtures !== undefined ? pendingEdit.fixtures : receiver.fixtures;
  const isDmx = Array.isArray(fixtures);
  const dmxDetected = isConnectionGood && !ignored && isPollableReceiver(receiver) && reportsDmx(receiver);

  // Host-side "Force zones" override. 0 means "don't force" (use the
  // receiver-reported cues_available). Pending value falls back to the
  // currently-persisted override.
  const currentForceZones = getForceCuesAvailable(receiver);
  const editForceZones = pendingEdit?.forceZones !== undefined
    ? pendingEdit.forceZones
    : currentForceZones;
  // What the card *thinks* the receiver has, for the non-edit display.
  // Forced value takes precedence; otherwise the receiver-reported
  // cues_available (which may be null when no rxcfg has landed yet).
  const displayCueCount = effectiveCueCount(receiver);
  const isForcedActive = currentForceZones > 0;

  // The retry button is visible whenever the receiver is enabled — it's the
  // only way to recover a pruned receiver without restarting the daemon.
  const showRetry = isEnabled && !ignored && typeof onRetry === 'function';
  const showIgnore = isEnabled && typeof onToggleIgnore === 'function'
    && receiver.type !== 'BILUSOCN_433_TX_ONLY';

  // Firmware freshness. receiver.fw_version is null until a CONFIG_QUERY
  // ("Fetch cfg") lands, so this stays false (no badge) for receivers we
  // haven't queried -- and never shows when we have no latest info (offline).
  //
  // The latest version is per firmware product: os4_receiver for dedicated
  // boards, byh_omni for omnis (receiver.board_type). Unknown board type =>
  // no badge rather than comparing against the wrong product's counter.
  const latestReceiverVersion =
    latestForBoard(latestFirmware, receiver.board_type, "receiver", receiver.status?.radio ?? receiver.radio)?.version ?? null;
  const fwUpdateAvailable = fwOutOfDate(receiver.fw_version, latestReceiverVersion);

  return (
    <div
      className={`border rounded-xl p-4 ${bgColor} text-white shadow-md dark:bg-gray-700 dark:border-gray-600 flex flex-col gap-3 ${isDmx ? "w-[27rem] max-w-full" : "w-72"} relative ${
        isBilusocn ? "border-amber-500/60" : ""
      }`}
    >
      {/* Deprecation banner for legacy Bilusocn rows. New 433MHz zones
          live on the show, not in the receivers DB; we leave existing
          rows visible (read-mostly) so operators can clean them up
          themselves -- delete is the only edit we still allow. See
          `availableTypes` in the parent for the add-side block. */}
      {isBilusocn && (
        <div className="rounded-md border border-amber-500/50 bg-amber-950/40 px-3 py-2 text-xs text-amber-200">
          <div className="font-semibold mb-0.5">Deprecated Bilusocn row</div>
          <div className="text-amber-300/90">
            Bilusocn 433MHz zones are now configured per-show in the show builder
            ("Bilusocn / 433 MHz" tab on Add Receiver/Zone). Delete this row and
            re-add the zone in your shows -- the daemon synthesizes the modules
            ephemerally at stage time.
          </div>
        </div>
      )}

      {/* Keep badges and status together below the name. */}
      <div className="flex flex-wrap items-center gap-1">
        <h2
          className={`flex flex-wrap items-baseline gap-x-2 text-lg font-semibold [overflow-wrap:anywhere] ${fwUpdateAvailable || dmxDetected ? 'w-full' : ''}`}
        >
          {receiverLabel ? (
            <>
              <span>{receiverLabel}</span>
              <span className="text-gray-500 text-sm font-normal">({rcv_name})</span>
            </>
          ) : (
            <span>{rcv_name}</span>
          )}
        </h2>

        {dmxDetected && (
          <Badge
            size="xs"
            tone={isDmx ? "accent" : "warn"}
            className="shrink-0"
            title={isDmx
              ? "The receiver reports a DMX board."
              : "This receiver is in DMX mode and cannot fire cues. Choose Edit → Receiver type → DMX receiver to set up lights."}
          >
            DMX detected
          </Badge>
        )}

        {fwUpdateAvailable && (
          <span
            className="shrink-0 whitespace-nowrap rounded-sm border border-warn/40 bg-warn-bg/60 px-1.5 py-0.5 text-2xs font-medium uppercase tracking-wider text-warn-fg"
            title={`Firmware v${latestReceiverVersion} available (running v${receiver.fw_version}). Update via OTA in Settings → Flash.`}
          >
            Update v{latestReceiverVersion}
          </span>
        )}

        {isConnectionGood ? (
        <div className="ml-auto flex shrink-0 items-center gap-2">
          <span className="flex items-center gap-0.5">
            <BatteryIcon className={batteryClass} />
            <span className="text-xs text-gray-400 tabular-nums">
              {typeof batteryLevel === 'number' ? `${batteryLevel}%` : "N/A"}
            </span>
          </span>

          {/* Connectivity indicator. With SX1280 link RSSI, coloured by the
              weaker direction (green to -75 dBm, amber, red from -88) with a
              compact ↓/↑ dBm readout beside it; otherwise tone-coloured by
              freshness like the segmented strip up top. */}
          {isConnectionGood ? (
            <span
              className="flex items-center gap-0.5"
              title={
                linkWorst != null
                  ? `Link RSSI at the radio chip: ↓ ${rssiDown ?? '—'} dBm (receiver → dongle), ↑ ${rssiUp ?? '—'} dBm (dongle → receiver). Last seen ${lfx}s ago`
                  : `Last seen ${lfx}s ago`
              }
            >
              <MdSignalWifi4Bar
                className={linkWorst != null ? undefined : TONE_TEXT[tone]}
                style={linkWorst != null ? { color: linkRssiColor(linkWorst) } : undefined}
              />
              {linkWorst != null && (
                <span className="flex flex-col text-[10px] leading-[1.1] tabular-nums">
                  <span style={{ color: linkRssiColor(rssiDown) }} className={rssiDown == null ? 'text-gray-500' : undefined}>
                    ↓{rssiDown ?? '—'}
                  </span>
                  <span style={{ color: linkRssiColor(rssiUp) }} className={rssiUp == null ? 'text-gray-500' : undefined}>
                    ↑{rssiUp ?? '—'}
                  </span>
                </span>
              )}
            </span>
          ) : (
            <MdSignalWifiOff className="text-red-400" />
          )}

          {/* New Status Icons */}
          {receiver.status && (
            <>
              {/* Loading Icon */}
              <FaSpinner
                className={
                  receiver.status.showId === showId && receiver.status.loadComplete
                    ? "text-green-400"
                    : "text-gray-400"
                }
                title="Loading Status"
              />
              {/* Start Ready Icon */}
              <MdPlayArrow
                className={
                  receiver.status.startReady ? "text-green-400" : "text-gray-400"
                }
                title="Start Ready"
              />
            </>
          )}
        </div>
        ):(
          <div className="ml-auto whitespace-nowrap text-sm text-red-400">
            {receiver.type && receiver.type[0] == 'B'
              ? ''
              : (!isEnabled ? 'Disabled' : ignored ? <span className="text-amber-400">Ignored</span> : 'Not Connected')}
          </div>
        )}
      </div>

      {/* Per-card action row: retry connection + fetch receiver config.
          Both are always available when enabled (even when edit mode is
          locked) so a pruned receiver can be re-added on the fly and an
          operator can refresh the rxcfg snapshot mid-show without
          touching anything else. Hidden for one-way TX-only types --
          there's nothing to poll, no rxcfg to fetch. */}
      {(showRetry || showIgnore) && receiver.type !== 'BILUSOCN_433_TX_ONLY' && (
        <div className="flex gap-2">
          {/* Ignore toggle: stops every poll, status request and connection
              attempt to this receiver. Locked while a show is staged so a
              show's receiver set can't change under it. */}
          {showIgnore && (
            <Button
              type="button"
              size="xs"
              variant={ignored ? "warn" : "subtle"}
              leading={<MdBlock className={ignoreBusy ? 'animate-pulse' : ''} />}
              aria-pressed={ignored}
              disabled={ignoreBusy || !!ignoreLockedReason}
              onClick={() => onToggleIgnore(rcv_name, !ignored)}
              title={
                ignoreLockedReason
                  ? `Can't change while ${ignoreLockedReason}. Unstage the show first.`
                  : ignored
                    ? 'Ignored: the base sends this receiver nothing. Click to reconnect it.'
                    : 'Ignore this receiver: stop all polling and connection attempts to it'
              }
            >
              {ignored ? 'Ignored' : 'Ignore'}
            </Button>
          )}
          {showRetry && typeof onFetchConfig === 'function' && (
            <Button
              type="button"
              size="xs"
              variant="subtle"
              leading={<MdSettingsBackupRestore className={fetchConfigBusy ? 'animate-spin' : ''} />}
              disabled={fetchConfigBusy || !isConnectionGood}
              onClick={() => onFetchConfig(rcv_name)}
              title={
                isConnectionGood
                  ? 'Fetch receiver config (NUM_BOARDS, fire duration, FW)'
                  : 'Receiver is not connected'
              }
            >
              Fetch cfg
            </Button>
          )}
          {showRetry && (
            <Button
              type="button"
              size="xs"
              variant="subtle"
              leading={<MdRefresh className={retryBusy ? 'animate-spin' : ''} />}
              className="ml-auto"
              disabled={retryBusy}
              onClick={() => onRetry(rcv_name)}
              title="Retry connection (re-register with base)"
            >
              Retry
            </Button>
          )}
        </div>
      )}

      {/* Receiver-reported config snapshot. Shown when we've gotten at
          least one CONFIG_RESPONSE for this receiver OR an operator
          has pinned a force_cues_available override (the override is
          authoritative even before the first rxcfg lands).
          Hidden in edit mode because the edit panel surfaces the same
          numbers in a writable shape. Also hidden unless the operator
          toggles "Debug Display" up top -- on a busy show the row is
          mostly noise once you've verified it once. */}
      {!editMode && debugDisplay && (receiver.cues_available != null || isForcedActive) && (
        <div className="text-xs text-gray-400 flex flex-wrap gap-x-3 gap-y-1">
          <span>
            Cues: <span className="text-gray-200">{displayCueCount ?? '—'}</span>
            {isForcedActive && (
              <span
                className="text-amber-400 ml-1"
                title={
                  receiver.cues_available != null
                    ? `Receiver reports ${receiver.cues_available} cues; host forced to ${currentForceZones}`
                    : `Host forced to ${currentForceZones} cues (receiver hasn't reported yet)`
                }
              >
                (forced)
              </span>
            )}
          </span>
          {receiver.fw_version != null && (
            <span>FW <span className="text-gray-200">v{receiver.fw_version}</span></span>
          )}
          {receiver.board_version != null && (
            <span>
              Board <span className="text-gray-200">v{receiver.board_version}</span>
              {receiver.board_type === 1 && <span className="text-gray-200"> (omni)</span>}
            </span>
          )}
          {rfProtocol && (
            <span>
              Radio <span className="text-gray-200">{rfProtocol}</span>
            </span>
          )}
          {receiver.config_data?.fire_duration_ms != null && (
            <span>
              Fire <span className="text-gray-200">{receiver.config_data.fire_duration_ms}ms</span>
            </span>
          )}
          {receiver.config_data?.rf_channel != null && (
            <span>
              RF <span className="text-gray-200">
                ch {receiver.config_data.rf_channel}
                {receiver.config_data.rf_system_id ? ` / sys ${receiver.config_data.rf_system_id}` : ''}
              </span>
            </span>
          )}
          {receiver.config_data?.tx_power_dbm != null && (
            <span>
              TX <span className="text-gray-200">
                {formatTxPower(radio ?? 0, receiver.config_data.tx_power_dbm)}
              </span>
            </span>
          )}
          {linkWorst != null && (
            <span title="SX1280 signal at the radio chip: ↓ receiver to dongle (as the dongle hears it), ↑ dongle to receiver (as the receiver hears it, receiver FW v45+). Smoothed.">
              Link <span className="text-gray-200">
                {formatLinkQuality(receiver.status)}
              </span>
            </span>
          )}
        </div>
      )}

      {/* Cues Section. For Bilusocn the zone is independent of ident, so
          surface it in the header to disambiguate sibling modules sharing
          the same zone. */}
      {isDmx ? (
        <div className="space-y-2">
          <b className="block text-gray-300">DMX fixtures</b>
          <ReceiverLights
            id={rcv_name}
            label={receiverLabel || receiver.label || rcv_name}
            receiver={receiver}
            fixtures={fixtures}
            online={isConnectionGood && !ignored}
            editMode={editMode}
            onChange={(next) => onPendingEditChange?.(rcv_name, { fixtures: next })}
          />
        </div>
      ) : <div className="space-y-2">
        <b className="block text-gray-300">
          {isBilusocn && firstZone
            ? `Zone ${firstZone} • Cues ${bilusocnCurrent.rangeStart}-${bilusocnCurrent.rangeStart + BILUSOCN_RANGE_LEN - 1}`
            : 'Cues'}
        </b>
        <ReceiverCueGrid
          cues={receiver.cues?.[firstZone]}
          continuity={receiver.status?.continuity}
          itemsByTarget={showMapping?.[firstZone]}
          zone={firstZone}
        />
      </div>}

      {/* Health Bar - Muted at bottom */}
      {healthPercent !== null && (
        <div className="relative w-full mt-2">
          {/* Percentage text above the bar end */}
          <div
            className="absolute text-xs text-gray-500 -top-4 transition-all duration-300 ease-out"
            style={{
              left: `${healthPercent}%`,
              transform: 'translateX(-50%)'
            }}
          >
            {healthPercent}%
          </div>
          {/* Health bar */}
          <div className="w-full h-1 bg-gray-700 rounded-full overflow-hidden opacity-80">
            <div
              className="h-full transition-all duration-300 ease-out"
              style={{
                width: `${healthPercent}%`,
                backgroundColor: healthPercent >= 50 
                  ? `rgba(${Math.floor(225 * (1 - (healthPercent - 50) / 50))}, 225, 0, 0.85)` 
                  : `rgba(225, ${Math.floor(225 * (healthPercent / 50))}, 0, 0.85)`
              }}
              title={`Success Rate: ${healthPercent}%`}
            />
          </div>
        </div>
      )}

      {/* Edit panel — only rendered while the page is unlocked. All inputs
          are uncontrolled-style: we forward changes up via onPendingEditChange
          so the parent can stage them and surface the dirty indicator. */}
      {editMode && (
        <div className="mt-3 pt-3 border-t border-gray-600 flex flex-col gap-2 text-sm">
          <label className="flex items-center gap-2 text-gray-200">
            <input
              type="checkbox"
              checked={editEnabled}
              onChange={(e) =>
                onPendingEditChange?.(rcv_name, { enabled: e.target.checked })
              }
              className="h-4 w-4"
            />
            <span>Enabled (poll from base)</span>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs text-gray-400">Label</span>
            <input
              type="text"
              value={editLabel}
              onChange={(e) =>
                onPendingEditChange?.(rcv_name, { label: e.target.value })
              }
              className="w-full px-2 py-1 rounded bg-gray-900 border border-gray-600 text-white"
              placeholder={rcv_name}
            />
          </label>
          {!isBilusocn && (
            <label className="flex flex-col gap-1">
              <span className="text-xs text-gray-400">Receiver type</span>
              <select
                value={isDmx ? "dmx" : "cue"}
                onChange={(e) => onPendingEditChange?.(rcv_name, {
                  fixtures: e.target.value === "dmx" ? receiver.fixtures || [] : null,
                })}
                className="px-2 py-1 rounded bg-gray-900 border border-gray-600 text-white text-xs"
              >
                <option value="cue">Cue receiver</option>
                <option value="dmx">DMX receiver</option>
              </select>
              {!isDmx && receiver.fixtures?.length ? (
                <span className="text-xs text-amber-300">Saving removes its list of fixtures.</span>
              ) : null}
            </label>
          )}
          {isDmx ? null : isBilusocn ? (
            // Legacy Bilusocn rows are read-mostly: the only edit we
            // still surface in the locked panel is enable/disable +
            // label (above) so operators can quiet them while they
            // migrate. Zone / range edits are intentionally gone --
            // delete the row and re-add the zone in the show builder.
            <div className="rounded border border-amber-500/40 bg-amber-950/30 px-3 py-2 text-xs text-amber-200">
              Zone <span className="num text-amber-100">{bilusocnCurrent?.zone ?? '—'}</span>{' '}
              · cues{' '}
              <span className="num text-amber-100">
                {bilusocnCurrent?.rangeStart ?? '—'}-
                {bilusocnCurrent
                  ? bilusocnCurrent.rangeStart + BILUSOCN_RANGE_LEN - 1
                  : '—'}
              </span>
              <div className="mt-1 text-amber-300/80">
                Editing zone / dipswitch range is no longer supported here.
                Delete this row and re-add the zone in the show builder.
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-1">
              <span className="text-xs text-gray-400">Force zones (optional)</span>
              <select
                value={editForceZones}
                onChange={(e) =>
                  onPendingEditChange?.(rcv_name, {
                    forceZones: parseInt(e.target.value, 10) || 0,
                  })
                }
                className="px-2 py-1 rounded bg-gray-900 border border-gray-600 text-white text-xs"
              >
                {FORCE_ZONES_OPTIONS.map((n) => (
                  <option key={n} value={n}>
                    {n === 0 ? "Don't force" : `${n} cues`}
                  </option>
                ))}
              </select>
              <span className="text-xs text-gray-500">
                {receiver.cues_available != null ? (
                  <>
                    Receiver reports{' '}
                    <span className="text-gray-300">{receiver.cues_available}</span>{' '}
                    cues from NUM_BOARDS detection.
                  </>
                ) : (
                  <>
                    Receiver hasn't reported yet -- click "Fetch cfg" once it's online.
                  </>
                )}
                {' '}When forced, the host treats this receiver as having exactly
                that many cues regardless of what cfg fetch returns.
              </span>
            </div>
          )}

          {/* Delete: removes the row from the DB outright. Only surfaced
              while unlocked. The parent confirms, deletes, drops any
              staged edits, and reloads the dongle's poll list. */}
          {typeof onDelete === 'function' && (
            <button
              type="button"
              disabled={deleteBusy}
              onClick={() => onDelete(rcv_name)}
              className={`mt-1 flex items-center justify-center gap-1 px-2 py-1.5 text-xs rounded
                ${deleteBusy
                  ? 'bg-red-900/50 text-red-300 cursor-wait'
                  : 'bg-red-700 hover:bg-red-600 text-white'}`}
              title="Delete this receiver permanently"
            >
              <MdDelete className={deleteBusy ? 'animate-pulse' : ''} />
              {deleteBusy ? 'Deleting…' : 'Delete receiver'}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

// Placeholder tile rendered in place of a real receiver card when the show
// references a receiver that doesn't currently exist on the system, or one
// that has been disabled. Operators see one of these per problem so the
// remediation path (Receivers admin → add/enable) is obvious without
// having to cross-reference the show data.
function ErrorReceiverTile({ entry, kind }) {
  const icon =
    kind === SHOW_RECEIVER_STATUS.MISSING ? (
      <FaCircleQuestion className="text-red-400" size={28} />
    ) : (
      <FaTriangleExclamation className="text-red-400" size={28} />
    );
  const title = entry.label ? `${entry.label} (${entry.id})` : entry.id;
  const message =
    kind === SHOW_RECEIVER_STATUS.MISSING
      ? "Not on this system."
      : "Disabled.";
  const hint =
    kind === SHOW_RECEIVER_STATUS.MISSING
      ? "Add it on the Receivers page (or remove it from the show)."
      : "Re-enable it to load this show.";
  return (
    <div className="border rounded-xl p-4 bg-gray-800 text-white shadow-md border-red-500/70 flex flex-col gap-3 w-72 relative">
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-semibold">
          <span>{title}</span>
        </h2>
        {icon}
      </div>
      <div className="text-sm text-red-300">
        <div className="font-medium">{message}</div>
        <div className="text-xs text-red-300/80 mt-1">{hint}</div>
      </div>
      <div className="text-xs text-gray-500">
        Show expects {entry.cues} cue{entry.cues === 1 ? "" : "s"}.
      </div>
    </div>
  );
}

// Show-owned Bilusocn 433MHz zone tile. Unlike DB-backed receivers, these
// entries live entirely on the show row (kind: 'bilusocn', id = zone number
// as string) -- the daemon synthesizes ephemeral 4-cue receiver rows at
// stage time, one per dipswitch range tiling the 12-cue zone. There is no
// live status to surface here (no battery, no drift, no continuity --
// one-way TX), so the tile visualises only the physical 4-cue module ranges
// that this show actually uses.
function BilusocnZoneTile({ entry, items = [] }) {
  const zone = String(entry.id);
  const label = entry.label || `Bilusocn zone ${zone}`;
  const [popup, setPopup] = useState(null);
  const tileRef = useRef(null);
  const assignedItemsByTarget = useMemo(() => {
    const out = {};
    for (const item of items) {
      if (!item || String(item.zone) !== zone) continue;
      const target = parseInt(item.target, 10);
      if (Number.isFinite(target) && target > 0) {
        out[target] = item;
      }
    }
    return out;
  }, [items, zone]);
  const usedRanges = BILUSOCN_RANGE_STARTS
    .map((start) => {
      const targets = Array.from(
        { length: BILUSOCN_RANGE_LEN },
        (_, i) => start + i,
      );
      return { start, targets };
    })
    .filter(({ targets }) => targets.some((target) => assignedItemsByTarget[target]));

  const handleTargetClick = (target, item, event) => {
    if (!item) {
      setPopup(null);
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    const containerRect = tileRef.current.getBoundingClientRect();
    setPopup({
      target,
      item,
      position: {
        top: rect.top - containerRect.top,
        left: rect.left - containerRect.left + rect.width / 2,
      },
    });
  };

  return (
    <div
      ref={tileRef}
      className="border rounded-xl p-4 bg-gray-800 text-white shadow-md border-amber-500/60 flex flex-col gap-3 w-72 relative"
    >
      <div className="flex items-start justify-between gap-2">
        <h2 className="text-lg font-semibold leading-tight">
          <span>{label}</span>
        </h2>
        <span className="shrink-0 rounded-md border border-amber-500/50 bg-amber-950/40 px-2 py-1 text-[10px] font-semibold uppercase tracking-wide text-amber-200">
          Bilusocn
        </span>
      </div>
      <div className="text-xs text-amber-200/90">
        Show-owned 433MHz zone · one-way TX
      </div>
      <div>
        <div className="text-xs text-gray-400 mb-1">
          Zone {zone} · {usedRanges.length || 0}/{BILUSOCN_RANGE_STARTS.length} modules used
        </div>
        {usedRanges.length > 0 ? (
          <div className="flex flex-col gap-2">
            {usedRanges.map(({ start, targets }) => (
              <div
                key={start}
                className="rounded-md border border-amber-500/30 bg-gray-900/50 px-2 py-2"
              >
                <div className="mb-2 flex items-center justify-between text-[10px] uppercase tracking-wide text-amber-200/70">
                  <span>Module</span>
                  <span className="font-mono text-xs normal-case tracking-normal text-white">
                    {start}-{start + BILUSOCN_RANGE_LEN - 1}
                  </span>
                </div>
                <div className="grid grid-cols-4 gap-2">
                  {targets.map((target) => {
                    const item = assignedItemsByTarget[target];
                    return (
                      <div
                        key={target}
                        className={`h-9 rounded-lg text-sm text-black flex items-center justify-center ${
                          item
                            ? "bg-amber-300 ring-2 ring-purple-700 cursor-pointer"
                            : "bg-amber-100/70 cursor-default"
                        }`}
                        onClick={(e) => handleTargetClick(target, item, e)}
                        title={item?.name || `Cue ${target}`}
                      >
                        {target}
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="rounded-md border border-gray-700 bg-gray-900/50 px-3 py-2 text-xs text-gray-500">
            No cues assigned in this show.
          </div>
        )}
      </div>
      <div className="text-[11px] text-gray-500 leading-snug">
        Owned by the staged show. The daemon spins up ephemeral receiver
        rows for used module ranges at stage time, so there's nothing to
        verify against the DB.
      </div>
      {popup && (
        <div
          className="absolute bg-gray-700 text-white p-4 rounded-md shadow-lg border border-gray-500"
          style={{
            top: `${popup.position.top}px`,
            left: `${popup.position.left}px`,
            transform: "translate(-50%, -100%)",
            zIndex: 10,
          }}
        >
          <h4 className="text-sm font-semibold">{popup.item.name}</h4>
          {popup.item.image && (
            <img
              src={popup.item.image}
              alt={popup.item.name}
              className="mt-2 w-24 h-24 object-cover rounded-md"
            />
          )}
          <button
            className="mt-2 px-2 py-1 text-sm bg-red-500 rounded-md hover:bg-red-600"
            onClick={() => setPopup(null)}
          >
            Close
          </button>
        </div>
      )}
    </div>
  );
}

export default function ReceiverDisplay({ setCurrentTab }) {
    const {
      stagedShow,
      systemConfig,
      receivers: dbReceivers,
      fetchReceivers,
      createReceiver,
      updateReceiver,
      deleteReceiver,
      reloadReceiversOnDaemon,
      retryReceiver,
      setReceiverIgnored,
      fetchReceiverConfig,
      latestFirmware,
      stagedShowId,
      saveConsoleSettings,
    } = useAppStore();
    const stateData = useStateFields([
      "fw_state.receivers",
      "fw_state.show_loaded",
      "fw_state.settings.receiver_ignored",
      "fw_state.settings.receiver_scope",
    ])
    // Receivers the daemon has been told to leave alone (published list).
    const ignoredReceivers = stateData.fw_state?.settings?.receiver_ignored;
    const ignoredSet = useMemo(
      () => new Set(Array.isArray(ignoredReceivers) ? ignoredReceivers : []),
      [ignoredReceivers]
    );
    // Latest published firmware (all products), surfaced per-card as an
    // "update available" badge; each card picks its own product from its
    // board type. Null entries when offline / not yet fetched (no badge).
    const [ targetRcvMap, setTargetRcvMap ] = useState({});
    const [showUnusedReceivers, setShowUnusedReceivers] = useState(false);
    const [showDisabledReceivers, setShowDisabledReceivers] = useState(false);
    const [receiverLabels, setReceiverLabels] = useState({});

    // "Debug Display" toggle. Persisted to localStorage so the operator
    // doesn't have to re-enable it after every page navigation. When on,
    // each card shows a Cues / FW / Board / Fire row pulled from the
    // receiver's last rxcfg response. Off by default -- the row is
    // mostly noise once the fleet has been verified, and the live
    // status icons + cue grid carry the day-to-day signal.
    const [debugDisplay, setDebugDisplay] = useState(() => {
      if (typeof window === 'undefined') return false;
      try { return window.localStorage.getItem('byh.receivers.debugDisplay') === '1'; }
      catch { return false; }
    });
    useEffect(() => {
      if (typeof window === 'undefined') return;
      try { window.localStorage.setItem('byh.receivers.debugDisplay', debugDisplay ? '1' : '0'); }
      catch { /* localStorage unavailable -- ignore */ }
    }, [debugDisplay]);

    // "Hide Ignored" toggle, persisted like Debug Display. When on, ignored
    // receivers move out of the live grid into a collapsed section below.
    const [hideIgnored, setHideIgnored] = useState(() => {
      if (typeof window === 'undefined') return false;
      try { return window.localStorage.getItem('byh.receivers.hideIgnored') === '1'; }
      catch { return false; }
    });
    useEffect(() => {
      if (typeof window === 'undefined') return;
      try { window.localStorage.setItem('byh.receivers.hideIgnored', hideIgnored ? '1' : '0'); }
      catch { /* localStorage unavailable -- ignore */ }
    }, [hideIgnored]);
    const [showIgnoredReceivers, setShowIgnoredReceivers] = useState(false);

    // Show-level verification. When a show is staged this drives the
    // top-level error grid (one tile per receiver entry, colour-coded by
    // status) plus the menu-bar X badge in the parent shell.
    const verification = useShowReceiverVerification();

    // Edit-mode state
    const [unlocked, setUnlocked] = useState(false);
    // pendingEdits: { [rcvId]: { label?, enabled?, cueCount? } }
    const [pendingEdits, setPendingEdits] = useState({});
    const [savingEdits, setSavingEdits] = useState(false);
    const [retryBusy, setRetryBusy] = useState({}); // { [rcvId]: true }
    const [fetchConfigBusy, setFetchConfigBusy] = useState({}); // { [rcvId]: true }
    const [deleteBusy, setDeleteBusy] = useState({}); // { [rcvId]: true }

    // Add-receiver form state. Controlled inputs live here so the form
    // survives editing surrounding cards. The form is only rendered when the
    // page is unlocked (see render below).
    const [addFormOpen, setAddFormOpen] = useState(false);
    const [addForm, setAddForm] = useState({
      id: "",
      label: "",
      type: "",
      cueCount: 8,
      dmx: false,
    });
    const [addBusy, setAddBusy] = useState(false);
    const [addError, setAddError] = useState(null);

    // Load receivers from DB on mount (and once whenever the page is
    // mounted) so the edit UI always reflects the current persisted state.
    useEffect(() => {
      fetchReceivers().catch((e) => console.error('fetchReceivers failed:', e));
    }, [fetchReceivers]);

    // Load receiver labels from show data
    useEffect(() => {
      if (stagedShow?.receiverLabels) {
        setReceiverLabels(stagedShow.receiverLabels);
      } else if (stagedShow?.receiver_labels) {
        try {
          const parsedLabels = JSON.parse(stagedShow.receiver_labels);
          setReceiverLabels(parsedLabels);
        } catch (e) {
          console.error('Failed to parse receiver_labels for show:', stagedShow.id, e);
        }
      } else {
        setReceiverLabels({});
      }
    }, [stagedShow]);

    // Merge DB receivers (definition: cues, label, type, enabled) with the
    // live status payload from the daemon (battery, lmt, continuity, ...).
    // The DB is iterated as the canonical list — fw_state status is overlaid
    // when present.
    const receivers = useMemo(() => {
      const defs =
        dbReceivers && Object.keys(dbReceivers).length > 0
          ? dbReceivers
          : systemConfig?.receivers;
      const live = stateData.fw_state?.receivers || {};
      const out = {};
      for (const id of Object.keys(defs || {})) {
        const def = defs[id];
        const liveRow = live[id] || {};
        out[id] = {
          ...def,
          // Status / drift come from the daemon's broadcast.
          status: liveRow.status,
          drift: liveRow.drift,
          dmx: liveRow.dmx,
          // Keep cues from the DB definition, not from the live row, so cue
          // edits show immediately in edit mode without waiting for a daemon
          // reload.
          cues: def.cues,
          // Pass the receiver's current `enabled` flag through (the
          // SingleReceiver component dims when disabled).
          enabled: def.enabled,
          ignored: ignoredSet.has(id),
        };
        // An ignored receiver isn't polled; don't show its last status.
        if (out[id].ignored) {
          out[id].status = undefined;
          out[id].drift = undefined;
          out[id].dmx = undefined;
        }
      }
      return out;
    }, [dbReceivers, systemConfig?.receivers, stateData.fw_state?.receivers, ignoredSet]);

    useEffect(() => {
      // Build a lookup table for zones and targets to receivers
      const lookupTable = {};
      Object.keys(receivers).forEach((receiverKey) => {
        const receiver = receivers[receiverKey];
        if (!receiver?.cues) return;
        Object.keys(receiver.cues).forEach((zoneKey) => {
          receiver.cues[zoneKey].forEach((target) => {
            lookupTable[`${zoneKey}:${target}`] = receiverKey;
          });
        });
      });

      // If stagedShow exists, process display_payload
      if (stagedShow?.items) {
        const map = {};
        stagedShow.items.forEach((payloadItem) => {
          const { itemId, zone, target } = payloadItem;
          const receiverKey = lookupTable[`${zone}:${target}`];
          if (receiverKey) {
            if (!map[receiverKey]) map[receiverKey] = {};
            if (!map[receiverKey][zone]) map[receiverKey][zone] = {};
            map[receiverKey][zone][target] = payloadItem;
          }
        });
        setTargetRcvMap(map);
      } else {
        setTargetRcvMap({});
      }
    }, [receivers, stagedShow]);

    // Edit-mode helpers ------------------------------------------------------
    const isShowLoaded = !!stateData.fw_state?.show_loaded;
    const hasPendingEdits = Object.keys(pendingEdits).length > 0;

    const handlePendingEditChange = useCallback((id, patch) => {
      setPendingEdits((prev) => {
        const next = { ...prev };
        const merged = { ...(next[id] || {}), ...patch };
        // If the merged edit equals the current persisted state, drop the
        // entry so the dirty indicator clears when the user reverts manually.
        const def = dbReceivers?.[id];
        if (def) {
          const currentLabel = def.label || id;
          const currentEnabled = def.enabled !== false;
          const currentCueCount = cueCountFromCues(def.cues);
          const currentForceZones = getForceCuesAvailable(def);
          const noLabelChange = merged.label === undefined || merged.label === currentLabel;
          const noEnabledChange = merged.enabled === undefined || merged.enabled === currentEnabled;
          const noCueChange = merged.cueCount === undefined || merged.cueCount === currentCueCount;
          const noForceChange =
            merged.forceZones === undefined || merged.forceZones === currentForceZones;
          // Bilusocn has separate zone+rangeStart fields. For BYH receivers
          // these stay undefined, so the checks below are no-ops.
          const bilusocnCurrent = isBilusocnType(def.type) ? parseBilusocnCues(def.cues) : null;
          const noZoneChange = merged.zone === undefined
            || (bilusocnCurrent && merged.zone === bilusocnCurrent.zone);
          const noRangeChange = merged.rangeStart === undefined
            || (bilusocnCurrent && merged.rangeStart === bilusocnCurrent.rangeStart);
          const noFixtureChange = merged.fixtures === undefined
            || JSON.stringify(merged.fixtures) === JSON.stringify(def.fixtures ?? null);
          if (
            noFixtureChange &&
            noLabelChange &&
            noEnabledChange &&
            noCueChange &&
            noForceChange &&
            noZoneChange &&
            noRangeChange
          ) {
            delete next[id];
            return next;
          }
        }
        next[id] = merged;
        return next;
      });
    }, [dbReceivers]);

    const handleRetry = useCallback(async (id) => {
      setRetryBusy((prev) => ({ ...prev, [id]: true }));
      try {
        await retryReceiver(id);
      } catch (e) {
        console.error('Retry failed', e);
      } finally {
        // Brief debounce so the spinning icon is visible even on a fast queue.
        setTimeout(() => {
          setRetryBusy((prev) => {
            const next = { ...prev };
            delete next[id];
            return next;
          });
        }, 800);
      }
    }, [retryReceiver]);

    // Ignore toggle. Locked while a show is staged (client-side staging, the
    // daemon's published scope) or loaded; the daemon enforces the same.
    const ignoreLockedReason =
      isShowLoaded ? 'a show is loaded'
      : (stagedShowId != null || verification.hasStagedShow
         || stateData.fw_state?.settings?.receiver_scope != null) ? 'a show is staged'
      : null;
    // { [rcvId]: targetIgnored } until the daemon's published list agrees.
    const [ignoreBusy, setIgnoreBusy] = useState({});
    useEffect(() => {
      setIgnoreBusy((prev) => {
        const ids = Object.keys(prev).filter((id) => ignoredSet.has(id) !== prev[id]);
        return ids.length === Object.keys(prev).length
          ? prev
          : Object.fromEntries(ids.map((id) => [id, prev[id]]));
      });
    }, [ignoredSet]);
    const handleToggleIgnore = useCallback(async (id, nextIgnored) => {
      if (ignoreLockedReason) return;
      setIgnoreBusy((prev) => ({ ...prev, [id]: nextIgnored }));
      const clear = () => setIgnoreBusy((prev) => {
        if (!(id in prev)) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
      try {
        await setReceiverIgnored(id, nextIgnored);
        // Fallback if the daemon refuses or the state broadcast is slow.
        setTimeout(clear, 5000);
      } catch (e) {
        console.error('Ignore toggle failed', e);
        clear();
      }
    }, [ignoreLockedReason, setReceiverIgnored]);

    // Clock skew between this host and the daemon's broadcast timestamps.
    // Mirrors the per-card calc in SingleReceiver so "offline" here agrees
    // with the WiFi-icon tone the operator sees on each card.
    const clockOffsetMs = useStateAppStore((s) => s.clockOffsetMs);

    // A receiver is "connected" if the dongle heard from it within the
    // configured receiver timeout; otherwise it's dead/offline (same rule
    // as the card).
    const isReceiverConnected = useCallback((receiver) => {
      if (receiver?.status?.lmt) {
        return (Date.now() - clockOffsetMs - receiver.status.lmt) <= getReceiverTimeoutMs();
      }
      return receiver?.connectionStatus === "good";
    }, [clockOffsetMs]);

    // Enabled, two-way receivers that are currently dead/offline. TX-only
    // modules are excluded (they can never report status, so they'd always
    // look "offline" and Retry is a no-op for them).
    const offlineReceiverIds = useMemo(() => {
      return Object.keys(receivers).filter((id) => {
        const r = receivers[id];
        if (!isPollableReceiver(r) || r.ignored) return false;
        return !isReceiverConnected(r);
      });
    }, [receivers, isReceiverConnected]);

    // Bulk "retry connection" for every offline receiver in one click. Each
    // retry just enqueues a re-registration on the daemon, so we fire them
    // together and let the dongle work the queue.
    const [bulkRetryBusy, setBulkRetryBusy] = useState(false);
    const handleRefreshOffline = useCallback(async () => {
      const ids = offlineReceiverIds;
      if (ids.length === 0 || bulkRetryBusy) return;
      setBulkRetryBusy(true);
      setRetryBusy((prev) => {
        const next = { ...prev };
        ids.forEach((id) => { next[id] = true; });
        return next;
      });
      try {
        await Promise.allSettled(ids.map((id) => retryReceiver(id)));
      } finally {
        // Brief debounce so the spinning icons stay visible on a fast queue.
        setTimeout(() => {
          setRetryBusy((prev) => {
            const next = { ...prev };
            ids.forEach((id) => { delete next[id]; });
            return next;
          });
          setBulkRetryBusy(false);
        }, 800);
      }
    }, [offlineReceiverIds, bulkRetryBusy, retryReceiver]);

    // Delete a receiver outright (edit-mode only). Confirms first, drops
    // any staged edits for the now-gone row, then reloads the daemon's
    // poll list so the dongle stops polling it immediately.
    const handleDelete = useCallback(async (id) => {
      const def = dbReceivers?.[id];
      const label = def?.label || id;
      if (
        !(await asyncConfirm({
          message: `Delete receiver "${label}" (${id})?\n\nThis permanently removes it from the system.`,
          destructive: true,
        }))
      ) {
        return;
      }
      setDeleteBusy((prev) => ({ ...prev, [id]: true }));
      try {
        await deleteReceiver(id);
        // Discard any pending edit staged for the row we just removed so the
        // dirty indicator doesn't dangle on a non-existent receiver.
        setPendingEdits((prev) => {
          if (!prev[id]) return prev;
          const next = { ...prev };
          delete next[id];
          return next;
        });
        // Reconcile the dongle's poll list right away.
        await reloadReceiversOnDaemon();
      } catch (e) {
        console.error('Delete failed', e);
      } finally {
        setDeleteBusy((prev) => {
          const next = { ...prev };
          delete next[id];
          return next;
        });
      }
    }, [deleteReceiver, dbReceivers, reloadReceiversOnDaemon]);

    // Fire a CONFIG_QUERY at one receiver and re-pull the DB after a
    // short delay so the new fw / cues_available / fire_duration_ms
    // surface in the UI without the operator having to refresh.
    //
    // 1.5s is enough for: dongle to dispatch the query+followup
    // (~50ms), receiver to respond (~10ms), daemon to ingest +
    // sqlite-write (~50ms), state file flush (debounced to <500ms).
    // The fetchReceivers GET reads straight from SQLite so it's
    // authoritative even before the broadcast state file catches up.
    const handleFetchConfig = useCallback(async (id) => {
      setFetchConfigBusy((prev) => ({ ...prev, [id]: true }));
      try {
        await fetchReceiverConfig(id);
        // The daemon writes the response asynchronously; wait briefly
        // before re-fetching so the new row reflects the rxcfg.
        setTimeout(() => {
          fetchReceivers().catch((e) =>
            console.error('fetchReceivers post-rxcfg failed:', e),
          );
        }, 1500);
      } catch (e) {
        console.error('Fetch config failed', e);
      } finally {
        setTimeout(() => {
          setFetchConfigBusy((prev) => {
            const next = { ...prev };
            delete next[id];
            return next;
          });
        }, 1500);
      }
    }, [fetchReceiverConfig, fetchReceivers]);

    const handleLockClick = useCallback(async () => {
      if (!unlocked) {
        // Unlocking: only allowed when no show is loaded.
        if (isShowLoaded) return;
        setUnlocked(true);
        return;
      }
      // Locking: persist any pending edits, then ask the daemon to reload.
      if (!hasPendingEdits) {
        setUnlocked(false);
        return;
      }
      setSavingEdits(true);
      try {
        const ids = Object.keys(pendingEdits);
        for (const id of ids) {
          const def = dbReceivers?.[id];
          if (!def) continue;
          const edit = pendingEdits[id];
          const patch = {};
          if (edit.label !== undefined && edit.label !== (def.label || id)) {
            patch.label = edit.label;
          }
          if (edit.enabled !== undefined && edit.enabled !== (def.enabled !== false)) {
            patch.enabled = edit.enabled;
          }
          if (isBilusocnType(def.type)) {
            // Bilusocn rebuilds cues_data from zone + range when either
            // changes, since both pieces collaborate to form the single
            // { [zone]: [start..start+3] } entry.
            const current = parseBilusocnCues(def.cues);
            const newZone = edit.zone !== undefined ? edit.zone : current.zone;
            const newRangeStart = edit.rangeStart !== undefined
              ? edit.rangeStart
              : current.rangeStart;
            if (newZone !== current.zone || newRangeStart !== current.rangeStart) {
              patch.cues_data = buildBilusocnCuesData(newZone, newRangeStart);
            }
          } else if (
            edit.cueCount !== undefined &&
            edit.cueCount !== cueCountFromCues(def.cues)
          ) {
            patch.cues_data = buildCuesData(id, edit.cueCount);
          }

          // Force-zones override: persisted into config_data and also
          // immediately reflected in cues_data so the UI / show builder
          // see the new cue count without having to wait for the next
          // rxcfg sync from the daemon. When set to 0 ("Don't force") we
          // delete the override key and fall back to the receiver-
          // reported cues_available.
          if (!isBilusocnType(def.type) && edit.forceZones !== undefined) {
            const currentForce = getForceCuesAvailable(def);
            if (edit.forceZones !== currentForce) {
              const existingCfg = (def.config_data && typeof def.config_data === 'object')
                ? def.config_data
                : {};
              const nextCfg = { ...existingCfg };
              if (edit.forceZones > 0) {
                nextCfg.force_cues_available = edit.forceZones;
              } else {
                delete nextCfg.force_cues_available;
              }
              patch.config_data = nextCfg;

              // Recompute cues_data to match the new effective count.
              // Force > 0  -> use the forced count.
              // Force == 0 -> fall back to cues_available; if that's
              //               unknown, leave cues_data alone (the next
              //               rxcfg will fix it).
              const effective = edit.forceZones > 0
                ? edit.forceZones
                : (def.cues_available != null ? def.cues_available : null);
              if (effective != null) {
                patch.cues_data = buildCuesData(id, effective);
              }
            }
          }
          if (edit.fixtures !== undefined) patch.fixtures = edit.fixtures;
          if (Object.keys(patch).length === 0) continue;
          await updateReceiver(id, patch);
        }
        // Tell the daemon (and ultimately the dongle) to reconcile its
        // poll list with the new DB state.
        await reloadReceiversOnDaemon();
        setPendingEdits({});
        setUnlocked(false);
      } catch (e) {
        console.error('Failed to save receiver edits:', e);
        // Stay unlocked so the user can correct / retry.
        await asyncAlert(`The changes were not all saved. ${e?.response?.data?.error || e?.message || ""}`);
      } finally {
        setSavingEdits(false);
      }
    }, [
      unlocked,
      isShowLoaded,
      hasPendingEdits,
      pendingEdits,
      dbReceivers,
      updateReceiver,
      reloadReceiversOnDaemon,
    ]);

    const lockTitle = unlocked
      ? (hasPendingEdits ? 'Save changes & reload base' : 'Lock (no changes)')
      : (isShowLoaded
        ? 'Cannot edit while a show is loaded — unload first'
        : 'Unlock to edit receivers');

    // ---- Add-receiver form -------------------------------------------------
    // The list of selectable receiver types comes from systemcfg.json's
    // `types` block (still the source of truth for hardware
    // capabilities). BILUSOCN_433_TX_ONLY is intentionally filtered out:
    // Bilusocn 433MHz zones are now defined per-show in the show
    // builder ("Bilusocn / 433 MHz" tab on Add Receiver/Zone), and the
    // daemon synthesizes ephemeral receiver rows for them at stage
    // time. There is nothing to save on /receivers anymore.
    const availableTypes = useMemo(
      () => Object.keys(systemConfig?.types || {}).filter((t) => t !== BILUSOCN_TYPE),
      [systemConfig?.types]
    );

    const closeAddForm = useCallback(() => {
      setAddFormOpen(false);
      setAddError(null);
      setAddForm({
        id: "",
        label: "",
        type: "",
        cueCount: 8,
        dmx: false,
      });
    }, []);

    const openAddForm = useCallback(() => {
      setAddError(null);
      setAddForm((f) => ({
        ...f,
        // Pre-select the first available type so the form is submittable
        // without an extra click on a single-type system.
        type: f.type || availableTypes[0] || "",
      }));
      setAddFormOpen(true);
    }, [availableTypes]);

    const handleAddSubmit = useCallback(async (e) => {
      e?.preventDefault?.();
      setAddError(null);
      // The ID field holds only the numeric part; the "RX" prefix is fixed
      // chrome and auto-prepended here so operators can't fat-finger the
      // ident (lowercase rx, missing prefix, stray spaces) anymore.
      const digits = toAsciiDigits(addForm.id);
      const id = digits ? `RX${digits}` : "";
      const label = (addForm.label || "").trim() || id;
      const type = addForm.type;

      if (!digits) { setAddError("Enter the receiver number (e.g. 163)."); return; }
      if (dbReceivers && dbReceivers[id]) {
        setAddError(`Receiver "${id}" already exists.`);
        return;
      }
      if (!type) { setAddError("Type is required."); return; }
      // Defensive guard: BILUSOCN_433_TX_ONLY is filtered out of the
      // type dropdown (Bilusocn zones live on shows now), but block at
      // submit too in case stale form state slips through.
      if (isBilusocnType(type)) {
        setAddError(
          'Bilusocn 433MHz zones are now configured per-show. ' +
          'Add the zone in the show builder under "Bilusocn / 433 MHz".'
        );
        return;
      }
      // The dongle parses node IDs out of "RX<digits>". Warn when the
      // pattern won't match -- the dongle won't be able to address it.
      if (type === "BKYD_TS_24_1" && !/^RX\d+$/i.test(id)) {
        setAddError(
          'BKYD_TS_24_1 receivers must be named "RX<digits>" (e.g. RX163) — ' +
          'the base parses the node ID out of the ident.'
        );
        return;
      }

      const cueCount = Math.max(0, Math.min(256, addForm.dmx ? 0 : parseInt(addForm.cueCount, 10) || 0));
      const cuesData = buildCuesData(id, cueCount);

      setAddBusy(true);
      try {
        await createReceiver({
          id,
          label,
          type,
          cues_data: cuesData,
          enabled: true,
          ...(addForm.dmx && { fixtures: [] }),
        });
        // New rows count as a config change; surface the dirty indicator on
        // the lock button so the user knows the daemon needs a reload. We
        // model it as an empty pendingEdits entry that always diffs as a
        // no-op against current — but we use a sentinel ident to mark dirty.
        setPendingEdits((prev) => ({ ...prev, [id]: { _added: true } }));
        closeAddForm();
      } catch (err) {
        const apiMsg = err?.response?.data?.error;
        setAddError(apiMsg || err?.message || "Failed to create receiver.");
      } finally {
        setAddBusy(false);
      }
    }, [addForm, dbReceivers, createReceiver, closeAddForm]);

    // When not in edit mode we hide disabled receivers in their own collapsed
    // section at the bottom — a disabled receiver isn't being polled by the
    // dongle, so it just clutters the live status grid. In edit mode every
    // receiver is rendered inline so the user can re-enable them.
    const isReceiverDisabled = (rcv) => rcv?.enabled === false;
    const enabledReceiverKeys = unlocked
      ? Object.keys(receivers)
      : Object.keys(receivers).filter((k) => !isReceiverDisabled(receivers[k]));
    // With "Hide Ignored" on (and the page locked), ignored receivers go to
    // their own collapsed section. A staged show's own receivers stay in its
    // grid even when ignored, so the operator sees what the show is missing.
    const showReferencedIds = new Set(
      verification.hasStagedShow ? verification.results.map((r) => r.entry.id) : []
    );
    const ignoredReceiverKeys = hideIgnored && !unlocked
      ? enabledReceiverKeys.filter((k) => ignoredSet.has(k) && !showReferencedIds.has(k))
      : [];
    const visibleReceiverKeys = enabledReceiverKeys.filter((k) => !ignoredReceiverKeys.includes(k));
    const disabledReceiverKeys = unlocked
      ? []
      : Object.keys(receivers).filter((k) => isReceiverDisabled(receivers[k]));

    // Calculate system health metrics.
    //
    // The freshness rollup is now a segmented bar: one slot per *enabled*
    // (pollable) receiver -- not just online ones -- so disabled rows
    // never show up but a receiver that has gone fully silent still
    // occupies its slot, coloured red. Operators can tell at a glance
    // "5/6 of my mortars are alive" without having to read text.
    const calculateSystemHealth = () => {
      const pollableEntries = Object.entries(receivers)
        .filter(([_, r]) => isPollableReceiver(r) && !r.ignored)
        .sort(([a], [b]) => a.localeCompare(b)); // stable order = stable segment positions

      const freshnessSegments = pollableEntries.map(([ident, receiver]) => {
        const lmt = receiver?.status?.lmt;
        const fresh = (typeof lmt === 'number')
          ? serverElapsedMs(lmt, stateData)
          : null;
        return { ident, tone: freshnessTone(fresh) };
      });

      // Online = heard from within the receiver timeout. Used by the
      // success-rate / continuity panels which only make sense for
      // currently-talking nodes.
      const onlineReceivers = pollableEntries.filter(([_, receiver]) => {
        if (!receiver.status || !receiver.status.lmt) return false;
        return isLmtOnline(receiver.status.lmt);
      });

      if (onlineReceivers.length === 0) {
        return { freshnessSegments, avgSuccessPercent: null, worstSuccessPercent: null, worstSuccessIdent: null, continuityPercent: null, continuityCount: null, continuityTotal: null };
      }

      // Calculate success percent metrics with ident tracking
      const successData = onlineReceivers
        .map(([ident, receiver]) => ({
          ident,
          percent: receiver.status?.successPercent ?? null
        }))
        .filter(d => d.percent !== null);

      if (successData.length === 0) {
        return { freshnessSegments, avgSuccessPercent: null, worstSuccessPercent: null, worstSuccessIdent: null, continuityPercent: null, continuityCount: null, continuityTotal: null };
      }

      const avgSuccessPercent = successData.reduce((sum, d) => sum + d.percent, 0) / successData.length;
      const worstSuccess = successData.reduce((worst, current) => current.percent < worst.percent ? current : worst);
      const worstSuccessPercent = worstSuccess.percent;
      const worstSuccessIdent = worstSuccess.ident;

      // Calculate continuity metrics (only if show is loaded)
      let continuityPercent = null;
      let continuityCount = null;
      let continuityTotal = null;
      
      if (stagedShow && targetRcvMap && Object.keys(targetRcvMap).length > 0) {
        let totalCues = 0;
        let connectedCues = 0;
        
        Object.entries(receivers).forEach(([receiverKey, receiver]) => {
          const receiverMapping = targetRcvMap[receiverKey];
          if (!receiverMapping || !receiver.cues) return;
          
          // Iterate through all zones and targets in the receiver
          Object.entries(receiver.cues).forEach(([zoneKey, targets]) => {
            const zoneMapping = receiverMapping[zoneKey];
            if (!zoneMapping) return;
            
            targets.forEach((target, targetIndex) => {
              // Only count cues that have items assigned in the show
              if (zoneMapping[target]) {
                totalCues++;
                if (cueHasContinuity(receiver.status?.continuity, targetIndex)) {
                  connectedCues++;
                }
              }
            });
          });
        });
        
        if (totalCues > 0) {
          continuityTotal = totalCues;
          continuityCount = connectedCues;
          continuityPercent = (connectedCues / totalCues) * 100;
        }
      }

      return { freshnessSegments, avgSuccessPercent, worstSuccessPercent, worstSuccessIdent, continuityPercent, continuityCount, continuityTotal };
    };

    const systemHealth = calculateSystemHealth();

    return (
        <div className="w-full">
            <ShowHealth />
            {/* System Health Bar - Fixed at top */}
            {(systemHealth.freshnessSegments.length > 0 || systemHealth.avgSuccessPercent !== null || systemHealth.continuityPercent !== null) && (
              <div className="sticky top-0 z-10 bg-gray-900 border-b border-gray-700 py-2 px-3">
                <div className="max-w-7xl mx-auto">
                  <div className="flex gap-4">
                    {/* Freshness strip: one fixed-width segment per enabled
                        receiver, coloured by that receiver's freshness
                        tone. Operators can read "5/6 alive" from a glance
                        rather than parsing a sliding average. Stable sort
                        order so segment positions don't reshuffle when a
                        receiver flips state. */}
                    {systemHealth.freshnessSegments.length > 0 && (
                      <div className="flex-1">
                        <div className="text-xs text-gray-500 mb-0.5">Freshness</div>
                        <div className="flex w-full h-1.5 gap-0.5 rounded-full overflow-hidden bg-gray-800">
                          {systemHealth.freshnessSegments.map((seg) => (
                            <div
                              key={seg.ident}
                              className={`flex-1 ${TONE_DOT_BG[seg.tone]}`}
                              title={`${seg.ident}: ${
                                seg.tone === 'ok' ? 'fresh' :
                                seg.tone === 'warn' ? 'stale' : 'lost'
                              }`}
                            />
                          ))}
                        </div>
                      </div>
                    )}
                    {/* Success Percent Health Bar */}
                    {systemHealth.avgSuccessPercent !== null && (
                      <div className="flex-1">
                        <div className="text-xs text-gray-500 mb-0.5">Success Rate</div>
                        <div className="relative w-full h-1.5 bg-gray-800 rounded-full overflow-visible">
                          {/* Average bar with full 0-100 color gradient */}
                          <div
                            className="absolute h-full transition-all duration-1000 ease-out rounded-full"
                            style={{
                              width: `${systemHealth.avgSuccessPercent}%`,
                              backgroundColor: systemHealth.avgSuccessPercent >= 50 
                                ? `rgba(${Math.floor(225 * (1 - (systemHealth.avgSuccessPercent - 50) / 50))}, 225, 0, 0.85)` 
                                : `rgba(225, ${Math.floor(225 * (systemHealth.avgSuccessPercent / 50))}, 0, 0.85)`
                            }}
                          />
                          {/* Red tick marker for worst value */}
                          <div
                            className="absolute top-0 w-0.5 h-full bg-red-500 transition-all duration-1000 ease-out"
                            style={{
                              left: `${systemHealth.worstSuccessPercent}%`,
                              transform: 'translateX(-50%)',
                              boxShadow: '0 0 4px 2px rgba(239, 68, 68, 0.5)'
                            }}
                          />
                          {/* Worst receiver ident */}
                          {systemHealth.worstSuccessIdent && (
                            <div
                              className="absolute text-[10px] text-gray-300 transition-all duration-1000 ease-out whitespace-nowrap z-10"
                              style={{
                                left: `${systemHealth.worstSuccessPercent}%`,
                                top: '-14px',
                                transform: 'translateX(-100%)',
                                marginRight: '4px',
                                textShadow: '0 1px 2px rgba(0, 0, 0, 0.8), 0 0 4px rgba(0, 0, 0, 0.6)'
                              }}
                            >
                              {systemHealth.worstSuccessIdent}
                            </div>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* Header with Show Loadout button + edit lock */}
            <div className="flex justify-between items-center p-4 border-b border-gray-700">
                <h1 className="text-2xl font-bold text-white">Receivers</h1>
                <div className="flex items-center gap-3">
                    {/* Operator-only debug toggle. Persisted to
                        localStorage so it survives navigation but doesn't
                        leak into a different operator's session. */}
                    <label
                      className="flex items-center gap-1.5 text-xs text-gray-400 cursor-pointer select-none hover:text-gray-200"
                      title="Show per-card Cues / FW / Board / Fire row"
                    >
                      <input
                        type="checkbox"
                        checked={debugDisplay}
                        onChange={(e) => setDebugDisplay(e.target.checked)}
                        className="h-3.5 w-3.5 accent-amber-500"
                      />
                      Debug Display
                    </label>
                    <label
                      className="flex items-center gap-1.5 text-xs text-gray-400 cursor-pointer select-none hover:text-gray-200"
                      title="Move ignored receivers into a collapsed section at the bottom"
                    >
                      <input
                        type="checkbox"
                        checked={hideIgnored}
                        onChange={(e) => setHideIgnored(e.target.checked)}
                        className="h-3.5 w-3.5 accent-amber-500"
                      />
                      Hide Ignored
                    </label>
                    {stagedShow && (
                        <button
                            onClick={() => setCurrentTab('loadout')}
                            className="flex items-center gap-2 px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors"
                        >
                            <MdAssignment />
                            View Show Loadout
                        </button>
                    )}
                    {/* Refresh offline — re-registers every enabled receiver
                        the dongle has dropped (dead/offline). Appears only
                        when at least one is offline so it's an obvious,
                        actionable nudge rather than permanent clutter. */}
                    {offlineReceiverIds.length > 0 && (
                        <button
                            onClick={handleRefreshOffline}
                            disabled={bulkRetryBusy}
                            title={`Retry connection for ${offlineReceiverIds.length} offline receiver${offlineReceiverIds.length === 1 ? '' : 's'}`}
                            className={`flex items-center gap-2 px-3 py-2 rounded-lg transition-colors text-white ${
                              bulkRetryBusy
                                ? 'bg-amber-700 cursor-wait'
                                : 'bg-amber-600 hover:bg-amber-700'
                            }`}
                        >
                            <MdRefresh className={`text-xl ${bulkRetryBusy ? 'animate-spin' : ''}`} />
                            <span className="text-sm">
                              {bulkRetryBusy ? 'Refreshing…' : `Refresh Offline (${offlineReceiverIds.length})`}
                            </span>
                        </button>
                    )}
                    {/* Add receiver — only available in edit mode. Toggles an
                        inline form between the header and the receiver grid. */}
                    {unlocked && (
                        <button
                            onClick={() => addFormOpen ? closeAddForm() : openAddForm()}
                            disabled={savingEdits}
                            title={addFormOpen ? 'Cancel add' : 'Add a new receiver'}
                            className={`flex items-center gap-2 px-3 py-2 rounded-lg transition-colors text-white ${
                              addFormOpen
                                ? 'bg-gray-600 hover:bg-gray-500'
                                : 'bg-emerald-600 hover:bg-emerald-700'
                            }`}
                        >
                            {addFormOpen ? <MdClose className="text-xl" /> : <MdAdd className="text-xl" />}
                            <span className="text-sm">{addFormOpen ? 'Cancel' : 'Add Receiver'}</span>
                        </button>
                    )}
                    {/* Lock toggle: gated on show-loaded state. While unlocked
                        clicking it persists pending edits and asks the daemon
                        to reload its receiver map. The "!" badge surfaces
                        unsaved changes. */}
                    <button
                        onClick={handleLockClick}
                        disabled={savingEdits || (!unlocked && isShowLoaded)}
                        title={lockTitle}
                        className={`relative flex items-center gap-2 px-3 py-2 rounded-lg transition-colors text-white
                          ${savingEdits ? 'bg-gray-600 cursor-wait' :
                            (!unlocked && isShowLoaded) ? 'bg-gray-700 opacity-50 cursor-not-allowed' :
                            unlocked ? (hasPendingEdits ? 'bg-amber-600 hover:bg-amber-700' : 'bg-gray-700 hover:bg-gray-600')
                                     : 'bg-gray-700 hover:bg-gray-600'}`}
                    >
                        {unlocked
                          ? <MdLockOpen className="text-xl" />
                          : <MdLock className="text-xl" />}
                        <span className="text-sm">
                          {savingEdits ? 'Saving…'
                            : unlocked ? (hasPendingEdits ? 'Save & Lock' : 'Lock')
                            : 'Edit'}
                        </span>
                        {hasPendingEdits && !savingEdits && (
                          <span
                            className="absolute -top-1 -right-1 w-4 h-4 rounded-full bg-red-500 flex items-center justify-center text-[10px] font-bold"
                            title="Unsaved changes"
                          >
                            !
                          </span>
                        )}
                    </button>
                </div>
            </div>

            {unlocked && isShowLoaded && (
              <div className="px-4 py-2 bg-amber-900/40 border-b border-amber-700 text-amber-200 text-sm flex items-center gap-2">
                <MdWarning />
                A show is currently loaded — unload it before editing receivers.
              </div>
            )}

            {/* Add-receiver form. Visible only when the page is unlocked AND
                the user has explicitly opened the form. The submit handler
                creates the row in the DB; locking later triggers the daemon
                reload that will register the new receiver with the dongle. */}
            {unlocked && addFormOpen && (
              <form
                onSubmit={handleAddSubmit}
                className="px-4 py-3 border-b border-gray-700 bg-gray-800/60"
              >
                <div className="flex flex-wrap items-end gap-3">
                  <label className="flex flex-col gap-1">
                    <span className="text-xs text-gray-400">ID</span>
                    {/* The ident is always "RX<digits>". We render "RX" as a
                        fixed prefix and only let the operator type the number,
                        so malformed idents (lowercase, missing prefix) can't
                        happen. */}
                    <div className="flex items-stretch rounded border border-gray-600 overflow-hidden focus-within:border-emerald-500">
                      <span className="flex items-center px-2 bg-gray-700 text-gray-300 text-sm font-mono select-none">
                        RX
                      </span>
                      <input
                        type="text"
                        inputMode="numeric"
                        pattern="[0-9]*"
                        maxLength={3}
                        value={addForm.id}
                        onChange={(e) =>
                          setAddForm((f) => ({
                            ...f,
                            // Keep only digits and cap at 3 so the field can
                            // only ever hold a valid receiver number.
                            // toAsciiDigits (not /\D/) so full-width / Arabic-
                            // Indic digits from a localized keyboard aren't
                            // stripped as if they were letters.
                            id: toAsciiDigits(e.target.value).slice(0, 3),
                          }))
                        }
                        placeholder="163"
                        className="bg-gray-900 text-white text-sm px-2 py-1 w-20 font-mono outline-none"
                        autoFocus
                      />
                    </div>
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-xs text-gray-400">Label</span>
                    <input
                      type="text"
                      value={addForm.label}
                      onChange={(e) =>
                        setAddForm((f) => ({ ...f, label: e.target.value }))
                      }
                      placeholder="(defaults to ID)"
                      className="bg-gray-900 text-white text-sm rounded border border-gray-600 px-2 py-1 w-48"
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-xs text-gray-400">Type</span>
                    <select
                      value={addForm.type}
                      onChange={(e) =>
                        setAddForm((f) => ({ ...f, type: e.target.value }))
                      }
                      className="bg-gray-900 text-white text-sm rounded border border-gray-600 px-2 py-1"
                    >
                      <option value="" disabled>
                        Select type…
                      </option>
                      {availableTypes.map((t) => (
                        <option key={t} value={t}>
                          {typeDisplayLabel(t, systemConfig?.types?.[t]?.label)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-xs text-gray-400">Receiver type</span>
                    <select
                      value={addForm.dmx ? "dmx" : "cue"}
                      onChange={(e) => setAddForm((f) => ({ ...f, dmx: e.target.value === "dmx" }))}
                      className="bg-gray-900 text-white text-sm rounded border border-gray-600 px-2 py-1"
                    >
                      <option value="cue">Cue receiver</option>
                      <option value="dmx">DMX receiver</option>
                    </select>
                  </label>
                  {addForm.dmx ? null : <label className="flex flex-col gap-1">
                    <span className="text-xs text-gray-400"># Cues</span>
                    <input
                      type="number"
                      min={0}
                      max={256}
                      value={addForm.cueCount}
                      onChange={(e) =>
                        setAddForm((f) => ({ ...f, cueCount: e.target.value }))
                      }
                      className="bg-gray-900 text-white text-sm rounded border border-gray-600 px-2 py-1 w-24"
                    />
                  </label>}
                  <button
                    type="submit"
                    disabled={addBusy}
                    className={`px-4 py-1.5 rounded text-white text-sm ${
                      addBusy
                        ? 'bg-gray-600 cursor-wait'
                        : 'bg-emerald-600 hover:bg-emerald-700'
                    }`}
                  >
                    {addBusy ? 'Adding…' : 'Add'}
                  </button>
                  <button
                    type="button"
                    onClick={closeAddForm}
                    disabled={addBusy}
                    className="px-3 py-1.5 rounded text-gray-200 text-sm bg-gray-700 hover:bg-gray-600"
                  >
                    Cancel
                  </button>
                </div>
                {addError && (
                  <div className="mt-2 text-sm text-red-400 flex items-center gap-2">
                    <MdWarning /> {addError}
                  </div>
                )}
                <p className="mt-2 text-xs text-gray-500">
                  After adding, click the lock to save and reload receivers on the base.
                </p>
              </form>
            )}

            {/* Show-staged: the canonical list of receivers is the show's own
                showReceivers array (now in-memory via the verification hook).
                We render one tile per entry, choosing between a real
                SingleReceiver card (with a red outline when the DB receiver
                doesn't have enough cues) and an ErrorReceiverTile for the
                missing/disabled cases. The Unused Receivers (DB receivers
                NOT referenced by the show) still collapse below. */}
            {verification.hasStagedShow && !isShowLoaded && (
                <FixtureCheck
                    className="mx-4 mt-4"
                    results={verification.results}
                    onChangeShow={(id, fixtures) => saveConsoleSettings(stagedShow.id, {
                        showReceivers: stagedShow.showReceivers.map((e) => (e.id === id ? { ...e, fixtures } : e)),
                    })}
                />
            )}
            {verification.hasStagedShow && (
                <div className="flex flex-wrap gap-5 p-4 justify-center">
                    {verification.results.map((r, i) => {
                        const id = r.entry.id;
                        // Bilusocn-zone entries aren't DB-backed (the show
                        // owns them; the daemon synthesizes ephemeral rows
                        // at stage time). They have no live status to
                        // verify, but we still render a tile so the
                        // operator can see which zones the staged show
                        // will fire and which physical module ranges
                        // need to be wired up.
                        if (isBilusocnEntry(r.entry)) {
                            return (
                                <BilusocnZoneTile
                                    key={`bilu-${id}-${i}`}
                                    entry={r.entry}
                                    items={stagedShow?.items}
                                />
                            );
                        }
                        if (r.status === SHOW_RECEIVER_STATUS.MISSING ||
                            r.status === SHOW_RECEIVER_STATUS.DISABLED) {
                            return (
                                <ErrorReceiverTile
                                    key={`err-${id}-${i}`}
                                    entry={r.entry}
                                    kind={r.status}
                                />
                            );
                        }
                        const isInsufficient = r.status === SHOW_RECEIVER_STATUS.INSUFFICIENT;
                        // SingleReceiver doesn't natively know how to render
                        // the "insufficient cues" border so we wrap it in a
                        // red-outlined frame and overlay the explanation.
                        const tile = (
                            <SingleReceiver
                              key={`ok-${id}-${i}`}
                              rcv_name={id}
                              receiver={receivers[id]}
                              showMapping={targetRcvMap[id]}
                              showId={stagedShow?.id}
                              receiverLabel={r.entry.label || receiverLabels[id]}
                              editMode={unlocked}
                              pendingEdit={pendingEdits[id]}
                              onPendingEditChange={handlePendingEditChange}
                              onRetry={handleRetry}
                              retryBusy={!!retryBusy[id]}
                              onFetchConfig={handleFetchConfig}
                              fetchConfigBusy={!!fetchConfigBusy[id]}
                              onDelete={handleDelete}
                              deleteBusy={!!deleteBusy[id]}
                              debugDisplay={debugDisplay}
                              latestFirmware={latestFirmware}
                              ignored={ignoredSet.has(id)}
                              onToggleIgnore={handleToggleIgnore}
                              ignoreBusy={id in ignoreBusy}
                              ignoreLockedReason={ignoreLockedReason}
                            />
                        );
                        if (!isInsufficient) return tile;
                        return (
                            <div
                                key={`insuf-${id}-${i}`}
                                className="rounded-xl ring-2 ring-red-500/70 ring-offset-2 ring-offset-gray-900 relative"
                            >
                                <div className="absolute -top-2 left-3 right-3 bg-gray-900 px-1 z-10 text-xs text-red-300 font-medium">
                                    Show needs {r.entry.cues} cues, receiver has {r.have}
                                </div>
                                {tile}
                            </div>
                        );
                    })}
                </div>
            )}

            {/* Unused Receivers - Collapsible. Under per-show receivers an
                "unused" receiver is one that exists in the DB but isn't
                referenced by the show's showReceivers list. */}
            {verification.hasStagedShow && (() => {
                const referenced = new Set(verification.results.map((r) => r.entry.id));
                const unusedKeys = visibleReceiverKeys.filter((k) => !referenced.has(k));
                if (unusedKeys.length === 0) return null;
                return (
                    <div className="border-t border-gray-700">
                        <button
                            onClick={() => setShowUnusedReceivers(!showUnusedReceivers)}
                            className="w-full px-4 py-2 text-left text-sm text-slate-400 hover:text-slate-300 hover:bg-slate-800 transition-colors flex items-center justify-between"
                        >
                            <span>Unused Receivers ({unusedKeys.length})</span>
                            <span className="text-xs">{showUnusedReceivers ? '▼' : '▶'}</span>
                        </button>
                        {showUnusedReceivers && (
                            <div className="flex flex-wrap gap-5 p-4 justify-center">
                                {unusedKeys.map((rcv_key, i) => (
                                    <SingleReceiver
                                      key={i}
                                      rcv_name={rcv_key}
                                      receiver={receivers[rcv_key]}
                                      showMapping={targetRcvMap[rcv_key]}
                                      showId={stagedShow?.id}
                                      receiverLabel={receiverLabels[rcv_key]}
                                      editMode={unlocked}
                                      pendingEdit={pendingEdits[rcv_key]}
                                      onPendingEditChange={handlePendingEditChange}
                                      onRetry={handleRetry}
                                      retryBusy={!!retryBusy[rcv_key]}
                                      onFetchConfig={handleFetchConfig}
                                      fetchConfigBusy={!!fetchConfigBusy[rcv_key]}
                                      onDelete={handleDelete}
                                      deleteBusy={!!deleteBusy[rcv_key]}
                                      debugDisplay={debugDisplay}
                                      latestFirmware={latestFirmware}
                                      ignored={ignoredSet.has(rcv_key)}
                                      onToggleIgnore={handleToggleIgnore}
                                      ignoreBusy={rcv_key in ignoreBusy}
                                      ignoreLockedReason={ignoreLockedReason}
                                    />
                                ))}
                            </div>
                        )}
                    </div>
                );
            })()}

            {/* All Receivers (when no show is staged; filtered to enabled-only when locked) */}
            {!verification.hasStagedShow && (
                <div className="flex flex-wrap gap-5 p-4 justify-center">
                    {visibleReceiverKeys.map((rcv_key, i) => (
                        <SingleReceiver
                          key={i}
                          rcv_name={rcv_key}
                          receiver={receivers[rcv_key]}
                          showMapping={targetRcvMap[rcv_key]}
                          showId={stagedShow?.id}
                          receiverLabel={receiverLabels[rcv_key]}
                          editMode={unlocked}
                          pendingEdit={pendingEdits[rcv_key]}
                          onPendingEditChange={handlePendingEditChange}
                          onRetry={handleRetry}
                          retryBusy={!!retryBusy[rcv_key]}
                          onFetchConfig={handleFetchConfig}
                          fetchConfigBusy={!!fetchConfigBusy[rcv_key]}
                          onDelete={handleDelete}
                          deleteBusy={!!deleteBusy[rcv_key]}
                          debugDisplay={debugDisplay}
                          latestFirmware={latestFirmware}
                          ignored={ignoredSet.has(rcv_key)}
                          onToggleIgnore={handleToggleIgnore}
                          ignoreBusy={rcv_key in ignoreBusy}
                          ignoreLockedReason={ignoreLockedReason}
                        />
                    ))}
                </div>
            )}

            {/* Ignored Receivers - Collapsed by default; only when "Hide
                Ignored" is on and the page is locked. */}
            {ignoredReceiverKeys.length > 0 && (
                <div className="border-t border-gray-700">
                    <button
                        onClick={() => setShowIgnoredReceivers(!showIgnoredReceivers)}
                        className="w-full px-4 py-2 text-left text-sm text-slate-400 hover:text-slate-300 hover:bg-slate-800 transition-colors flex items-center justify-between"
                    >
                        <span>Ignored Receivers ({ignoredReceiverKeys.length})</span>
                        <span className="text-xs">{showIgnoredReceivers ? '▼' : '▶'}</span>
                    </button>
                    {showIgnoredReceivers && (
                        <div className="flex flex-wrap gap-5 p-4 justify-center">
                            {ignoredReceiverKeys.map((rcv_key) => (
                                <SingleReceiver
                                  key={rcv_key}
                                  rcv_name={rcv_key}
                                  receiver={receivers[rcv_key]}
                                  showMapping={targetRcvMap[rcv_key]}
                                  showId={stagedShow?.id}
                                  receiverLabel={receiverLabels[rcv_key]}
                                  editMode={unlocked}
                                  pendingEdit={pendingEdits[rcv_key]}
                                  onPendingEditChange={handlePendingEditChange}
                                  onRetry={handleRetry}
                                  retryBusy={!!retryBusy[rcv_key]}
                                  onFetchConfig={handleFetchConfig}
                                  fetchConfigBusy={!!fetchConfigBusy[rcv_key]}
                                  onDelete={handleDelete}
                                  deleteBusy={!!deleteBusy[rcv_key]}
                                  debugDisplay={debugDisplay}
                                  latestFirmware={latestFirmware}
                                  ignored
                                  onToggleIgnore={handleToggleIgnore}
                                  ignoreBusy={rcv_key in ignoreBusy}
                                  ignoreLockedReason={ignoreLockedReason}
                                />
                            ))}
                        </div>
                    )}
                </div>
            )}

            {/* Disabled Receivers - Collapsed by default; only rendered when
                locked, since edit mode already shows all receivers inline. */}
            {!unlocked && disabledReceiverKeys.length > 0 && (
                <div className="border-t border-gray-700">
                    <button
                        onClick={() => setShowDisabledReceivers(!showDisabledReceivers)}
                        className="w-full px-4 py-2 text-left text-sm text-slate-500 hover:text-slate-300 hover:bg-slate-800 transition-colors flex items-center justify-between"
                    >
                        <span>Disabled Receivers ({disabledReceiverKeys.length})</span>
                        <span className="text-xs">{showDisabledReceivers ? '▼' : '▶'}</span>
                    </button>
                    {showDisabledReceivers && (
                        <div className="flex flex-wrap gap-5 p-4 justify-center">
                            {disabledReceiverKeys.map((rcv_key, i) => (
                                <SingleReceiver
                                  key={i}
                                  rcv_name={rcv_key}
                                  receiver={receivers[rcv_key]}
                                  showMapping={targetRcvMap[rcv_key]}
                                  showId={stagedShow?.id}
                                  receiverLabel={receiverLabels[rcv_key]}
                                  editMode={unlocked}
                                  pendingEdit={pendingEdits[rcv_key]}
                                  onPendingEditChange={handlePendingEditChange}
                                  onRetry={handleRetry}
                                  retryBusy={!!retryBusy[rcv_key]}
                                  onFetchConfig={handleFetchConfig}
                                  fetchConfigBusy={!!fetchConfigBusy[rcv_key]}
                                  onDelete={handleDelete}
                                  deleteBusy={!!deleteBusy[rcv_key]}
                                  debugDisplay={debugDisplay}
                                  latestFirmware={latestFirmware}
                                  ignored={ignoredSet.has(rcv_key)}
                                  onToggleIgnore={handleToggleIgnore}
                                  ignoreBusy={rcv_key in ignoreBusy}
                                  ignoreLockedReason={ignoreLockedReason}
                                />
                            ))}
                        </div>
                    )}
                </div>
            )}
        </div>
    );
}
