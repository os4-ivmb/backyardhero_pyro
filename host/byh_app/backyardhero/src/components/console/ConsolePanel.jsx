import { cueNumber } from "@/util/control";
import React, { useEffect, useMemo, useRef, useState } from "react";

import useAppStore from "@/store/useAppStore";
import useStateAppStore, { isLmtOnline } from "@/store/useStateAppStore";
import useAppMode from "@/design/useAppMode";

import ShowPicker from "./ShowPicker";
import ShowControl from "./ShowControl";
import ShowHealthStrip from "./ShowHealthStrip";
import ShowDetails from "./ShowDetails";
import ManualSequenceConsole from "./ManualSequenceConsole";
import Timeline from "../common/Timeline";
import { Preview, usePreviewScene } from "@/components/simulation/Simulation";
import { useTimelineProfiles } from "@/utils/useTimelineProfiles";
import { buildShowReceiverCueMap } from "@/util/showReceivers";
import { Card } from "@/design";
import { isPollableReceiver } from "@/util/receivers";
import { parseAudioField, totalShowAudioDuration } from "@/utils/audioTracks";
import { isManualSequenceShow, showConfigOf } from "@/util/showConfig";
import { applySegmentToCue } from "@/util/segments";
import { fixtureIndex, lightReceiverIds } from "@/util/dmx";

// ---------------------------------------------------------------------------
// ConsolePanel — the operational console (replaces homepanel/StatusPanel.jsx).
//
// Layout when a show is staged (top to bottom):
//
//   ┌────────────────────────────────────────────────────────────┐
//   │ ShowControl   primary action + cursor + preview            │
//   ├────────────────────────────────────────────────────────────┤
//   │ ShowHealthStrip   4 receiver pre-flight metrics, calm      │
//   ├────────────────────────────────────────────────────────────┤
//   │ Timeline (gets the visual majority of the screen)          │
//   ├────────────────────────────────────────────────────────────┤
//   │ ShowDetails  collapsible: errors / status explainer        │
//   └────────────────────────────────────────────────────────────┘
//
// When no show is staged → ShowPicker takes the whole canvas.
// ---------------------------------------------------------------------------

