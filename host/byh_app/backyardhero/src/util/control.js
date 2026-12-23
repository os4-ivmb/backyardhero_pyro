// Control actions: a cue's output held on, or switched on and off, to drive a
// relay or similar load instead of firing.
//
//   item     { type: 'CONTROL', zone, startTime, duration, delay: 0, name, control }
//   control  { cue, mode: 'sustained' | 'intermittent', hz, duty }
//
// The cue is in `control.cue` and the item has no `target`. Anything that
// fires, wires up or checks continuity by `target` therefore passes it over,
// and so does a host from before control actions, which would otherwise fire
// the cue. Use cueNumber() where both kinds matter.
//
// The limits match pc_daemon/control_compile.py.

export const ITEM_TYPE_CONTROL = 'CONTROL';
export const MIN_HZ = 0.1;
export const MAX_HZ = 30;
export const MIN_PHASE_MS = 10;
export const MIN_SECONDS = MIN_PHASE_MS / 1000;
// A cue turned on by hand goes off this long after the app stops asking.
export const HOLD_SECONDS = 15;

export const isControlItem = (item) => item?.type === ITEM_TYPE_CONTROL;
export const controlItems = (items) => (Array.isArray(items) ? items.filter(isControlItem) : []);

/** The cue an item uses, whether it fires or switches it. Null for a light. */
export const cueNumber = (item) => {
  const n = Number(isControlItem(item) ? item.control?.cue : item?.target);
  return n > 0 ? n : null;
};

const periodMs = (hz) => Math.round(1000 / hz);

/** The duty cycles that leave the output on and off for at least 10 ms. */
export function dutyRange(hz) {
  const min = Math.max(10, Math.round((MIN_PHASE_MS / periodMs(hz)) * 100));
  return [min, 100 - min];
}

/** [on ms, off ms]. Off is 0 when sustained. */
export function switching(control) {
  if (control?.mode !== 'intermittent') return [1000, 0];
  const period = periodMs(control.hz);
  const on = Math.min(Math.max(Math.round((period * control.duty) / 100), MIN_PHASE_MS), period - MIN_PHASE_MS);
  return [on, period - on];
}

/** Why these settings cannot be used, or null. */
export function settingsProblem(control) {
  if (control?.mode === 'sustained') return null;
  if (control?.mode !== 'intermittent') return 'Choose sustained or intermittent.';
  const hz = Number(control.hz);
  if (!(hz >= MIN_HZ && hz <= MAX_HZ)) return `Enter a frequency from ${MIN_HZ} to ${MAX_HZ} Hz.`;
  const [min, max] = dutyRange(hz);
  const duty = Number(control.duty);
  if (!(duty >= min && duty <= max)) return `At ${hz} Hz the duty cycle can be ${min} to ${max}%.`;
  return null;
}

/** The settings alone, as they are stored and sent. */
export const cleanSettings = (control) => (control?.mode === 'intermittent'
  ? { mode: 'intermittent', hz: Number(control.hz), duty: Number(control.duty) }
  : { mode: 'sustained' });

/** "On" or "10 Hz, 50%" */
export const controlText = (control) => (control?.mode === 'intermittent'
  ? `${control.hz} Hz, ${control.duty}%` : 'On');

const list = (v) => (Array.isArray(v) ? v : []);
const place = (item) => `${item.zone}:${cueNumber(item)}`;
const startOf = (item) => Number(item.startTime) || 0;
const endOf = (item) => startOf(item) + (Number(item.duration) || 0);
const TOUCH_S = 0.0005;     // rounding in a dragged start time is not an overlap

/**
 * What keeps cues from being used as planned:
 *   { kind: 'fires', item, other }     the cue also fires in this show
 *   { kind: 'overlap', item, other }   two control actions at the same time
 * In a manual sequence (`steps`) only actions in the same step can overlap.
 */
export function controlConflicts(items, { steps = false } = {}) {
  const out = [];
  const firing = new Map();
  const byCue = new Map();
  for (const item of list(items)) {
    if (cueNumber(item) === null) continue;
    if (isControlItem(item)) {
      const key = steps ? `${place(item)}/${item.stepId}` : place(item);
      byCue.set(key, [...(byCue.get(key) || []), item]);
    } else {
      firing.set(place(item), item);
    }
  }
  for (const item of controlItems(items)) {
    const other = firing.get(place(item));
    if (other) out.push({ kind: 'fires', item, other });
  }
  for (const group of byCue.values()) {
    group.sort((a, b) => startOf(a) - startOf(b));
    let last = group[0];
    for (const item of group.slice(1)) {
      if (steps || endOf(last) - startOf(item) > TOUCH_S) out.push({ kind: 'overlap', item, other: last });
      if (endOf(item) > endOf(last)) last = item;
    }
  }
  return out;
}

/** Whether a live receiver can run control actions: true, false, or null if
 *  it has not reported yet. */
export function receiverControls(live) {
  const status = live?.status;
  if (!status || status.fwVersion == null) return null;
  return !!((Number(status.rxCaps2) || 0) & 0x02);
}

/**
 * How a receiver's cues are used for control: 'on' for one that is on now, by
 * hand (`manual`, from the daemon) or in the running show, and 'assigned' for
 * one that the show will switch.
 */
export function controlCueStates(zone, { items, running, cursor, manual } = {}) {
  const out = {};
  for (const item of controlItems(items)) {
    const cue = cueNumber(item);
    if (item.zone !== zone || cue === null) continue;
    if (running && cursor >= startOf(item) && cursor < endOf(item)) out[cue] = 'on';
    else out[cue] ??= 'assigned';
  }
  for (const m of list(manual)) if (m.zone === zone) out[m.cue] = 'on';
  return out;
}

// The colors of the cue LEDs. A control cue is purple, or cyan with
// continuity, and pink while it is on.
export const CONTROL_LED = { idle: '#9333ea', continuity: '#06b6d4', on: '#ec4899' };
export const controlLed = (state, continuity) => (state === 'on' ? CONTROL_LED.on
  : continuity ? CONTROL_LED.continuity : CONTROL_LED.idle);
export const controlStateText = (state, continuity) => (state === 'on' ? 'control cue, on'
  : continuity ? 'control cue, continuity' : 'control cue');
