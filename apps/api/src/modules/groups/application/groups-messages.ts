import type { FieldCode } from '@1minitman/contracts';
import type { EntitlementResolver } from '@1minitman/entitlements';
import { ProblemError } from '../../../platform/errors';
import type { Logger } from '../../../platform/logger';
import type { CursorCodec } from '../../../platform/pagination';
import type { AbuseRuleEvaluator } from '../../member-identity';
import { scrubbed } from '../../messaging';
import { GROUPS_ENABLED_FLAG, GROUPS_PAGE_SIZE } from '../domain/groups';
import type { GroupsFlags, MembershipRow, Position } from './groups-ports';
import { membershipView } from './groups-membership';

// Group messages: post, read, delete, mark read and react (MOD-12-API-06, P-0561; rules 10–14, 19,
// 20; TRX-345). The rules are held by 0158's definers. The send runs as the chat send does
// (MOD-08-API-06): the entitlement, the rate limit and the abuse rules here, then
// `send_group_message()`, which re-checks the group, the role, the pause, a `group_posts`
// restriction and the live `groups.message_max_chars`. Nothing here logs a body (rule 24).

/** A refusal of 0158, by its message (each with its own SQLSTATE in the definer). */
export type MessagesRefusal =
  | 'not found'
  | 'group role required'
  | 'client id reused'
  | 'group paused'
  | 'restricted'
  | 'body length'
  | 'message not in group'
  | 'reactions unavailable'
  | 'emoji not allowed';

export type MessagesOutcome<T> = { ok: true; value: T } | { ok: false; refusal: MessagesRefusal };

export interface GroupReaction {
  emoji: string;
  count: number;
  mine: boolean;
}

export interface GroupMessageRow {
  id: string;
  groupId: string;
  senderId: string | null;
  senderNickname: string | null;
  kind: string;
  body: string | null;
  replyToId: string | null;
  meetupId: string | null;
  isPinned: boolean;
  reactions: GroupReaction[];
  createdAt: string;
  deletedAt: string | null;
  /** The cursor key: `created_at` in microseconds since the epoch (a timestamp keyset key). */
  sortKey: string;
}

/** What the send needs before the definer: the group's post rule and the caller's role. */
export interface PostContext {
  postRule: string;
  role: string;
}

export interface SendGroupMessageInput {
  clientMsgId: string;
  body: string;
  replyToId: string | null;
  safetyFlags: string[];
}

export interface GroupsMessagesStore {
  /** Null: no active membership the caller can see (the definer gives the answer). */
  context(memberId: string, groupId: string): Promise<PostContext | null>;
  send(
    memberId: string,
    groupId: string,
    input: SendGroupMessageInput,
  ): Promise<MessagesOutcome<{ messageId: string; createdAt: string; replayed: boolean }>>;
  /** One message as the caller sees it; null when hidden (deleted, a blocked pair). */
  message(memberId: string, groupId: string, messageId: string): Promise<GroupMessageRow | null>;
  list(
    memberId: string,
    groupId: string,
    before: Position | undefined,
    limit: number,
  ): Promise<MessagesOutcome<GroupMessageRow[]>>;
  remove(
    memberId: string,
    groupId: string,
    messageId: string,
  ): Promise<MessagesOutcome<{ deleted: boolean; deletedAt: string }>>;
  read(
    memberId: string,
    groupId: string,
    messageId: string,
  ): Promise<MessagesOutcome<MembershipRow>>;
  react(
    memberId: string,
    groupId: string,
    messageId: string,
    emoji: string,
  ): Promise<MessagesOutcome<GroupReaction[]>>;
  unreact(
    memberId: string,
    groupId: string,
    messageId: string,
  ): Promise<MessagesOutcome<GroupReaction[]>>;
  /**
   * Who a frame about the message goes to: the active members not in a blocked pair with its sender
   * (rule 19), whoever the acting member is (`group_message_audience()`, 0158). Server-internal:
   * the membership less this list names who is blocked with the sender, so no route may return it
   * (reviewer-agent, 15 Dec 2026); it is only the fan-out's recipient list.
   */
  audience(memberId: string, groupId: string, messageId: string): Promise<string[]>;
  /**
   * The `group.message.reaction` frame of each member of the message's audience but the actor,
   * with that member's own counts (`group_reaction_frames()`, 0240; P-0834, GAP-MOD12-41): no
   * reactor in a blocked pair with them (rule 19), no reactor ids. Empty for a deleted message.
   * Server-internal, as `audience`.
   */
  reactionFrames(
    memberId: string,
    groupId: string,
    messageId: string,
  ): Promise<{ recipient: string; reactions: { emoji: string; count: number }[] }[]>;
  /** `post_group_system_message()` (0171): the meet-up card, as the acting member. */
  postSystem(
    actorId: string,
    groupId: string,
    meetupId: string,
    pinned: boolean,
  ): Promise<MessagesOutcome<{ messageId: string; createdAt: string; replayed: boolean }>>;
}

