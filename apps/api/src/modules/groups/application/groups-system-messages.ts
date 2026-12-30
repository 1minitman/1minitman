import { ProblemError } from '../../../platform/errors';
import type { Logger } from '../../../platform/logger';
import type { GroupsFlags } from './groups-ports';
import {
  announceGroupFrame,
  flagGatedPublish,
  groupMessageView,
  messagesProblemOf,
  type GroupMessageView,
  type GroupPublish,
  type GroupsMessagesStore,
} from './groups-messages';

// The group system message (MOD-12-API-07, P-0576; TRX-361; MOD-12 plan §2): the card MOD-13 posts
// for a group meet-up, D13's pinned event card and GC5's slot. Server-only: no member route.

export interface GroupSystemMessageInput {
  /** The group meet-up the card shows (`meetups.kind = 'group'` of this group, not cancelled). */
  meetupId: string;
  /** Whether the card is pinned (`group_messages.is_pinned`); unpinning is MOD-12-API-08's. */
  pinned: boolean;
  /**
   * The member whose action this carries out: the creator in MOD-13's `create_meetup` flow. The
   * card runs as that member (the 0007 guard); they must be an active member of the group and the
   * meet-up's creator, or the group's owner or an admin (api-coordinator, 15 Dec 2026). Who may
   * create a group meet-up is MOD-13's rule, held by `create_meetup`, so call this only from that
   * flow, after the meet-up commits.
   */
  actorId: string;
}

export interface GroupSystemMessagesDeps {
  store: GroupsMessagesStore;
  publish: GroupPublish;
  logger: Logger;
  /** Rule 1 (member-facing): no frame to a member while `groups.enabled` is off for them. */
  flags: GroupsFlags;
}

/**
 * `postGroupSystemMessage(groupId, { meetupId, pinned, actorId })` → `{ message, replayed }`.
 *
 * Writes one `group_messages` row of kind `system` (no sender, no body, `meetup_id`, `is_pinned`)
 * through `post_group_system_message()` (0171), in the actor's own transaction; one card per group
 * and meet-up, so a retry answers the first card (`replayed`). No unread count moves. A new card is
 * published as `group.message.new` to every active member (a card has no sender to be blocked
 * with), unless `groups.enabled` is off for that member (rule 1, member-facing: the card is
 * still written); a replay is not. Refusals are thrown as the contract's problems: 404 `not_found` (the
 * group or meet-up), 403 `group_role_required` (the actor is not an active member, or is neither
 * the meet-up's creator nor an owner or admin), 409 `group_paused`.
 */
export type PostGroupSystemMessage = (
  groupId: string,
  input: GroupSystemMessageInput,
) => Promise<{ message: GroupMessageView; replayed: boolean }>;

export const createGroupSystemMessages = (deps: GroupSystemMessagesDeps) => {
  const publish = flagGatedPublish(deps.flags, deps.publish);
  const announce = (actorId: string, groupId: string, message: GroupMessageView) =>
    announceGroupFrame({ ...deps, publish }, actorId, groupId, message.id, {
      type: 'group.message.new',
      data: { message },
    });

  const postGroupSystemMessage: PostGroupSystemMessage = async (groupId, input) => {
    const posted = await deps.store.postSystem(
      input.actorId,
      groupId,
      input.meetupId,
      input.pinned,
    );
    if (!posted.ok) throw messagesProblemOf(posted.refusal);
    const row = await deps.store.message(input.actorId, groupId, posted.value.messageId);
    if (!row) throw new ProblemError('not_found');
    const message = groupMessageView(row);
    if (!posted.value.replayed) await announce(input.actorId, groupId, message);
    return { message, replayed: posted.value.replayed };
  };

  /**
   * P-1288 (GAP-MOD13-16): after MOD-13's `create` commits a group meet-up and its card in one
   * transaction (`GroupCardWrites.post`), the card's `group.message.new` frame, as above. Best
   * effort: a card that cannot be read back sends nothing, and a failure is logged by its kind
   * only, never the member's request.
   */
  const announcePosted = async (actorId: string, groupId: string, messageId: string) => {
    try {
      const row = await deps.store.message(actorId, groupId, messageId);
      if (row) await announce(actorId, groupId, groupMessageView(row));
    } catch (error) {
      deps.logger.warn('group card frame not sent', {
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
  };
  return { postGroupSystemMessage, announcePosted };
};

export type GroupSystemMessages = ReturnType<typeof createGroupSystemMessages>;
