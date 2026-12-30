export const DEFAULT_SHOW_COUNTDOWN = 25;
export const MIN_SHOW_COUNTDOWN = 5;

export function validShowCountdown(seconds) {
  return Number.isSafeInteger(seconds) && seconds >= MIN_SHOW_COUNTDOWN;
}
