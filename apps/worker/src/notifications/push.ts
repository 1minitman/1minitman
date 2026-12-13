import type { PushTicket } from '@1minitman/messaging';

// Pure rules of push delivery (MOD-11-WRK-02a; MOD-11 rules 7, 9, 12; TRX-191).

/** "HH:MM" or "HH:MM:SS" as minutes after midnight. */
const minutes = (time: string) => {
  const [hours = '0', mins = '0'] = time.split(':');
  return Number(hours) * 60 + Number(mins);
};

/**
 * Rule 7: is `local` inside the window from `start` to `end`? The window may cross midnight
 * (23:00–07:00); its start is inside, its end is not. A window that starts when it ends is empty
 * (the API refuses one, TRX-190 (4)).
 */
export const inQuietHours = (local: string, start: string, end: string): boolean => {
  const [now, from, to] = [minutes(local), minutes(start), minutes(end)];
  if (from === to) return false;
  return from < to ? now >= from && now < to : now >= from || now < to;
};

export interface QuietSettings {
  enabled: boolean;
  start: string;
  end: string;
  /** The member's local time now, or null when no time zone is known for them. */
  localTime: string | null;
}

/**
 * Whether a push goes silently (rule 7; TRX-191 (3)): inside the member's quiet hours, unless the
 * template may bypass them (rule 8). With quiet hours on and no known time zone the push goes
 * silently: the safe side, since only the sound is lost.
 */
export const pushIsSilent = (quiet: QuietSettings, bypass: boolean): boolean => {
  if (bypass || !quiet.enabled) return false;
  if (quiet.localTime === null) return true;
  return inQuietHours(quiet.localTime, quiet.start, quiet.end);
};

/** The row's end from its tickets (TRX-191 (7)): sent when one device took it. */
export const ticketsOutcome = (
  tickets: readonly PushTicket[],
): { status: 'sent'; id: string } | { status: 'failed'; error: string } => {
  const ok = tickets.find((ticket) => ticket.status === 'ok');
  if (ok) return { status: 'sent', id: ok.id };
  const refused = tickets.find((ticket) => ticket.status === 'error');
  return { status: 'failed', error: refused ? `push_${refused.error}` : 'push_no_ticket' };
};