/** One counted hit of a rate-limit policy for the member (`checkRateLimit`). */
export type GroupPostLimiter = (
  policy: 'group_messages.user',
  memberId: string,
) => Promise<
  | { outcome: 'allowed' | 'skipped' }
  | { outcome: 'limited' | 'locked'; retryAfterSeconds: number }
  | { outcome: 'unavailable'; refuse: boolean }
>;

/** A frame for one member's channel (the gateway's `publishToUser`). */
export type GroupPublish = (
  userId: string,
  frame: { type: string; data: Record<string, unknown> },
) => Promise<unknown>;

export interface GroupsMessagesDeps {
  store: GroupsMessagesStore;
  flags: GroupsFlags;
  entitlements: EntitlementResolver;
  abuse: AbuseRuleEvaluator;
  limit: GroupPostLimiter;
  publish: GroupPublish;
  codec: CursorCodec;
  logger: Logger;
}

/**
 * Rule 10: posting needs this entitlement (upsell D15 Premium), in an admins-only group too, for the
 * owner and admins (DEC-031, P-1304).
 */
export const GROUP_POST_ENTITLEMENT = 'groups.post';

/**
 * Rule 10 and DEC-031 (GAP-MOD12-12, P-1304): whether the caller may post into the room, given its
 * post context; throws the refusal. In an admins-only group a plain member is refused by role
 * first (403 `group_role_required`); then posting needs `groups.post` (the Premium upsell) in every
 * group, so an owner or admin whose plan lapsed cannot post either (403 `entitlement`, D15); the
 * room continues for its members. The send and a group meet-up's card (P-1306) both call this, so
 * the two cannot drift.
 */
export const assertMayPost = async (
  entitlements: EntitlementResolver,
  memberId: string,
  context: PostContext,
): Promise<void> => {
  if (context.postRule === 'admins' && context.role === 'member') {
    throw new ProblemError('group_role_required');
  }
  const resolved = await entitlements.resolve(memberId);
  const has: Partial<Record<string, unknown>> = resolved?.entitlements ?? {};
  if (has[GROUP_POST_ENTITLEMENT] !== true) {
    throw new ProblemError('entitlement', {
      entitlement: GROUP_POST_ENTITLEMENT,
      upsell: 'D15',
    });
  }
};

const invalid = (path: string, code: FieldCode, message: string) =>
  new ProblemError('validation', { errors: [{ path, code, message }] });

/** The contract's answer to each refusal. */
export const messagesProblemOf = (refusal: MessagesRefusal): ProblemError => {
  switch (refusal) {
    case 'not found':
      return new ProblemError('not_found');
    case 'group role required':
      return new ProblemError('group_role_required');
    case 'group paused':
      return new ProblemError('group_paused');
    case 'restricted':
      return new ProblemError('restricted');
    case 'client id reused':
      return invalid('client_msg_id', 'invalid_format', 'This id was used for another message.');
    case 'body length':
      return invalid('body', 'too_long', 'The message is too long.');
    case 'message not in group':
      return invalid('last_read_message_id', 'invalid_format', 'No such message in this group.');
    case 'emoji not allowed':
      return invalid('emoji', 'invalid_format', 'This reaction is not available.');
    case 'reactions unavailable':
      // GAP-MOD12-36: no new problem code until the owner's copy (api-coordinator, 15 Dec 2026).
      return new ProblemError('illegal_state', { detail: 'Reactions are not configured.' });
  }
};

