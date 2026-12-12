import type { Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';

// The member's local date (MOD-07 plan §4.3 rule 10: "the local day comes from
// `profiles.timezone`"). `profiles.timezone` is NOT NULL (default `Africa/Lagos`), so the fallbacks
// only serve a member with no profile row yet: the zone of the member's country
// (`countries.timezone_default` through `users.country`), else UTC. A zone name the runtime does
// not know is skipped the same way.

/** `YYYY-MM-DD` of `now` in `timeZone`; null when the zone is unknown. */
export const localDayIn = (timeZone: string, now: Date): string | null => {
  try {
    // en-CA formats a date as YYYY-MM-DD.
    return new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(now);
  } catch {
    return null;
  }
};

export const memberLocalDay = async (tx: Tx, memberId: string, now: Date): Promise<string> => {
  const [row] = await tx.execute<{ profile_zone: string | null; country_zone: string | null }>(sql`
    SELECT p.timezone AS profile_zone, c.timezone_default AS country_zone
      FROM users u
      LEFT JOIN profiles p ON p.user_id = u.id
      LEFT JOIN countries c ON c.iso2 = u.country
     WHERE u.id = ${memberId}::uuid`);
  for (const zone of [row?.profile_zone, row?.country_zone]) {
    const day = zone ? localDayIn(zone, now) : null;
    if (day) return day;
  }
  return localDayIn('UTC', now)!;
};
