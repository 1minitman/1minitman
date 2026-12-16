import type { PeakWindow } from '@1minitman/db';

// Spotlight's calendar arithmetic (MOD-07-WRK-02, P-0436, TRX-240; GAP-MOD07-29). Pure.
//
// A week has up to three rotations (`turn_no` 1–3) on `spotlight.rotation_weekdays`. On a rotation
// day each city's local peak window is cut into turns of `spotlight.turn_minutes`; the city's members
// are spread over those turns in `position` order (priority first), several to a turn when there
// are more members than turns.

const DAY_MS = 86_400_000;

/** The Monday (UTC) of `at`'s ISO week, as YYYY-MM-DD. */
export const isoWeekStart = (at: Date): string => {
  const day = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
  const isoDow = day.getUTCDay() === 0 ? 7 : day.getUTCDay();
  return new Date(day.getTime() - (isoDow - 1) * DAY_MS).toISOString().slice(0, 10);
};

export const addDays = (date: string, days: number): string =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

/** The rotations of a week: turn n on the nth listed weekday, at most `rotations` of them. */
export const rotationDays = (
  weekStart: string,
  weekdays: readonly number[],
  rotations: number,
): { turnNo: number; day: string }[] =>
  [...new Set(weekdays)]
    .sort((a, b) => a - b)
    .slice(0, Math.min(rotations, 3))
    .map((weekday, i) => ({ turnNo: i + 1, day: addDays(weekStart, weekday - 1) }));

/** Whole turns that fit in the window. */
export const slotCount = (window: PeakWindow, turnMinutes: number): number =>
  Math.floor(((window.endHour - window.startHour) * 60) / turnMinutes);

/**
 * GAP-MOD07-29: the turn of the member at `position` (1-based) among `members`: earlier positions,
 * so priority members, take the earlier turns; several share a turn when there are more members.
 */
export const slotOf = (position: number, members: number, slots: number): number =>
  Math.min(slots - 1, Math.floor(((position - 1) * slots) / Math.max(members, 1)));

/** Minutes after local midnight at which `slot` starts. */
export const slotStartMinutes = (window: PeakWindow, slot: number, turnMinutes: number): number =>
  window.startHour * 60 + slot * turnMinutes;
