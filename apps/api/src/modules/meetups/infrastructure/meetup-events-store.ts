import { withMemberTx, type Database, type Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type { MeetupEventsStore } from '../application/meetup-events';

// P-1365: who a meetup.updated frame goes to, through 0366's `meetup_update_audience()`. A member's
// change reads it in their member context (they must be a party to the meet-up); the console's
// (`actorId` null) reads it on the console's login, which bypasses row security.

const audienceOf = async (tx: Tx, meetupId: string) => {
  const rows = (await tx.execute(
    sql`SELECT user_id::text AS user_id FROM meetup_update_audience(${meetupId}::uuid)`,
  )) as unknown as { user_id: string }[];
  return rows.map((r) => r.user_id);
};

export const postgresMeetupEventsStore = (
  member: Database,
  adminDatabase: Database,
): MeetupEventsStore => ({
  audience: (actorId, meetupId) =>
    actorId
      ? withMemberTx(member, actorId, (tx) => audienceOf(tx, meetupId))
      : adminDatabase.db.transaction((tx) => audienceOf(tx, meetupId)),
});
