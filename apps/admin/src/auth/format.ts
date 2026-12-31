import { zoneOption } from '../lib/console-zone';

/** "21:44", in the console zone (P-1349: `admin.display_timezone`, else the browser's). */
export const formatClock = (iso: string) =>
  new Intl.DateTimeFormat(undefined, {
    ...zoneOption(),
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(iso));

/** "2 Nov 2026", in the console zone. */
export const formatDay = (iso: string) =>
  new Intl.DateTimeFormat('en-GB', {
    ...zoneOption(),
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  }).format(new Date(iso));

/** "2 Nov 2026, 14:02". */
export const formatDayTime = (iso: string) => `${formatDay(iso)}, ${formatClock(iso)}`;
