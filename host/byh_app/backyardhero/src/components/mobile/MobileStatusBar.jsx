import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import axios from "axios";
import {
  MdRefresh, MdSignalWifi4Bar, MdSignalWifiOff, MdRestartAlt,
  MdExpandLess, MdExpandMore,
} from "react-icons/md";

import useStateAppStore, { isLmtOnline } from "@/store/useStateAppStore";
import useAppStore from "@/store/useAppStore";
import useAppMode from "@/design/useAppMode";
import { cn, Stat, Dot, Badge } from "@/design";
import Toast from "../common/Toast";
import GpioOverrideBar from "../shell/GpioOverrideBar";
import ControlOnBar from "../shell/ControlOnBar";
import { VirtualSwitchList, VirtualSwitchSummary } from "../shell/VirtualSwitches";
import DongleLinkIcon from "../common/DongleLinkIcon";
import { summarizeReceivers } from "@/util/receivers";
import { HARDWARE } from "@/util/clientEnv";
import { fwOutOfDate, latestForBoard } from "@/util/firmwareVersion";
import { virtualSwitchView } from "@/util/virtualSwitches";
import { DONGLE_DEFAULTS, DONGLE_LINK_WIRELESS, selectSerialPayload } from "@/util/dongleLink";

// ---------------------------------------------------------------------------
// MobileStatusBar -- mobile twin of `shell/StatusBar.jsx`.
//
// Behavioural parity with the desktop bar (websocket lifecycle, error toast
// stream, dongle restart) is non-negotiable: the bar is also the only place
// in the app that owns the WS connection. We mirror those bits verbatim and
// only redo the *layout*:
//
//   * Default row is a 3-up summary (Link, Dongle, Receivers) plus a
//     time cursor. Sized to fit a 360px-wide phone with no overflow.
//   * Tap-to-expand reveals the full set of pills (Daemon, Show, Cursor)
//     in a stacked sheet directly above the bottom nav.
// ---------------------------------------------------------------------------

const MAX_TOASTS = 5;
const RECONNECT_BASE_MS = 500;
const RECONNECT_MAX_MS = 5000;

const checkIfLogIsRecent = (log) => {
  const ts = typeof log === "string" && log.match(/\[([^\]]+)\]/);
  if (!ts) return false;
  const t = new Date(ts[1]).getTime();
  if (Number.isNaN(t)) return false;
  return Date.now() - t <= 5 * 60 * 1000;
};

