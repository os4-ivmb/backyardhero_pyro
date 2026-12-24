import React, { useCallback, useEffect, useRef, useState } from "react";

import useStateAppStore from "@/store/useStateAppStore";
import { Button, Field, Modal, Slider } from "@/design";
import { SYNC_TEST, formatOffset, syncTestClock } from "@/util/syncTest";

// A start that has not shown up in the daemon's state by now was refused.
const START_TIMEOUT_MS = 5000;

// Follows the daemon's sync test for the staged show, and the offset the
// operator dials in, which is saved with the show when the test ends. The
// click track itself plays like a show's soundtrack (ConsolePanel).
export function useSyncTest({ showId, offsetMs, savedOffsetMs, setOffsetMs, saveOffset, callDaemon, onError }) {
  const state = useStateAppStore((s) => s.stateData.fw_state?.sync_test) || null;
  const test = state?.test || null;
  const active = !!test;
  const ours = active && test.show_id === showId;
  const [starting, setStarting] = useState(false);
  const [clock, setClock] = useState(null);
  const [savedNote, setSavedNote] = useState(null);
  // This console started the test or moved its offset, so its offset counts.
  // Any other console showing the same show follows along.
  const mine = useRef(false);
  const ran = useRef(false);
  // The start time is gone again while a test that ran is stopping.
  if (active) ran.current = !!test.sst || (test.stopping && ran.current);
  const latest = useRef({});
  latest.current = { ours, showId, offsetMs, savedOffsetMs, saveOffset, callDaemon, onError };

  const save = useCallback(async () => {
    const { offsetMs: ms, savedOffsetMs: saved, saveOffset: write, onError: fail } = latest.current;
    try {
      if (ms !== saved) await write(ms);
      // A test that failed before the first click has nothing to confirm.
      if (ran.current || ms !== saved) setSavedNote(`Audio offset ${formatOffset(ms)} is saved with this show.`);
    } catch (err) {
      fail(`Could not save the audio offset: ${err.message}`);
    }
  }, []);

  const start = async (durationSec) => {
    setSavedNote(null);
    mine.current = true;
    setStarting(true);
    const sent = await callDaemon("sync_test_start", { id: showId, duration_s: durationSec, offset_ms: offsetMs });
    if (!sent) setStarting(false);
  };
  const stop = () => callDaemon("sync_test_stop");
  const nudge = (ms) => {
    mine.current = true;
    callDaemon("sync_test_offset", { offset_ms: ms });
  };

  useEffect(() => { setSavedNote(null); }, [showId]);

  useEffect(() => {
    if (!starting) return;
    if (active) { setStarting(false); return; }
    const timer = setTimeout(() => {
      setStarting(false);
      const problem = useStateAppStore.getState().stateData.fw_state?.sync_test?.problem;
      onError(`The sync test did not start${problem ? `: ${problem}` : ""}.`);
    }, START_TIMEOUT_MS);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [starting, active]);

  const daemonOffset = ours ? test.offset_ms : null;
  useEffect(() => {
    if (daemonOffset !== null && !mine.current) setOffsetMs(daemonOffset);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [daemonOffset]);

  const wasOurs = useRef(false);
  useEffect(() => {
    if (wasOurs.current && !ours && mine.current) {
      mine.current = false;
      save();
    }
    wasOurs.current = ours;
  }, [ours, save]);

  // Leaving the console silences the click track, so end the test too.
  useEffect(() => () => {
    if (!latest.current.ours || !mine.current) return;
    latest.current.callDaemon("sync_test_stop");
    save();
  }, [save]);

  useEffect(() => {
    if (!test?.sst) { setClock(null); return; }
    const tick = () => setClock(syncTestClock(test, Date.now()));
    tick();
    const timer = setInterval(tick, 250);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [test?.sst]);

  const hint = !test ? null
    : test.stopping ? "Stopping and unloading the receivers."
      : !clock ? "Getting the receivers ready."
        : clock.startsIn > 0 ? `First beat in ${clock.startsIn}s.`
          : `${clock.left}s left. Adjust Sync until the clicks land on the flashes.`;

  return { state, test, active, ours, starting, savedNote, hint, start, stop, nudge };
}

export function SyncTestDialog({ isOpen, onClose, state, onStart, onUnload }) {
  const [seconds, setSeconds] = useState(SYNC_TEST.maxSec);
  const skipped = (reason) => (state?.skipped || []).filter((r) => r.reason === reason).map((r) => r.id).join(", ");
  const outdated = skipped("firmware");
  const wired = skipped("wired");
  const problem = state ? state.problem : "the base is not connected";
  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="Run sync test"
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={!!problem} onClick={() => { onClose(); onStart(seconds); }}>
            Start
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4 text-sm text-fg-secondary">
        <p>
          Plays an {SYNC_TEST.bpm} bpm click track while the receivers flash on the beat.
          The show is not loaded and no cue can fire.
        </p>
        <Field label={`Time: ${seconds} seconds`} htmlFor="sync-test-seconds">
          <Slider
            id="sync-test-seconds"
            min={SYNC_TEST.minSec}
            max={SYNC_TEST.maxSec}
            step={5}
            value={seconds}
            onChange={(e) => setSeconds(Number(e.target.value))}
            ariaLabel="Sync test time in seconds"
          />
        </Field>
        {problem ? (
          <div className="rounded-sm border border-warn/40 bg-warn-bg/60 px-3 py-2 text-xs text-warn-fg">
            Can&apos;t start: {problem}.
            {state?.loaded?.length ? (
              <Button size="xs" variant="warn" className="mt-2" onClick={onUnload}>Unload receivers</Button>
            ) : null}
          </div>
        ) : (
          <p className="text-xs text-fg-muted">
            {state.receivers.join(", ")} will flash.
            {wired ? ` ${wired} won't: a receiver needs one output with nothing connected to take part.` : ""}
            {outdated ? ` ${outdated} won't: the firmware is too old for beat flashes.` : ""}
          </p>
        )}
      </div>
    </Modal>
  );
}