const settled = <T>(outcome: MessagesOutcome<T>): T => {
  if (!outcome.ok) throw messagesProblemOf(outcome.refusal);
  return outcome.value;
};

export const groupMessageView = (row: GroupMessageRow) => ({
  id: row.id,
  group_id: row.groupId,
  sender_id: row.senderId,
  sender_nickname: row.senderNickname,
  // Photos wait for the media signer, as the chat and member lists do.
  sender_photo_url: null,
  kind: row.kind,
  body: row.deletedAt === null ? row.body : null,
  reply_to_id: row.replyToId,
  meetup_id: row.meetupId,
  is_pinned: row.isPinned,
  reactions: row.deletedAt === null ? row.reactions : [],
  created_at: row.createdAt,
  deleted_at: row.deletedAt,
});

export type GroupMessageView = ReturnType<typeof groupMessageView>;

/**
 * The `group.message.*` fan-out (MOD-12-API-07): one frame to each member of the message's audience,
 * through the gateway's per-member channel (every API instance relays it to its sockets). Best
 * effort: a read of the list is the fallback (TR §4.2); a failure is logged, never thrown.
 */
export const announceGroupFrame = async (
  deps: Pick<GroupsMessagesDeps, 'store' | 'publish' | 'logger'>,
  memberId: string,
  groupId: string,
  messageId: string,
  frame: { type: string; data: Record<string, unknown> },
) => {
  let audience: string[] = [];
  try {
    audience = await deps.store.audience(memberId, groupId, messageId);
  } catch (error) {
    deps.logger.warn('group frame audience not read', {
      error: error instanceof Error ? error.name : 'unknown',
    });
  }
  for (const userId of audience) {
    try {
      await deps.publish(userId, frame);
    } catch (error) {
      deps.logger.warn('group frame not published', {
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
  }
};

/**
 * Rule 1, member-facing (DECIDED, api-coordinator, 22 Dec 2026): a frame reaches a member only
 * while `groups.enabled` is on for them. Staff writes and MOD-13's cards still happen with the flag
 * off, so moderation goes on; only the frames are held back.
 */
export const flagGatedPublish =
  (flags: GroupsFlags, publish: GroupPublish): GroupPublish =>
  async (userId, frame) => {
    if (!(await flags.isOn(GROUPS_ENABLED_FLAG, { userId }))) return;
    await publish(userId, frame);
  };

export const createGroupsMessages = (deps: GroupsMessagesDeps) => {
  const enabled = async (memberId: string) => {
    if (!(await deps.flags.isOn(GROUPS_ENABLED_FLAG, { userId: memberId }))) {
      throw new ProblemError('feature_disabled');
    }
  };
  /**
   * Rule 1, member-facing (P-0834, coordinator 22 Dec 2026): every `group.message.*` frame reaches a
   * member only while `groups.enabled` is on for them, the posting member's frames included, as the
   * system, admin and reaction frames are.
   */
  const gatedPublish = flagGatedPublish(deps.flags, deps.publish);
  const announce = (
    memberId: string,
    groupId: string,
    messageId: string,
    frame: { type: string; data: Record<string, unknown> },
  ) => announceGroupFrame({ ...deps, publish: gatedPublish }, memberId, groupId, messageId, frame);

  /**
   * GAP-MOD12-41 (P-0834): after a reaction is set or removed, each member of the audience gets
   * their own counts, through the flag-gated publish (rule 1, member-facing). Best effort, as every
   * frame: a failure is logged by its kind only and never fails the member's request.
   */
  const reactionGatedPublish = gatedPublish;
  const announceReactions = async (memberId: string, groupId: string, messageId: string) => {
    let frames: Awaited<ReturnType<GroupsMessagesStore['reactionFrames']>> = [];
    try {
      frames = await deps.store.reactionFrames(memberId, groupId, messageId);
    } catch (error) {
      deps.logger.warn('group reaction frames not read', {
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
    for (const frame of frames) {
      try {
        await reactionGatedPublish(frame.recipient, {
          type: 'group.message.reaction',
          data: { group_id: groupId, message_id: messageId, reactions: frame.reactions },
        });
      } catch (error) {
        deps.logger.warn('group frame not published', {
          error: error instanceof Error ? error.name : 'unknown',
        });
      }
    }
  };

  return {
    send: async (
      memberId: string,
      groupId: string,
      request: { client_msg_id: string; body: string; reply_to_id?: string | undefined },
      locale: string,
    ) => {
      await enabled(memberId);
      const context = await deps.store.context(memberId, groupId);
      // Without an active membership the definer answers (not found or group role required).
      if (context) {
        await assertMayPost(deps.entitlements, memberId, context);
        // The post rate limit, 30 a minute (group_messages.user, 0134; GAP-MOD12-04). Rule 11 is the
        // group_posts restriction, which the definer refuses as `restricted`.
        const check = await deps.limit('group_messages.user', memberId);
        if (check.outcome === 'limited' || check.outcome === 'locked') {
          throw new ProblemError('rate_limited', { retry_after_seconds: check.retryAfterSeconds });
        }
        if (check.outcome === 'unavailable' && check.refuse) {
          throw new ProblemError('dependency_unavailable');
        }
      }
      // Rule 12: the message rules, as chat; block_inline refuses, warn_receiver stores it flagged.
      const verdict = await deps.abuse.evaluate({
        surface: 'message',
        text: request.body,
        locale,
        userId: memberId,
        subjectRef: groupId,
      });
      if (verdict.blocked) throw new ProblemError('safety_filter');
      const flags = verdict.matches.filter((m) => m.action === 'warn_receiver').map((m) => m.key);
      // Rule 24: an unexpected failure of a call carrying the body is rethrown without it.
      const sent = settled(
        await scrubbed('group send', () =>
          deps.store.send(memberId, groupId, {
            clientMsgId: request.client_msg_id,
            body: request.body,
            replyToId: request.reply_to_id ?? null,
            safetyFlags: flags,
          }),
        ),
      );
      const row = await deps.store.message(memberId, groupId, sent.messageId);
      // A replay of a message deleted since: the original is gone from the caller's view.
      if (!row) throw new ProblemError('not_found');
      const message = groupMessageView(row);
      // A replay is the original: it was announced when it was first sent.
      if (!sent.replayed) {
        await announce(memberId, groupId, message.id, {
          type: 'group.message.new',
          data: { message },
        });
      }
      return { message, replayed: sent.replayed };
    },

    list: async (memberId: string, groupId: string, cursor: string | undefined) => {
      await enabled(memberId);
      const at = deps.codec.decode(cursor);
      const rows = settled(
        await deps.store.list(
          memberId,
          groupId,
          at ? { key: at.key, id: at.id } : undefined,
          GROUPS_PAGE_SIZE + 1,
        ),
      );
      const page = rows.slice(0, GROUPS_PAGE_SIZE);
      const last = page.at(-1);
      const more = rows.length > GROUPS_PAGE_SIZE;
      return {
        items: page.map(groupMessageView),
        next_cursor:
          more && last
            ? deps.codec.encode({ key: last.sortKey, id: last.id, toward: 'next' })
            : null,
        has_more: more,
      };
    },

    remove: async (memberId: string, groupId: string, messageId: string) => {
      await enabled(memberId);
      const done = settled(await deps.store.remove(memberId, groupId, messageId));
      if (done.deleted) {
        await announce(memberId, groupId, messageId, {
          type: 'group.message.deleted',
          data: { group_id: groupId, message_id: messageId, deleted_at: done.deletedAt },
        });
      }
    },

    read: async (memberId: string, groupId: string, messageId: string) => {
      await enabled(memberId);
      return membershipView(settled(await deps.store.read(memberId, groupId, messageId)));
    },

    react: async (memberId: string, groupId: string, messageId: string, emoji: string) => {
      await enabled(memberId);
      const reactions = settled(await deps.store.react(memberId, groupId, messageId, emoji));
      await announceReactions(memberId, groupId, messageId);
      return { message_id: messageId, reactions };
    },

    unreact: async (memberId: string, groupId: string, messageId: string) => {
      await enabled(memberId);
      settled(await deps.store.unreact(memberId, groupId, messageId));
      await announceReactions(memberId, groupId, messageId);
    },
  };
};

export type GroupsMessages = ReturnType<typeof createGroupsMessages>;
