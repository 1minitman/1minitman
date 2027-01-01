import type { Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type { MemberFrame } from './member-events';

// P-1367 (TRX-1142, GAP-MOD13-11; TRX-034): MOD-13's member frames from the worker's change sites,
// built inside the transaction that made the change and published by the caller after it commits.
// As in the API (P-1365): a frame never tells anyone more than their own read would, so a
// meet-up's frame goes to the members 0366's `meetup_update_audience()` returns (those
// `meetup_visible_to()`'s rule still shows it to), and a contact's frame to its member only. The
// worker's login bypasses row security and sets no member, which the definers allow.

/** `meetup.updated {meetup_id, status}` to each member who can still read the meet-up. */
export const meetupUpdatedFrames = async (
  tx: Tx,
  meetupId: string,
  status: string,
): Promise<MemberFrame[]> => {
  const rows = (await tx.execute(
    sql`SELECT user_id::text AS user_id FROM meetup_update_audience(${meetupId}::uuid)`,
  )) as unknown as { user_id: string }[];
  return rows.map((r) => ({
    userId: r.user_id,
    type: 'meetup.updated',
    data: { meetup_id: meetupId, status },
  }));
};

/**
 * The frames for the dates between two members that this transaction cancelled
 * (`cancel_pair_dates()` through `finalize_block()`), found with 0366's
 * `meetup_pair_cancelled_now()`: after a block, only each date's creator hears it.
 */
export const pairCancelledFrames = async (tx: Tx, a: string, b: string): Promise<MemberFrame[]> => {
  const rows = (await tx.execute(
    sql`SELECT meetup_id::text AS meetup_id FROM meetup_pair_cancelled_now(${a}::uuid, ${b}::uuid)`,
  )) as unknown as { meetup_id: string }[];
  const frames: MemberFrame[] = [];
  for (const { meetup_id } of rows) {
    frames.push(...(await meetupUpdatedFrames(tx, meetup_id, 'cancelled')));
  }
  return frames;
};

/**
 * `trusted_contact.updated {id, status}` for each contact this transaction opted in
 * (`take_trusted_reply()` on YES) or out (STOP, or the carrier's 21610, through
 * `opt_out_trusted_number()`): both stamp `now()`, the transaction's own time. To its member only.
 */
export const trustedContactsChangedNow = async (tx: Tx): Promise<MemberFrame[]> => {
  const rows = (await tx.execute(sql`
    SELECT id::text AS id, user_id::text AS user_id, status::text AS status
      FROM trusted_contacts
     WHERE (status = 'active' AND opted_in_at = now())
        OR (status = 'opted_out' AND opted_out_at = now())
     ORDER BY id`)) as unknown as { id: string; user_id: string; status: string }[];
  return rows.map((r) => ({
    userId: r.user_id,
    type: 'trusted_contact.updated',
    data: { id: r.id, status: r.status },
  }));
};
