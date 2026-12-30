import type { Tx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import {
  messagesProblemOf,
  type MessagesRefusal,
  type PostContext,
} from '../application/groups-messages';
import { postContextIn } from './groups-messages-store';
import { pgError } from './groups-store';

// A group meet-up's card inside MOD-13's own transaction (P-1288, TRX-1062; GAP-MOD13-16,
// GAP-MOD12-42; MOD-12 plan §2). The meet-up and its card commit or roll back together: the post
// runs 0171's `post_group_system_message()` and the member's unpin 0175's
// `set_group_message_pinned()`, both as the acting member (the 0007 guard, GAP-MOD12-44); a staff
// cancel unpins on the admin login, which has no member to act as. The frames go after the commit,
// through the groups services (`announcePosted`, `announceUpdated`).

const rows = async <T>(tx: Tx, query: SQL) => (await tx.execute(query)) as unknown as T[];

/** 0171's refusals of a card, by their message. */
const CARD_REFUSALS: readonly MessagesRefusal[] = [
  'not found',
  'group role required',
  'group paused',
];

const cardRefusalOf = (error: unknown): MessagesRefusal | null => {
  const message = pgError(error)?.message;
  return message && (CARD_REFUSALS as readonly string[]).includes(message)
    ? (message as MessagesRefusal)
    : null;
};

export interface GroupCardWrites {
  /**
   * What a card's post needs to know first, in the caller's transaction (P-1306, TRX-1080): the
   * group's post rule and the actor's active role, as the send reads them; null without an active
   * membership the actor can see (the definers give the answer).
   */
  postContext(tx: Tx, actorId: string, groupId: string): Promise<PostContext | null>;
  /**
   * The pinned card of a new group meet-up, as its creator, in the caller's transaction: the
   * card's id. A refusal is thrown as its problem (404 `not_found`, 403 `group_role_required`,
   * 409 `group_paused`), so the caller's transaction, and the meet-up with it, rolls back.
   */
  post(tx: Tx, actorId: string, groupId: string, meetupId: string): Promise<string>;
  /**
   * Unpins the card of `meetupId` as the acting member, in a savepoint of the caller's
   * transaction: whether it changed. No card, or one the actor can no longer reach (they left the
   * group, or a block hides it), answers false and leaves the caller's write standing; the
   * `meetup.reminders` sweep unpins such a card once the meet-up is cancelled or over.
   */
  unpin(tx: Tx, actorId: string, groupId: string, meetupId: string): Promise<boolean>;
  /** A staff cancel (A18, rule 26) on the admin login: unpins the meet-up's card; whether it changed. */
  unpinAsStaff(tx: Tx, groupId: string, meetupId: string): Promise<boolean>;
}

export const postgresGroupCardWrites: GroupCardWrites = {
  postContext: postContextIn,

  post: async (tx, actorId, groupId, meetupId) => {
    try {
      const [row] = await tx.transaction((sp) =>
        rows<{ message_id: string }>(
          sp as Tx,
          sql`SELECT p.message_id::text AS message_id
                FROM post_group_system_message(${actorId}::uuid, ${groupId}::uuid,
                                               ${meetupId}::uuid, true) p`,
        ),
      );
      return row!.message_id;
    } catch (error) {
      const refusal = cardRefusalOf(error);
      throw refusal ? messagesProblemOf(refusal) : error;
    }
  },

  unpin: async (tx, actorId, groupId, meetupId) => {
    try {
      return await tx.transaction(async (sp) => {
        const [card] = await rows<{ id: string }>(
          sp as Tx,
          sql`SELECT m.id::text AS id FROM group_messages m
               WHERE m.group_id = ${groupId}::uuid AND m.meetup_id = ${meetupId}::uuid
                 AND m.kind = 'system' AND m.deleted_at IS NULL
               ORDER BY m.created_at, m.id LIMIT 1`,
        );
        if (!card) return false;
        const [row] = await rows<{ changed: boolean }>(
          sp as Tx,
          sql`SELECT set_group_message_pinned(${actorId}::uuid, ${groupId}::uuid,
                                              ${card.id}::uuid, false) AS changed`,
        );
        return row!.changed;
      });
    } catch (error) {
      if (cardRefusalOf(error)) return false;
      throw error;
    }
  },

  unpinAsStaff: async (tx, groupId, meetupId) =>
    (
      await rows<{ id: string }>(
        tx,
        sql`UPDATE group_messages SET is_pinned = false
             WHERE group_id = ${groupId}::uuid AND meetup_id = ${meetupId}::uuid
               AND kind = 'system' AND is_pinned
            RETURNING id::text AS id`,
      )
    ).length > 0,
};
