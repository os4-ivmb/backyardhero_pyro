import { switchlessBaseStatus } from './dongleLink.js';

// Order matches the operator's mental model: start -> arm -> fire.
export const BASE_SWITCHES = [
  ['switch', 'Show start'],
  ['arm', 'Arm'],
  ['manfire', 'Manual fire'],
];

export const MAX_LOCK_PASSWORD = 256;

export const DEFAULT_WIFI_PASSWORD = 'Change the base\'s default Wi-Fi password in Settings, then restart it';

/** A value the daemon did not report is Unknown, never Off. */
export const switchValueLabel = (value) =>
  value === true ? 'On' : value === false ? 'Off' : 'Unknown';

export const isLockPassword = (value) =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= MAX_LOCK_PASSWORD;

/**
 * What the footer group shows, or null when it must not be there.
 *
 * Values are the daemon's effective ones, so an override shows through and
 * Show details always agrees. Editing needs both a confirmed role and the
 * daemon's own panel state; without the latter the lock is unknown.
 */
export function virtualSwitchView(fw, wsAlive) {
  const base = switchlessBaseStatus(fw, wsAlive);
  if (!base) return null;
  const panel = fw.virtual_switches;
  const session = panel?.session || null;
  const locked = session ? panel.locked === true : null;
  return {
    session,
    locked,
    lockId: panel?.lock_id || null,
    results: panel?.results || [],
    groundConfirmed: base.hint === 'grounded',
    inputs: BASE_SWITCHES.map(([key, label]) => {
      const raw = fw.gpio?.effective?.[key];
      const value = typeof raw === 'boolean' ? raw : null;
      const overridden = fw.gpio?.overrides?.[key]?.active === true;
      let reason = null;
      if (overridden) reason = 'Controlled by a Settings override';
      else if (!session || value === null) reason = 'Waiting for the base';
      else if (locked) reason = 'Virtual switches are locked';
      // On the default Wi-Fi password the base refuses to turn one on.
      else if (panel.can_enable === false && !value) reason = DEFAULT_WIFI_PASSWORD;
      return { key, label, value, valueLabel: switchValueLabel(value), overridden, reason };
    }),
  };
}

// "Use this password for future locks". Held in this page's memory for one
// base session: a reload, another client or a new session starts empty.
let remembered = null;

export const rememberLockPassword = (session, password) => {
  remembered = session && password ? { session, password } : null;
};

export const rememberedLockPassword = (session) =>
  (session && remembered?.session === session ? remembered.password : '');

/** Forget the password once its session is known to be over. A dropped link
 * alone says nothing, because the same session may resume. */
export const syncRememberedPassword = (fw) => {
  if (!remembered) return;
  const session = fw?.virtual_switches?.session;
  if (fw?.dongle_board_sense?.switchless_base === false || (session && session !== remembered.session)) {
    remembered = null;
  }
};