export default function MobileStatusBar() {
  const stateData = useStateAppStore((s) => s.stateData);
  const setStateData = useStateAppStore((s) => s.setStateData);
  const handleSocketMessage = useStateAppStore((s) => s.handleSocketMessage);
  const patchStateData = useStateAppStore((s) => s.patchStateData);
  const {
    isManualFire,
    daemonActive,
    deviceRunning,
    switchlessBase,
    deviceIsTransmitting,
    wsAlive,
    isShowLoaded,
    isShowRunning,
    fwCursor,
    activeProtocol,
  } = useAppMode();
  const { systemConfig, latestFirmware } = useAppStore();

  const [isConnected, setIsConnected] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const socketRef = useRef(null);
  const reconnectTimerRef = useRef(null);
  const reconnectAttemptRef = useRef(0);
  const intentionalDisconnectRef = useRef(false);
  const [toasts, setToasts] = useState([]);
  const previousErrorsRef = useRef(new Set());
  const [restartingDongle, setRestartingDongle] = useState(false);

  const scheduleReconnect = useCallback(() => {
    if (intentionalDisconnectRef.current) return;
    if (reconnectTimerRef.current) return;
    const attempt = reconnectAttemptRef.current;
    const delay = Math.min(RECONNECT_BASE_MS * Math.pow(2, attempt), RECONNECT_MAX_MS);
    reconnectTimerRef.current = setTimeout(() => {
      reconnectTimerRef.current = null;
      reconnectAttemptRef.current = attempt + 1;
      connectWebSocketRef.current && connectWebSocketRef.current();
    }, delay);
  }, []);

  const connectWebSocketRef = useRef(null);

  const connectWebSocket = useCallback(() => {
    // On-device daemon WS only; cloud has no daemon and ws:// from https throws.
    if (!HARDWARE) return;
    if (socketRef.current && socketRef.current.readyState <= 1) return;
    intentionalDisconnectRef.current = false;
    const socket = new WebSocket(`ws://${window.location.host.split(":")[0]}:8090`);
    socket.onopen = () => {
      setIsConnected(true);
      reconnectAttemptRef.current = 0;
    };
    socket.onmessage = (event) => {
      let payload;
      try { payload = JSON.parse(event.data); } catch { return; }
      handleSocketMessage(payload);
    };
    socket.onerror = () => {};
    socket.onclose = () => {
      useStateAppStore.getState().clearBaseSense();
      setIsConnected(false);
      socketRef.current = null;
      scheduleReconnect();
    };
    socketRef.current = socket;
  }, [handleSocketMessage, scheduleReconnect]);

  useEffect(() => { connectWebSocketRef.current = connectWebSocket; }, [connectWebSocket]);

  const disconnectWebSocket = useCallback(() => {
    intentionalDisconnectRef.current = true;
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    if (socketRef.current) {
      socketRef.current.close();
      socketRef.current = null;
    }
  }, []);

  useEffect(() => {
    connectWebSocket();
    return () => disconnectWebSocket();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const lastErrorSignatureRef = useRef(null);
  useEffect(() => {
    const fcf = stateData.fw_state?.fire_check_failures || [];
    const phe = stateData.fw_state?.proto_handler_errors || [];
    const fwe = stateData.fw_error || [];
    const fwd = stateData.fw_d_error || [];
    const sig = JSON.stringify([
      fcf.length, fcf[fcf.length - 1] ?? null,
      phe.length, phe[phe.length - 1] ?? null,
      fwe.length, fwe[fwe.length - 1] ?? null,
      fwd.length, fwd[fwd.length - 1] ?? null,
    ]);
    if (sig === lastErrorSignatureRef.current) return;
    lastErrorSignatureRef.current = sig;

    const toString = (e) => typeof e === "string" ? e : JSON.stringify(e);
    const stripTs = (s) => typeof s === "string" ? s.replace(/^\[[^\]]+\]\s*/, "").trim() : toString(s);

    const seen = new Set();
    const newToasts = [];
    const consider = (key, msg) => {
      seen.add(key);
      if (!previousErrorsRef.current.has(key)) {
        newToasts.push({ id: Date.now() + Math.random(), message: msg });
      }
    };
    fcf.forEach((e) => { const m = toString(e); consider(`fcf_${m}`, m); });
    phe.forEach((e) => { const m = toString(e); consider(`phe_${m}`, m); });
    fwe.forEach((e) => { const m = toString(e); consider(`fwe_${m}`, m); });
    fwd.forEach((e) => { if (checkIfLogIsRecent(e)) consider(`fwd_${e}`, stripTs(e)); });
    previousErrorsRef.current = seen;
    if (newToasts.length) {
      setToasts((prev) => {
        const all = [...prev, ...newToasts];
        return all.length > MAX_TOASTS ? all.slice(all.length - MAX_TOASTS) : all;
      });
    }
  }, [
    stateData.fw_state?.fire_check_failures,
    stateData.fw_state?.proto_handler_errors,
    stateData.fw_error,
    stateData.fw_d_error,
  ]);

  const dismissToast = (id) => setToasts((p) => p.filter((t) => t.id !== id));

  const linkOk = isConnected && wsAlive;
  const switches = virtualSwitchView(stateData.fw_state, linkOk);
  const daemonTone = !linkOk ? "neutral" : daemonActive ? "ok" : "danger";
  const daemonLabel = !linkOk ? "—" : daemonActive ? "Active" : "Down";

  let dongleTone = "neutral";
  let dongleLabel = "—";
  if (linkOk && daemonActive) {
    if (!deviceRunning) { dongleTone = "danger"; dongleLabel = "Silent"; }
    else if (!activeProtocol) { dongleTone = "warn"; dongleLabel = "Unbound"; }
    else { dongleTone = "ok"; dongleLabel = activeProtocol; }
  }

  // Dongle firmware freshness (see StatusBar.jsx for the full rationale).
  const dongleFwVersion = stateData.fw_state?.dongle_fw_version ?? null;
  const latestDongleVersion = latestForBoard(
    latestFirmware, stateData.fw_state?.dongle_board_type, "dongle",
    stateData.fw_state?.dongle_radio,
  )?.version ?? null;
  const dongleFwStale = fwOutOfDate(dongleFwVersion, latestDongleVersion);

  const rfSettings = stateData.fw_state?.settings?.rf || {};
  const wirelessLink = rfSettings.link === DONGLE_LINK_WIRELESS;
  const restartDongle = useCallback(async () => {
    if (restartingDongle) return;
    setRestartingDongle(true);
    const payload = selectSerialPayload({
      addr: rfSettings.addr,
      baud: rfSettings.baud,
      protocol: rfSettings.protocol,
      link: rfSettings.link,
      hubHost: rfSettings.hub_host,
    });
    try {
      await axios.post("/api/system/cmd_daemon", payload, {
        headers: { "Content-Type": "application/json" },
      });
    } catch (err) {
      const msg = err?.response?.data?.error || err?.message || "Failed to restart base";
      setToasts((prev) => {
        const next = [...prev, { id: Date.now() + Math.random(), message: `Base restart failed: ${msg}` }];
        return next.length > MAX_TOASTS ? next.slice(next.length - MAX_TOASTS) : next;
      });
    } finally {
      setRestartingDongle(false);
    }
  }, [restartingDongle, rfSettings.addr, rfSettings.baud, rfSettings.protocol, rfSettings.link, rfSettings.hub_host]);

  const showLabel = !isShowLoaded ? "—" : isShowRunning ? "Running" : "Loaded";
  const showTone = !isShowLoaded ? "neutral" : isShowRunning ? "live" : "ok";

  const cursorText = useMemo(() => {
    const v = Number(fwCursor);
    if (!Number.isFinite(v) || v < 0) return "—";
    const m = Math.floor(v / 60);
    const s = Math.floor(v % 60);
    return `${m}:${String(s).padStart(2, "0")}`;
  }, [fwCursor]);

  const receiverSummary = useMemo(
    () =>
      summarizeReceivers({
        liveReceivers: stateData.fw_state?.receivers || {},
        configReceivers: systemConfig?.receivers || {},
        scope: stateData.fw_state?.settings?.receiver_scope,
        ignored: stateData.fw_state?.settings?.receiver_ignored,
        isOnline: (_id, live) => isLmtOnline(live?.status?.lmt),
      }),
    [stateData, systemConfig?.receivers]
  );

  const receiverTone =
    receiverSummary.total === 0
      ? "neutral"
      : receiverSummary.online === receiverSummary.total
      ? "ok"
      : receiverSummary.online === 0
      ? "danger"
      : "warn";

  return (
    <>
      <div className="fixed bottom-20 left-2 right-2 z-[10000] flex flex-col-reverse gap-1.5 pointer-events-none">
        {toasts.map((t) => (
          <div key={t.id} className="pointer-events-auto">
            <Toast message={t.message} onDismiss={() => dismissToast(t.id)} duration={30000} />
          </div>
        ))}
      </div>

      {/* Anchored software-override banner. Self-hides when nothing is
          forced; full-bleed above the status sheet so it's unmissable. */}
      <GpioOverrideBar compact />
      <ControlOnBar compact />

      <div className="px-2">
        {/* Top row: hero summary + expander toggle. Tap anywhere on the
            row to flip expanded state; controls within the row stop
            propagation so they keep working. */}
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="w-full flex items-center gap-2 h-10 text-left"
          aria-expanded={expanded}
          aria-label="Toggle status details"
        >
          {/* Link pill -- mirrors the desktop button's tap-to-reconnect
              behaviour but stops propagation so the row toggle doesn't
              also collapse the sheet. */}
          <span
            role="button"
            tabIndex={0}
            onClick={(e) => {
              e.stopPropagation();
              isConnected ? disconnectWebSocket() : connectWebSocket();
            }}
            className={cn(
              "inline-flex items-center gap-1 px-1.5 h-7 rounded-sm border text-2xs font-medium shrink-0",
              isConnected && wsAlive
                ? "border-border-subtle text-fg-secondary"
                : "border-danger/50 text-danger-fg bg-danger-bg"
            )}
            title={isConnected ? "Disconnect from daemon" : "Reconnect to daemon"}
          >
            {isConnected && wsAlive ? (
              <MdSignalWifi4Bar className="text-base" aria-hidden />
            ) : (
              <MdSignalWifiOff className="text-base" aria-hidden />
            )}
            {isConnected && wsAlive ? "Link" : (
              <span className="inline-flex items-center gap-1">
                <MdRefresh aria-hidden /> Reconnect
              </span>
            )}
          </span>

          <span className="h-5 w-px bg-border-subtle shrink-0" aria-hidden />

          <span className="inline-flex items-center gap-1.5 min-w-0">
            <DongleLinkIcon link={rfSettings.link} tone={dongleTone} pulse={dongleTone === "live"} />
            <span
              className={cn(
                "truncate font-mono text-xs",
                dongleTone === "danger" && "text-danger-fg",
                dongleTone === "warn" && "text-warn-fg",
                dongleTone === "ok" && "text-fg-primary",
                dongleTone === "neutral" && "text-fg-muted"
              )}
              title={wirelessLink
                ? `Base: ${dongleLabel} · hub ${rfSettings.hub_host || DONGLE_DEFAULTS.hubHost}`
                : `Base: ${dongleLabel}`}
            >
              {dongleLabel}
            </span>
            {dongleTone === "ok" && deviceIsTransmitting ? (
              <span
                className="inline-flex items-center gap-0.5 text-2xs text-live font-semibold"
                title="Base is actively transmitting"
              >
                <span className="w-1.5 h-1.5 rounded-full bg-live animate-livePulse" />
                TX
              </span>
            ) : null}
            {dongleTone === "ok" && dongleFwStale ? (
              <Badge
                tone="warn"
                size="xs"
                title={`Base firmware v${latestDongleVersion} available (running v${dongleFwVersion}).`}
              >
                Update v{latestDongleVersion}
              </Badge>
            ) : null}
          </span>

          <span className="h-5 w-px bg-border-subtle shrink-0" aria-hidden />

          <Stat
            label="Rcv"
            value={`${receiverSummary.online}/${receiverSummary.total}`}
            tone={receiverTone}
            dot
            size="sm"
            numeric
          />

          <span className="ml-auto inline-flex items-center gap-1 shrink-0 pl-1">
            <span className="font-mono text-xs num text-fg-secondary">
              {cursorText}
            </span>
            <span className="text-fg-muted">
              {expanded ? <MdExpandMore /> : <MdExpandLess />}
            </span>
          </span>
        </button>

        {/* Its own line: beside the items above it would squeeze out the
            base name and its warnings on a 360px phone. */}
        {switches && !expanded ? (
          <button
            type="button"
            onClick={() => setExpanded(true)}
            aria-expanded={false}
            className="w-full h-8 flex items-center border-t border-border-subtle text-xs text-fg-secondary"
          >
            <VirtualSwitchSummary view={switches} />
          </button>
        ) : null}

        {expanded ? (
          <div className="pb-2 pt-1 border-t border-border-subtle grid grid-cols-2 gap-2 text-xs">
            <div className="flex items-center justify-between">
              <span className="eyebrow">Daemon</span>
              <span className={cn(
                "font-medium",
                daemonTone === "ok" && "text-fg-primary",
                daemonTone === "danger" && "text-danger-fg",
                daemonTone === "neutral" && "text-fg-muted"
              )}>{daemonLabel}</span>
            </div>
            <div className="flex items-center justify-between">
              <span className="eyebrow">Show</span>
              <span className={cn(
                "font-medium",
                showTone === "ok" && "text-fg-primary",
                showTone === "live" && "text-live-fg",
                showTone === "neutral" && "text-fg-muted"
              )}>{showLabel}</span>
            </div>
            <div className="flex items-center justify-between col-span-2">
              <span className="eyebrow">Cursor</span>
              <span className="font-mono text-base text-fg-primary num">{cursorText}</span>
            </div>
            {linkOk && switchlessBase ? (
              <span className="col-span-2 text-xs text-fg-secondary">Switchless USB base · No physical switch inputs</span>
            ) : null}
            <VirtualSwitchList fw={stateData.fw_state} live={linkOk} className="col-span-2" />
            {dongleTone === "danger" && dongleLabel === "Silent" ? (
              <button
                type="button"
                onClick={(e) => { e.stopPropagation(); restartDongle(); }}
                disabled={restartingDongle}
                className={cn(
                  "col-span-2 inline-flex items-center justify-center gap-1.5",
                  "px-2 h-8 rounded-sm border text-xs font-medium",
                  "border-danger/50 text-danger-fg bg-danger-bg",
                  "disabled:opacity-60 disabled:cursor-not-allowed"
                )}
              >
                <MdRestartAlt className={cn(restartingDongle && "animate-spin")} />
                {restartingDongle ? "Restarting…" : "Restart base"}
              </button>
            ) : null}
            {linkOk && daemonActive && isManualFire ? (
              <div className="col-span-2 flex justify-center">
                <Badge tone="armed" leading={<Dot tone="armed" pulse />}>
                  Manual fire on
                </Badge>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </>
  );
}
