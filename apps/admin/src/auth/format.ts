/** "21:44", in the admin's own time zone. */
export const formatClock = (iso: string) =>
  new Intl.DateTimeFormat(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(iso));

/** "2 Nov 2026". */
export const formatDay = (iso: string) =>
  new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }).format(
    new Date(iso),
  );

/** "2 Nov 2026, 14:02". */
export const formatDayTime = (iso: string) => `${formatDay(iso)}, ${formatClock(iso)}`;