export default function ConsolePanel({ setCurrentTab }) {
  const {
    stagedShow, shows, setStagedShow, setLoadedShow, inventory, inventoryById, systemConfig,
    simulationDefault, receivers, saveConsoleSettings,
  } = useAppStore();
  const stateData = useStateAppStore((s) => s.stateData);
  const { isShowLoaded } = useAppMode();
  const syncTest = stateData.fw_state?.sync_test?.test || null;
  const otherShowsTest = !!syncTest && syncTest.show_id !== stagedShow?.id;

  const [timeCursor, setTimeCursor] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  // Console-only rehearsal aid: when on, the operator can scrub the
  // (otherwise read-only) timeline and the preview audio seeks to match.
  // Gated to the pre-show phase below — a loaded/live show drives the
  // cursor from the daemon, so manual scrubbing is disabled there.
  const [scrubEnabled, setScrubEnabled] = useState(false);
  // A user scrub is delivered to MiniWave as a bumped {seq, sec} so it seeks
  // once per gesture-step regardless of play state (a plain time value would
  // be indistinguishable from an audio-driven cursor update and could loop).
  const [audioSeekReq, setAudioSeekReq] = useState(null);
  const seekSeqRef = useRef(0);
  const [countdownSeconds, setCountdownSeconds] = useState(null);
  const [audioIsPlaying, setAudioIsPlaying] = useState(false);
  // Working show-level audio sync offset (ms). Positive = music plays
  // BEFORE cue 0 (audio is "ahead"); negative = music plays after.
  // Seeded from the saved value when a show is staged; mutated by the
  // ±50ms scrubber in ShowControl while a rehearsal is going. The
  // sst-based start scheduler below uses this value to fire the audio
  // earlier or later than the daemon's start instant so the operator
  // can dial out the systematic browser/audio-driver startup delay.
  const [liveAudioOffsetMs, setLiveAudioOffsetMs] = useState(0);
  useEffect(() => {
    setLiveAudioOffsetMs(
      Number.isFinite(stagedShow?.audioOffsetMs) ? stagedShow.audioOffsetMs : 0
    );
    // Reset is keyed on the show identity, not the offset value, so a
    // save round-trip back into stagedShow doesn't clobber whatever the
    // operator was working on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stagedShow?.id]);
  const lastUpdateTimeRef = useRef(null);
  const requestRef = useRef(null);
  const countdownIntervalRef = useRef(null);
  const prevProtoHandlerStatusRef = useRef(null);
  const useAudioTimeRef = useRef(false);

  // -------------------------------------------------------------------------
  // Receiver online check (preserved from StatusPanel). The result feeds the
  // ShowControl hint and the ShowHealth strip.
  // -------------------------------------------------------------------------
  // "All receivers online" gates the Load action's warning chip. It only
  // considers pollable receivers -- TX-only units (bilusocn) can never
  // report status back, so we don't block on them.
  const lights = useMemo(() => fixtureIndex(stagedShow?.showReceivers), [stagedShow?.showReceivers]);

  const allReceiversOnline = useMemo(() => {
    if (!stagedShow || !stagedShow.items) return true;
    const receivers = stateData.fw_state?.receivers || systemConfig?.receivers || {};
    const showReceivers = new Set(lightReceiverIds(stagedShow));
    stagedShow.items.forEach((item) => {
      if (!item.zone || !cueNumber(item)) return;
      Object.entries(receivers).forEach(([k, r]) => {
        if (!isPollableReceiver(r)) return;
        if (r.cues?.[item.zone]?.includes(cueNumber(item))) showReceivers.add(k);
      });
    });
    let allOnline = true;
    showReceivers.forEach((k) => {
      const r = receivers[k];
      if (!r) { allOnline = false; return; }
      const lmt = r.status?.lmt;
      if (lmt) { if (!isLmtOnline(lmt)) allOnline = false; }
      else if (r.connectionStatus !== "good") allOnline = false;
    });
    return allOnline;
  }, [stagedShow, stateData, systemConfig]);

  // -------------------------------------------------------------------------
  // Sync UI staged/loaded show with daemon's loaded_show_id on first connect.
  // -------------------------------------------------------------------------
  useEffect(() => {
    if (!stateData.fw_state?.loaded_show_id || !shows.length) return;
    const found = shows.find((s) => s.id === stateData.fw_state.loaded_show_id);
    if (!found) return;
    if (found.summary) {
      useAppStore.getState().fetchShowDetail(found).catch(error => console.error('Could not restore show', error));
      return;
    }
    let parsedItems = [];
    try {
      parsedItems = JSON.parse(found.display_payload).map((pi) => applySegmentToCue({ ...inventoryById[pi.itemId], ...pi }, inventoryById[pi.itemId]));
    } catch { /* tolerate */ }
    let audioTracks = [];
    let audioFile = null;
    let audioOffsetMs = 0;
    if (found.audio_file) {
      try {
        const r = parseAudioField(JSON.parse(found.audio_file));
        audioTracks = r.tracks;
        audioOffsetMs = r.audioOffsetMs;
        audioFile = audioTracks[0] || null;
      } catch { /* */ }
    }
    const merged = { ...found, items: parsedItems, audioFile, audioTracks, audioOffsetMs };
    setStagedShow(merged);
    setLoadedShow(merged);
  }, [stateData.fw_state?.loaded_show_id, shows, inventoryById, setStagedShow, setLoadedShow]);

  // -------------------------------------------------------------------------
  // Audio start/stop tracking. A sync test runs through this too, with the
  // click track in place of the soundtrack (ShowControl), unless the test is
  // for a show staged on another console.
  //
  // The daemon publishes `sst` (laptop wall-clock ms at which cue 0 will
  // fire) once the proto handler reaches START_CONFIRMED. We schedule
  // the audio play directly off that timestamp instead of waiting for
  // the proto_handler_status change to STARTED to round-trip through
  // the websocket -> store -> render -> effect -> MiniWave -> play()
  // chain. Sidestepping that chain takes the systematic music-vs-cues
  // delay from ~50-100ms down to one React commit + wavesurfer's own
  // play() startup, which is in the noise of the per-song offset
  // scrubber.
  // -------------------------------------------------------------------------
  useEffect(() => {
    const status = stateData.fw_state?.proto_handler_status;
    const sst = stateData.fw_state?.sst;
    // STARTED counts too: with a negative offset the music is still waiting
    // when cue 0 fires, and the status change must not cancel its timer.
    if ((status !== "START_CONFIRMED" && status !== "STARTED") || !(sst > 0) || otherShowsTest) return;
    // sign convention: +offset = audio starts BEFORE sst, so the
    // wake-up time we schedule is `sst - offset`. setTimeout with a
    // non-positive delay fires immediately, which correctly handles a
    // mid-countdown nudge that pushes the wake-up into the past.
    const audioStartMs = sst - liveAudioOffsetMs;
    const delay = Math.max(0, audioStartMs - Date.now());
    const timer = setTimeout(() => setAudioIsPlaying(true), delay);
    // If the operator aborts mid-countdown the status leaves
    // these two and this effect re-runs, clearing the timer so
    // we don't kick off audio after the show has been cancelled. Also
    // re-runs on offset change so a live nudge during the countdown
    // re-aims the timer.
    return () => clearTimeout(timer);
  }, [stateData.fw_state?.proto_handler_status, stateData.fw_state?.sst, liveAudioOffsetMs, otherShowsTest]);

  // Fallback / stop. The scheduled timer above covers any start whose `sst`
  // is known, including a page refresh into a running show (MiniWave then
  // joins at the right spot). This covers the rest:
  //   * STARTED without a usable sst, so audio still kicks on.
  //   * Leaving the start states -> stop audio. That includes an abort during
  //     the countdown, when a positive offset has already started the music.
  useEffect(() => {
    const cur = stateData.fw_state?.proto_handler_status;
    const prev = prevProtoHandlerStatusRef.current;
    const sst = stateData.fw_state?.sst;
    if (cur === "STARTED" && prev !== "STARTED" && !(sst > 0)) setAudioIsPlaying(true);
    if (cur !== "STARTED" && cur !== "START_CONFIRMED") setAudioIsPlaying(false);
    prevProtoHandlerStatusRef.current = cur;
  }, [stateData.fw_state?.proto_handler_status, stateData.fw_state?.sst]);

  // We treat the show as "audio-driven" if at least one track has a URL.
  // The legacy single audioFile alias keeps working for any older shows
  // that haven't been migrated; the canonical source is audioTracks.
  const hasAudio =
    (Array.isArray(stagedShow?.audioTracks) &&
      stagedShow.audioTracks.some((t) => t?.url)) ||
    !!stagedShow?.audioFile?.url;

  const protoStatus = stateData.fw_state?.proto_handler_status || "";
  const isLive = !syncTest && (!!stateData.fw_state?.show_running || protoStatus.startsWith("START"));
  const canScrub = !isShowLoaded && !isLive && protoStatus !== "LOADING" && protoStatus !== "LOADED"
    && !syncTest;
  const manual = isManualSequenceShow(stagedShow);
  const profiles = useTimelineProfiles(manual ? null : stagedShow?.items);
  const layoutReceivers = useMemo(() => buildShowReceiverCueMap(
    receivers && Object.keys(receivers).length ? receivers : systemConfig?.receivers,
    stagedShow?.showReceivers,
  ), [receivers, systemConfig?.receivers, stagedShow?.showReceivers]);
  const showConfig = showConfigOf(stagedShow);
  const simulationEnabled = showConfig.simulation3d ?? simulationDefault;
  const scene = usePreviewScene(simulationEnabled && canScrub && !manual,
    stagedShow?.items, layoutReceivers, stagedShow?.receiverLocations, inventory, profiles, stagedShow?.id, stagedShow?.showReceivers);
  const previewEnd = Math.max(Number(stagedShow?.duration) || 0, scene?.duration || 0,
    totalShowAudioDuration(stagedShow?.audioTracks));

  useEffect(() => {
    if (!isLive) {
      setTimeCursor(0);
      setIsPlaying(false);
      setAudioSeekReq(null);
    }
  }, [stagedShow?.id]);

  useEffect(() => {
    if (isPlaying && !useAudioTimeRef.current && timeCursor >= previewEnd) setIsPlaying(false);
  }, [isPlaying, timeCursor, previewEnd]);

  // Preview audio owns the cursor while a track is playing.
  const handleAudioTimeUpdate = (time) => {
    if (isPlaying && hasAudio) {
      setTimeCursor(time);
      useAudioTimeRef.current = true;
    }
  };

  // Audio window ended (last track finished, or the cursor moved outside the
  // audio) — hand the cursor back to the wall-clock ticker so the rest of the
  // (audio-less) show keeps advancing during a preview. Clearing the
  // timestamp baseline avoids a jump on the next tick.
  const handleAudioInactive = () => {
    useAudioTimeRef.current = false;
    lastUpdateTimeRef.current = null;
  };

  // A user scrub on the timeline. Bump the sequence so MiniWave treats each
  // step as a distinct seek. The cursor itself is already set by the Timeline
  // via setTimeCursor; this only drives the audio seek.
  const requestAudioSeek = (sec) => {
    seekSeqRef.current += 1;
    setAudioSeekReq({ seq: seekSeqRef.current, sec });
  };

  // Manual cursor tick when audio isn't driving (preserved).
  const updateCursor = (timestamp) => {
    if (hasAudio && useAudioTimeRef.current) {
      requestRef.current = requestAnimationFrame(updateCursor);
      return;
    }
    if (!lastUpdateTimeRef.current) lastUpdateTimeRef.current = timestamp;
    const elapsed = (timestamp - lastUpdateTimeRef.current) / 1000;
    // The canvas interpolates between samples. Avoid re-rendering the
    // whole console at the display refresh rate during silent playback.
    if (elapsed >= 0.05) {
      setTimeCursor((prev) => Math.min(prev + elapsed, previewEnd));
      lastUpdateTimeRef.current = timestamp;
    }
    requestRef.current = requestAnimationFrame(updateCursor);
  };

  useEffect(() => {
    if (stateData.fw_state?.show_running) setTimeCursor(stateData.fw_cursor);
  }, [stateData.fw_state?.show_running, stateData.fw_cursor]);

  useEffect(() => {
    if (isPlaying && stagedShow?.items) {
      requestRef.current = requestAnimationFrame(updateCursor);
    } else {
      cancelAnimationFrame(requestRef.current);
    }
    return () => cancelAnimationFrame(requestRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isPlaying, stagedShow, previewEnd]);

  // Countdown timer for START_CONFIRMED phase.
  useEffect(() => {
    const status = stateData.fw_state?.proto_handler_status;
    const sst = stateData.fw_state?.sst;
    if (status === "START_CONFIRMED" && sst) {
      const tick = () => {
        const remaining = Math.max(0, Math.floor((sst - Date.now()) / 1000));
        setCountdownSeconds(remaining);
        if (remaining === 0 && countdownIntervalRef.current) {
          clearInterval(countdownIntervalRef.current);
          countdownIntervalRef.current = null;
        }
      };
      tick();
      if (countdownIntervalRef.current) clearInterval(countdownIntervalRef.current);
      countdownIntervalRef.current = setInterval(tick, 1000);
    } else {
      if (countdownIntervalRef.current) {
        clearInterval(countdownIntervalRef.current);
        countdownIntervalRef.current = null;
      }
      setCountdownSeconds(null);
    }
    return () => {
      if (countdownIntervalRef.current) clearInterval(countdownIntervalRef.current);
    };
  }, [stateData.fw_state?.proto_handler_status, stateData.fw_state?.sst]);

  // -------------------------------------------------------------------------
  // Derived flags reused by ShowControl / ShowDetails.
  // -------------------------------------------------------------------------
  const errors = useMemo(() => {
    return [
      ...(stateData.fw_state?.fire_check_failures || []),
      ...(stateData.fw_state?.proto_handler_errors || []),
    ];
  }, [stateData.fw_state?.fire_check_failures, stateData.fw_state?.proto_handler_errors]);

  const hasErrors = errors.length > 0;
  const isReadyToFire = isShowLoaded && !hasErrors;

  // Scrubbing is a pre-show rehearsal tool only. Once the show is loaded or
  // running the cursor is daemon-driven, so we neither allow manual scrubbing
  // nor surface it as available.
  const scrubActive = scrubEnabled && canScrub;

  // Preview is a pre-show rehearsal tool only. If the operator leaves it
  // running and then loads/fires the show, the Play/Pause button becomes
  // disabled (they can't stop it) and a stale `isPlaying` would keep MiniWave
  // in preview mode: its audio would drive the cursor against the daemon's
  // fw_cursor AND live audio would resume from the preview's position instead
  // of restarting from track 0. Force it off the moment we leave pre-show.
  useEffect(() => {
    if (!canScrub) setIsPlaying(false);
  }, [canScrub]);

  // Bumped on every play (local preview Play, or the show going live) so
  // ShowDetails expands onto its "Currently Firing" tab. A counter rather
  // than a boolean so each new play re-opens it even if the operator
  // collapsed the drawer in between.
  const [playSignal, setPlaySignal] = useState(0);
  const wasLiveRef = useRef(false);
  useEffect(() => {
    if (isLive && !wasLiveRef.current) setPlaySignal((n) => n + 1);
    wasLiveRef.current = isLive;
  }, [isLive]);

  // -------------------------------------------------------------------------
  // Render
  // -------------------------------------------------------------------------
  if (!stagedShow?.items) return <ShowPicker openSettings={(tab) => { useAppStore.setState({ settingsTab: tab }); setCurrentTab("setting"); }} />;
  if (manual) return <ManualSequenceConsole key={stagedShow.id} />;

  const playPreview = (play) => {
    setIsPlaying(play);
    if (play) {
      setPlaySignal((n) => n + 1);
      lastUpdateTimeRef.current = null;
      useAudioTimeRef.current = false;
      if (timeCursor >= previewEnd - 0.05) setTimeCursor(0);
    }
  };

  return (
    <div className="w-full max-w-7xl mx-auto px-4 sm:px-6 py-4 flex flex-col gap-3">
      <ShowControl
        timeCursor={timeCursor}
        previewDuration={canScrub ? previewEnd : undefined}
        isPlaying={isPlaying}
        setIsPlaying={playPreview}
        audioIsPlaying={audioIsPlaying}
        onAudioTimeUpdate={handleAudioTimeUpdate}
        countdownSeconds={countdownSeconds}
        isReadyToFire={isReadyToFire}
        hasErrors={hasErrors}
        allReceiversOnline={allReceiversOnline}
        errors={errors}
        liveAudioOffsetMs={liveAudioOffsetMs}
        onLiveAudioOffsetMsChange={setLiveAudioOffsetMs}
        scrubEnabled={scrubEnabled}
        onScrubEnabledChange={setScrubEnabled}
        canScrub={canScrub}
        audioSeekReq={audioSeekReq}
        onAudioInactive={handleAudioInactive}
      />

      <ShowHealthStrip />

      {scene && (
        <Preview key={stagedShow.id} scene={scene} height="clamp(260px, 40vh, 500px)"
          audienceAngle={showConfig.audienceAngle}
          onAudienceAngleChange={(audienceAngle) => saveConsoleSettings(stagedShow.id, { audienceAngle })}
          time={timeCursor} duration={previewEnd} playing={isPlaying} onPlay={playPreview}
          onSeek={(sec) => { setTimeCursor(sec); requestAudioSeek(sec); }} />
      )}

      <Card padding="none" tone="neutral" className="overflow-hidden">
        <Timeline
          persistKey="console"
          inventory={inventory}
          firingProfiles={profiles}
          items={stagedShow.items}
          lights={lights}
          setTimeCursor={setTimeCursor}
          timeCursor={timeCursor}
          readOnly
          allowScrub={scrubActive}
          onScrubSeek={requestAudioSeek}
          scrubMaxTime={previewEnd}
          audioTracks={stagedShow.audioTracks}
        />
      </Card>

      <ShowDetails
        errors={errors}
        protoHandlerStatus={syncTest ? "SYNC_TEST" : stateData.fw_state?.proto_handler_status}
        show={stagedShow}
        timeCursor={timeCursor}
        playSignal={playSignal}
      />
    </div>
  );
}
