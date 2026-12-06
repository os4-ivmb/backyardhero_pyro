import useStateFields from "@/store/useStateFields";
import { useCallback, useEffect, useRef, useState } from "react";
import axios from "axios";
import {
  MdRefresh,
  MdCheckCircle,
  MdComputer,
  MdRestartAlt,
  MdCloudDownload,
} from "react-icons/md";
import useAppStore from "@/store/useAppStore";
import { Badge, Button } from "@/design";
import { HARDWARE } from "@/util/clientEnv";
import { fwOutOfDate, latestForBoard, normalizeRadio, RADIO_LABEL } from "@/util/firmwareVersion";
import {
  DONGLE_KIND_LABEL,
  DONGLE_LINK_WIRELESS,
  dongleKind,
} from "@/util/dongleLink";
import DongleLinkIcon from "../common/DongleLinkIcon";

// Settings footer: shows the running Host (desktop app) + Dongle firmware
// versions and whether newer ones are available. Host updates are driven by
// the Electron auto-updater (it downloads in the background and prompts to
// restart); this surface mirrors its state via /api/system/host_update and
// offers a "Restart & install" once an update is downloaded. Dongle freshness
// reuses the existing firmware-latest plumbing (DongleFlashPanel does the
// actual flashing).

// The footer polls host_update while mounted so it reflects the background
// auto-updater (which checks 15s after launch, then every 6h, entirely in the
// Electron main process). We poll slowly when idle so a background
// check/download that starts while Settings is open still surfaces as
// "Downloading…"/"Update ready" without the operator hitting refresh, and
// fast once an update is actively in flight.
const ACTIVE_POLL_MS = 3000;
const IDLE_POLL_MS = 15000;
const ACTIVE_PHASES = new Set(["checking", "downloading"]);

