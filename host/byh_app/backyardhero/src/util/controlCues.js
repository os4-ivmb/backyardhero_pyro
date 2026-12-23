import { useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import useAppStore from '@/store/useAppStore';
import useStateAppStore from '@/store/useStateAppStore';
import { cleanSettings, controlCueStates, controlItems } from './control';
import { sendDmx as sendCommand } from './dmxCommand';

// Cues this window turned on. It keeps asking for them until they are turned
// off, so they go off by themselves if the app closes or loses its connection.
const KEEP_EVERY_MS = 5000;
const SETTLE_MS = 4000;     // before the daemon's list can be trusted to show one
const mine = new Map();     // "zone:cue" -> { zone, cue, at }
let timer = null;

const manualNow = () => useStateAppStore.getState().stateData?.fw_state?.control?.manual;

function keep() {
  const on = new Set((manualNow() || []).map((m) => `${m.zone}:${m.cue}`));
  for (const [key, entry] of mine) {
    // Turned off by a stop, a switch or another window.
    if (!on.has(key) && Date.now() - entry.at > SETTLE_MS) mine.delete(key);
  }
  if (!mine.size) {
    clearInterval(timer);
    timer = null;
    return;
  }
  sendCommand({ type: 'control_keep', cues: [...mine.values()].map(({ zone, cue }) => ({ zone, cue })) });
}

/** Turn a cue on, for `seconds` or until it is turned off. Resolves to an
 *  error message, or null. */
export async function turnOn(zone, cue, control, seconds) {
  const key = `${zone}:${cue}`;
  const entry = { zone, cue, at: Date.now() };
  mine.set(key, entry);
  timer ??= setInterval(keep, KEEP_EVERY_MS);
  const error = await sendCommand({
    type: 'control_set', zone, target: cue, on: true, ...cleanSettings(control),
    ...(seconds != null && { for_ms: Math.round(seconds * 1000) }),
  });
  if (error && mine.get(key) === entry) mine.delete(key);
  return error;
}

export function turnOff(zone, cue) {
  mine.delete(`${zone}:${cue}`);
  return sendCommand({ type: 'control_set', zone, target: cue, on: false });
}

export function allOff() {
  mine.clear();
  return sendCommand({ type: 'control_all_off' });
}

/** Turn off every cue that is on by hand, and leave a running show alone. */
export const manualOff = () => Promise.all((manualNow() || []).map((m) => turnOff(m.zone, m.cue)));

/** { cue: 'assigned' | 'on' } for a receiver, from the staged show and what
 *  is on now. */
export function useControlCueStates(zone) {
  const show = useAppStore((s) => s.stagedShow);
  const items = useMemo(() => controlItems(show?.items), [show?.items]);
  return useStateAppStore(useShallow(({ stateData }) => {
    const fw = stateData?.fw_state;
    return controlCueStates(zone, {
      items,
      running: !!fw?.show_running && fw.loaded_show_id === show?.id,
      // It stays at 0 or below, or empty, through the countdown.
      cursor: stateData?.fw_cursor > 0 ? stateData.fw_cursor : -1,
      manual: fw?.control?.manual,
    });
  }));
}

/** Whether any control cue is on, by hand or from a running show. Receivers
 *  report this themselves, so it also covers what this app did not start. */
export const useControlOn = () => useStateAppStore(({ stateData }) => {
  const fw = stateData?.fw_state;
  return !!fw?.control?.manual?.length
    || Object.values(fw?.receivers || {}).some((r) => r?.status?.controlOn);
});