export default function VersionFooter() {
  const stateData = useStateFields(["fw_state.dongle_board_type", "fw_state.dongle_fw_version", "fw_state.dongle_radio"]);
  const { latestFirmware, fetchLatestFirmware, systemConfig } = useAppStore();

  const [host, setHost] = useState(null); // /api/system/host_update payload
  const [checking, setChecking] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [installAttempted, setInstallAttempted] = useState(false);
  const pollRef = useRef(null);

  const fetchHostUpdate = useCallback(async (refresh = false) => {
    try {
      const { data } = await axios.get("/api/system/host_update", {
        params: refresh ? { refresh: 1 } : undefined,
      });
      setHost(data);
      return data;
    } catch (e) {
      // Non-desktop / offline: leave host info null so we just don't render
      // the host row's update controls.
      return null;
    }
  }, []);

  useEffect(() => {
    fetchHostUpdate(false);
  }, [fetchHostUpdate]);

  // One-shot follow-ups after Check / Install. Cleared on unmount so none
  // fires (and sets state) after the footer is gone.
  const laterRef = useRef(new Set());
  const later = useCallback((fn, ms) => {
    const id = setTimeout(() => {
      laterRef.current.delete(id);
      fn();
    }, ms);
    laterRef.current.add(id);
  }, []);
  useEffect(() => {
    const timers = laterRef.current;
    return () => {
      timers.forEach(clearTimeout);
      timers.clear();
    };
  }, []);

  // Poll continuously while mounted so a background check/download surfaces on
  // its own. Self-scheduling timeout picks the cadence from the latest phase:
  // fast (3s) while checking/downloading, slow (15s) otherwise. This is what
  // lets the badge move idle -> Downloading X% -> Update ready without the
  // operator pressing "Check for updates".
  useEffect(() => {
    let cancelled = false;
    const schedule = (ms) => {
      pollRef.current = setTimeout(tick, ms);
    };
    const tick = async () => {
      const data = await fetchHostUpdate(false);
      if (cancelled) return;
      const active = ACTIVE_PHASES.has(data?.updater?.phase);
      schedule(active ? ACTIVE_POLL_MS : IDLE_POLL_MS);
    };
    schedule(IDLE_POLL_MS);
    return () => {
      cancelled = true;
      if (pollRef.current) {
        clearTimeout(pollRef.current);
        pollRef.current = null;
      }
    };
  }, [fetchHostUpdate]);

  const handleCheck = useCallback(async () => {
    setChecking(true);
    try {
      // Dongle: refresh the static-site firmware manifest (shared store).
      // Host: bypass the manifest TTL and, on desktop, nudge the Electron
      // updater to re-check its feed too.
      await Promise.all([
        fetchLatestFirmware(true),
        fetchHostUpdate(true),
      ]);
      if (host?.isDesktop) {
        try {
          await axios.post("/api/system/host_update", { action: "check" });
        } catch {
          /* best effort */
        }
        // Give the updater a beat to write its status, then refresh.
        later(() => fetchHostUpdate(false), 1500);
      }
    } finally {
      setChecking(false);
    }
  }, [fetchLatestFirmware, fetchHostUpdate, host?.isDesktop, later]);

  const handleInstall = useCallback(async () => {
    setInstalling(true);
    setInstallAttempted(true);
    try {
      await axios.post("/api/system/host_update", { action: "install" });
    } catch {
      setInstalling(false);
      return;
    }
    // Normally the app quits and relaunches before this fires. The updater
    // can also refuse (show loaded, nothing downloaded) or fall back after
    // its 20 s watchdog; then re-enable the button and show its message.
    later(() => {
      setInstalling(false);
      fetchHostUpdate(false);
    }, 25000);
    later(() => fetchHostUpdate(false), 1500);
  }, [fetchHostUpdate, later]);

  // Hardware-only surface. The cloud authoring build has no host/dongle.
  if (!HARDWARE) return null;

  const runningHost = host?.running || systemConfig?.host?.app_version || null;
  const isDesktop = !!host?.isDesktop;
  const latestHostVersion = host?.latest?.available ? host.latest.version : null;
  const hostStale = !!host?.latest?.stale;

  const dongleFw = stateData?.fw_state?.dongle_fw_version ?? null;
  const latestDongle = latestForBoard(
    latestFirmware, stateData?.fw_state?.dongle_board_type, "dongle",
    stateData?.fw_state?.dongle_radio,
  );
  const latestDongleVersion = latestDongle?.version ?? null;
  const dongleOutOfDate = fwOutOfDate(dongleFw, latestDongleVersion);
  const dongleLink = stateData?.fw_state?.settings?.rf?.link ?? null;
  const dongleType = dongleKind(stateData?.fw_state?.dongle_board_type, dongleLink);
  const dongleRadio = normalizeRadio(stateData?.fw_state?.dongle_radio);

  return (
    <div className="mt-8 pt-4 border-t border-border-subtle">
      <div className="flex items-center justify-between gap-3 mb-3">
        <span className="eyebrow">Versions</span>
        <Button
          variant="ghost"
          size="xs"
          onClick={handleCheck}
          leading={<MdRefresh className={checking ? "animate-spin" : ""} />}
          disabled={checking}
        >
          Check for updates
        </Button>
      </div>

      <div className="flex flex-col gap-2 text-sm">
        <HostRow
          running={runningHost}
          isDesktop={isDesktop}
          latestVersion={latestHostVersion}
          outOfDate={!!host?.outOfDate}
          stale={hostStale}
          updater={host?.updater}
          installing={installing}
          installAttempted={installAttempted}
          onInstall={handleInstall}
        />
        <DongleRow
          running={dongleFw}
          latestVersion={latestDongleVersion}
          outOfDate={dongleOutOfDate}
          stale={!!latestDongle?.stale}
          kind={dongleType}
          link={dongleLink}
          radio={dongleRadio}
        />
      </div>
    </div>
  );
}

function VersionLine({ icon, label, value, children }) {
  return (
    <div className="flex items-center gap-2 flex-wrap">
      <span className="text-fg-muted text-base shrink-0">{icon}</span>
      <span className="eyebrow w-16 shrink-0">{label}</span>
      <span className="font-mono text-fg-primary num">{value}</span>
      {children}
    </div>
  );
}

function HostRow({
  running,
  isDesktop,
  latestVersion,
  outOfDate,
  stale,
  updater,
  installing,
  installAttempted,
  onInstall,
}) {
  const phase = updater?.phase;
  // The updater's note for the operator: how to update a manual build, or
  // why an install request was refused.
  const note =
    updater?.message && (phase === "manual" || (phase === "downloaded" && installAttempted))
      ? updater.message
      : null;
  const pct = updater?.progress_pct;

  let badge = null;
  let action = null;

  if (phase === "downloaded") {
    badge = <Badge tone="ok" size="xs">Update ready</Badge>;
    action = (
      <Button
        variant="primary"
        size="xs"
        leading={<MdRestartAlt />}
        onClick={onInstall}
        loading={installing}
        disabled={installing}
        title={`Restart and install v${updater?.available_version ?? latestVersion ?? ""}`}
      >
        Restart &amp; install
      </Button>
    );
  } else if (phase === "manual") {
    // Builds that can't install updates themselves (unsigned macOS): the
    // updater found a new version and hands over a download link instead.
    const v = updater?.available_version ?? latestVersion;
    badge = (
      <Badge tone="warn" size="xs" title={updater?.message || undefined}>
        {v ? `Update v${v} available` : "Update available"}
      </Badge>
    );
    action = updater?.download_url ? (
      <a
        href={updater.download_url}
        target="_blank"
        rel="noreferrer"
        className="text-xs text-fg-secondary hover:text-fg-primary underline inline-flex items-center gap-1"
        title={updater?.message || "Download the new version"}
      >
        <MdCloudDownload /> Download
      </a>
    ) : null;
  } else if (phase === "downloading") {
    badge = (
      <Badge tone="live" size="xs">
        Downloading{typeof pct === "number" ? ` ${pct}%` : "…"}
      </Badge>
    );
  } else if (outOfDate && latestVersion) {
    badge = (
      <Badge tone="warn" size="xs" title={`v${latestVersion} available`}>
        Update v{latestVersion} available
      </Badge>
    );
    // On the desktop the updater auto-downloads; show a hint rather than a
    // manual button. Off-desktop (Pi/docker) host updates live in the
    // Network → System update panel.
    if (!isDesktop) {
      action = (
        <span className="text-xs text-fg-muted inline-flex items-center gap-1">
          <MdCloudDownload /> Update via System update
        </span>
      );
    }
  } else if (running) {
    badge = (
      <Badge tone="neutral" size="xs">
        <span className="inline-flex items-center gap-1">
          <MdCheckCircle className="text-ok-fg" /> Up to date
        </span>
      </Badge>
    );
  }

  const value = running ? `v${running}` : "—";

  return (
    <VersionLine icon={<MdComputer />} label="Host" value={value}>
      {badge}
      {action}
      {stale && (
        <span className="text-2xs text-fg-muted">(cached — couldn&apos;t reach server)</span>
      )}
      {note && <span className="text-2xs text-fg-muted">{note}</span>}
      {phase === "error" && updater?.error && (
        <span className="text-2xs text-danger-fg truncate max-w-[20rem]" title={updater.error}>
          updater: {updater.error}
        </span>
      )}
    </VersionLine>
  );
}

function DongleRow({ running, latestVersion, outOfDate, stale, kind, link, radio }) {
  let badge = null;
  if (outOfDate && latestVersion) {
    badge = (
      <Badge
        tone="warn"
        size="xs"
        title="Flash in Settings → Debug → Base firmware update"
      >
        Update v{latestVersion} available
      </Badge>
    );
  } else if (running != null && latestVersion != null) {
    badge = (
      <Badge tone="neutral" size="xs">
        <span className="inline-flex items-center gap-1">
          <MdCheckCircle className="text-ok-fg" /> Up to date
        </span>
      </Badge>
    );
  }

  const value = running != null ? `v${running}` : "unknown";

  const wireless = link === DONGLE_LINK_WIRELESS;
  // v37: only receivers with the same radio can join this base.
  const linkLabel = (wireless ? "Wireless" : "USB") +
    (radio != null && RADIO_LABEL[radio] ? ` · ${RADIO_LABEL[radio]}` : "");

  return (
    <VersionLine
      icon={<DongleLinkIcon link={link} className="text-base" />}
      label="Base"
      value={value}
    >
      {kind ? (
        <span
          className="text-xs text-fg-secondary"
          title={kind === "omni"
            ? "Omni board with a base expansion board (byh_omni firmware)"
            : "Legacy dongle board (os4_dongle firmware)"}
        >
          {DONGLE_KIND_LABEL[kind]} · {linkLabel}
        </span>
      ) : (
        <span className="text-xs text-fg-secondary">{linkLabel}</span>
      )}
      {badge}
      {stale && (
        <span className="text-2xs text-fg-muted">(cached — couldn&apos;t reach server)</span>
      )}
    </VersionLine>
  );
}
