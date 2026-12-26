import { z } from '@hono/zod-openapi';
import { AdminReasonSchema } from './admin';
import { CursorSchema } from './primitives';
import { boundedText } from './text';

// Groups (MOD-12-API-01, P-0533; MOD-12 plan §4.1, §4.2, §4.4; TR §8.2 and the v3.6 additions
// TRX-002, TRX-026, TRX-034, TRX-037; TRX-318). The value lists mirror the schema's enums and
// CHECKs (migration 0001); the contracts package does not depend on the database package, so
// `apps/api` `surfaces/groups-enums.test.ts` pins them to the database's labels. Wire fields are
// snake_case (GAP-STD15-03: the source's `clientMsgId` and `userId` are `client_msg_id` and
// `user_id`).
//
// The hard bounds below are the database ceilings, each cited. The admin-managed values are read
// from configuration and enforced by the API, never hard-coded here: `groups.message_max_chars`
// (≤ the 2,000 ceiling), `groups.invite_batch_max`, `groups.max_members`, and the owner's lists
// `groups.reaction_set` and `groups.icon_keys` (TRX-101: not seeded until the owner supplies them).
// Request text is bounded in code points (`boundedText`); response text carries no length bound.

// ---- Value lists (database enums and CHECKs) ----

/** `groups.topic` CHECK (0001; DDR M4, GC1 / D12). */
export const GROUP_TOPICS = [
  'food',
  'music',
  'books',
  'faith',
  'fitness',
  'travel',
  'sport',
  'culture',
  'other',
] as const;
export const GroupTopicSchema = z.enum(GROUP_TOPICS).openapi('GroupTopic');

/** Enum `group_join_rule_t`: joins at once, asks the owner, or only through an invite (rule 8). */
export const GROUP_JOIN_RULES = ['public', 'ask', 'invite'] as const;
export const GroupJoinRuleSchema = z.enum(GROUP_JOIN_RULES).openapi('GroupJoinRule');

/** Enum `group_post_rule_t` (rule 10). */
export const GROUP_POST_RULES = ['premium_plus', 'admins'] as const;
export const GroupPostRuleSchema = z.enum(GROUP_POST_RULES).openapi('GroupPostRule');

/** Enum `group_status_t`. */
export const GROUP_STATUSES = ['pending_review', 'active', 'paused', 'removed', 'deleted'] as const;
export const GroupStatusSchema = z.enum(GROUP_STATUSES).openapi('GroupStatus');

/** Enum `group_role_t`. */
export const GROUP_ROLES = ['owner', 'admin', 'member'] as const;
export const GroupRoleSchema = z.enum(GROUP_ROLES).openapi('GroupRole');

/** Enum `group_member_status_t`. */
export const GROUP_MEMBER_STATUSES = [
  'active',
  'pending_approval',
  'invited',
  'left',
  'removed',
  'banned',
] as const;
export const GroupMemberStatusSchema = z.enum(GROUP_MEMBER_STATUSES).openapi('GroupMemberStatus');

/** Enum `invite_status_t`. */
export const GROUP_INVITE_STATUSES = [
  'pending',
  'accepted',
  'declined',
  'expired',
  'revoked',
] as const;
export const GroupInviteStatusSchema = z.enum(GROUP_INVITE_STATUSES).openapi('GroupInviteStatus');

/** Enum `message_kind_t` as a group message carries it (the chat enum, 0001). */
export const GROUP_MESSAGE_KINDS = [
  'text',
  'voice',
  'image',
  'system',
  'date_invite',
  'intro_recap',
] as const;
export const GroupMessageKindSchema = z.enum(GROUP_MESSAGE_KINDS).openapi('GroupMessageKind');

/** The roles an owner may set (TRX-037, `PUT /v1/groups/{id}/members/{userId}/role`). */
export const GROUP_SETTABLE_ROLES = ['admin', 'member'] as const;

/**
 * Why an invitee was skipped (GAP-MOD12-18, ruled by api-coordinator 15 Dec 2026). `unavailable`
 * covers a block in either direction, a paused or deleted account, and (P-1020, TRX-796) a member
 * the inviter has no tie with, so the inviter never learns of a block or that an id is a real
 * account; `not_connected` is no longer sent. `declined_recently` (GAP-MOD12-35): this invitee declined this inviter's invite to
 * this group within `groups.invite_decline_cooldown_days`.
 */
export const GROUP_INVITE_SKIP_REASONS = [
  'not_connected',
  'already_member',
  'already_invited',
  'over_batch',
  'unavailable',
  'declined_recently',
] as const;
export const GroupInviteSkipReasonSchema = z
  .enum(GROUP_INVITE_SKIP_REASONS)
  .openapi('GroupInviteSkipReason');

// ---- Database ceilings (each enforced by a CHECK) ----

/** `groups.name` 3–40 (0001 CHECK; rule 3). */
export const GROUP_NAME_MIN = 3;
export const GROUP_NAME_MAX = 40;
/** `groups.description` ≤ 140 (0001 CHECK; rule 4). */
export const GROUP_DESCRIPTION_MAX = 140;
/** Owner rules: up to 5 (`group_rules.position` 1–5), each 3–80 (0001 CHECK; rule 4). */
export const GROUP_RULES_MAX = 5;
export const GROUP_RULE_MIN = 3;
export const GROUP_RULE_MAX = 80;
/** `group_messages.body` ≤ 2,000 (0001 CHECK; rule 12); the live cap is `groups.message_max_chars`. */
export const GROUP_MESSAGE_BODY_CEILING = 2000;
/** `group_message_reactions.emoji` 1–16 (0001 CHECK; rule 20). */
export const GROUP_REACTION_EMOJI_MAX = 16;
/** `groups.icon_key` CHECK `^[a-z_]{2,30}$` (0001; DDR M4); membership in `groups.icon_keys` is the API's. */
export const GROUP_ICON_KEY_PATTERN = /^[a-z_]{2,30}$/;
/** `groups.max_members` 2–500 (0001 CHECK); the configured value is `groups.max_members`. */
export const GROUP_MAX_MEMBERS_CEILING = 500;
/** Rename notes are i18n keys (`groups.review_note_key`, TRX-026 `request-rename {note_key}`). */
const NOTE_KEY_PATTERN = /^[a-z0-9_.]{3,80}$/;

// ---- Params and queries ----

export const GroupIdParamsSchema = z.object({ id: z.uuid() });
export const GroupMessageParamsSchema = z.object({ id: z.uuid(), messageId: z.uuid() });
export const GroupMemberParamsSchema = z.object({ id: z.uuid(), userId: z.uuid() });
export const GroupInviteIdParamsSchema = z.object({ id: z.uuid() });

const queryFlag = z
  .enum(['true', 'false'])
  .transform((value) => value === 'true')
  .optional();

/**
 * `GET /v1/groups?near&q&topic&mine&cursor` (TR §8.2; TRX-037). `near` orders by distance from the
 * caller's stored location, never coordinates in the query (as MOD-07's `nearby`; GAP-MOD12-21);
 * `q` searches names and descriptions; `topic` filters; `mine` lists the caller's own groups.
 */
export const GroupsQuerySchema = z.object({
  near: queryFlag,
  q: z.string().trim().min(1).max(GROUP_NAME_MAX).optional(),
  topic: GroupTopicSchema.optional(),
  mine: queryFlag,
  cursor: CursorSchema.optional(),
});

export const GroupCursorQuerySchema = z.object({ cursor: CursorSchema.optional() });

/** `GET /v1/groups/{id}/members?status&cursor` (TRX-037); managers may list requests. */
export const GroupMembersQuerySchema = z.object({
  status: z.enum(['active', 'pending_approval']).optional(),
  cursor: CursorSchema.optional(),
});

/** `GET /v1/groups/invite-candidates?q&cursor` (TRX-037): people matched or chatted with. */
export const GroupInviteCandidatesQuerySchema = z.object({
  q: z.string().trim().min(1).max(GROUP_NAME_MAX).optional(),
  cursor: CursorSchema.optional(),
});

const page = <T extends z.ZodType>(item: T) =>
  z.object({ items: z.array(item), next_cursor: CursorSchema.nullable(), has_more: z.boolean() });

// ---- Groups ----

/** The caller's membership in a group (`group_members`), or null when they hold none. */
export const GroupMembershipSchema = z
  .object({
    status: GroupMemberStatusSchema,
    role: GroupRoleSchema,
    muted: z.boolean(),
    unread_count: z.number().int().min(0),
    last_read_at: z.iso.datetime().nullable(),
    joined_at: z.iso.datetime().nullable(),
    requested_at: z.iso.datetime().nullable(),
  })
  .openapi('GroupMembership');

/** A group card (D12, D8): what a list shows, with the caller's membership (`my`). */
export const GroupCardSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    description: z.string().nullable(),
    topic: GroupTopicSchema,
    icon_key: z.string().nullable(),
    join_rule: GroupJoinRuleSchema,
    post_rule: GroupPostRuleSchema,
    status: GroupStatusSchema,
    member_count: z.number().int().min(0),
    max_members: z.number().int().min(2).max(GROUP_MAX_MEMBERS_CEILING),
    city_id: z.number().int().nullable(),
    slug: z.string().nullable(),
    /** Distance in kilometres to one decimal, only when listed with `near` (P-0534, ruled). */
    distance_km: z.number().min(0).nullable(),
    my: GroupMembershipSchema.nullable(),
  })
  .openapi('GroupCard');

export const GroupsPageSchema = page(GroupCardSchema).openapi('GroupsPage');

/** An owner rule (GC2), position 1–5. */
export const GroupRuleSchema = z
  .object({ position: z.number().int().min(1).max(GROUP_RULES_MAX), text: z.string() })
  .openapi('GroupRule');

/**
 * `GET /v1/groups/{id}` (D13A): the group, its owner rules and the caller's membership. The rename
 * note (`review_note_key`, `rename_requested_at`) is the owner's only, null for everyone else.
 */
export const GroupDetailSchema = z
  .object({
    ...GroupCardSchema.shape,
    owner_id: z.uuid(),
    rules: z.array(GroupRuleSchema).max(GROUP_RULES_MAX),
    review_note_key: z.string().nullable(),
    rename_requested_at: z.iso.datetime().nullable(),
    created_at: z.iso.datetime(),
    updated_at: z.iso.datetime(),
  })
  .openapi('GroupDetail');

const groupName = boundedText({ min: GROUP_NAME_MIN, max: GROUP_NAME_MAX });
const groupDescription = boundedText({ max: GROUP_DESCRIPTION_MAX, multiline: true });
const groupRuleText = boundedText({ min: GROUP_RULE_MIN, max: GROUP_RULE_MAX });
const iconKey = z.string().regex(GROUP_ICON_KEY_PATTERN);

/**
 * `POST /v1/groups` (GC1–GC5; rules 2–7). Owner rules are given in position order. The name and
 * each rule also pass the `contact_details` filter (422 `validation`, rule 3); `icon_key` must be
 * one of `groups.icon_keys` (TRX-101). Send `Idempotency-Key`.
 */
export const CreateGroupRequestSchema = z
  .object({
    name: groupName,
    description: groupDescription.optional(),
    topic: GroupTopicSchema.default('other'),
    icon_key: iconKey.optional(),
    join_rule: GroupJoinRuleSchema.default('public'),
    post_rule: GroupPostRuleSchema.default('premium_plus'),
    rules: z.array(groupRuleText).max(GROUP_RULES_MAX).default([]),
    /** Rule 5: the guidelines confirmation; `guidelines_accepted_at` is stored. */
    guidelines_accepted: z.literal(true),
  })
  .strict()
  .openapi('CreateGroupRequest');

/**
 * `PATCH /v1/groups/{id}` (owner; rule 18; `If-Match`). A new name returns the group to review.
 * `status` moves only between `active` and `paused` (TRX-037).
 */
export const PatchGroupRequestSchema = z
  .object({
    name: groupName.optional(),
    description: groupDescription.nullable().optional(),
    topic: GroupTopicSchema.optional(),
    icon_key: iconKey.nullable().optional(),
    join_rule: GroupJoinRuleSchema.optional(),
    post_rule: GroupPostRuleSchema.optional(),
    rules: z.array(groupRuleText).max(GROUP_RULES_MAX).optional(),
    status: z.enum(['active', 'paused']).optional(),
  })
  .strict()
  .refine((body) => Object.keys(body).length > 0, { message: 'Nothing to change' })
  .openapi('PatchGroupRequest');

/** `PUT /v1/groups/{id}/mute`. */
export const GroupMuteRequestSchema = z
  .object({ muted: z.boolean() })
  .strict()
  .openapi('GroupMuteRequest');

// ---- Members ----

/** A row of `GET /v1/groups/{id}/members` (D13A): blocked pairs never appear (rule 19). */
export const GroupMemberSchema = z
  .object({
    user_id: z.uuid(),
    nickname: z.string().nullable(),
    photo_url: z.url().nullable(),
    role: GroupRoleSchema,
    status: GroupMemberStatusSchema,
    joined_at: z.iso.datetime().nullable(),
    requested_at: z.iso.datetime().nullable(),
  })
  .openapi('GroupMember');

export const GroupMembersPageSchema = page(GroupMemberSchema).openapi('GroupMembersPage');

/** `PUT /v1/groups/{id}/members/{userId}/role` (owner; TRX-037). */
export const GroupRoleRequestSchema = z
  .object({ role: z.enum(GROUP_SETTABLE_ROLES) })
  .strict()
  .openapi('GroupRoleRequest');

/** `POST /v1/groups/{id}/transfer` (owner; TRX-037): the new owner, an active admin. */
export const GroupTransferRequestSchema = z
  .object({ user_id: z.uuid() })
  .strict()
  .openapi('GroupTransferRequest');

// ---- Messages ----

/** One emoji's count on a message, and whether the caller chose it. */
export const GroupReactionSummarySchema = z
  .object({ emoji: z.string(), count: z.number().int().min(1), mine: z.boolean() })
  .openapi('GroupReactionSummary');

/**
 * A group message (D13). `body` is null once deleted. Messages of a sender in a blocked pair with
 * the caller are never returned (rule 19). `sender_nickname` is null for a sender the caller may
 * not see (hidden, banned, suspended, leaving or deleted; P-1031, TRX-807). It carries no
 * `safety_flags` or `safety_verdict`: the filter's findings stay staff-side (P-1031).
 */
export const GroupMessageSchema = z
  .object({
    id: z.uuid(),
    group_id: z.uuid(),
    sender_id: z.uuid().nullable(),
    sender_nickname: z.string().nullable(),
    sender_photo_url: z.url().nullable(),
    kind: GroupMessageKindSchema,
    body: z.string().nullable(),
    reply_to_id: z.uuid().nullable(),
    meetup_id: z.uuid().nullable(),
    is_pinned: z.boolean(),
    reactions: z.array(GroupReactionSummarySchema),
    created_at: z.iso.datetime(),
    deleted_at: z.iso.datetime().nullable(),
  })
  .openapi('GroupMessage');

/**
 * `GET /v1/groups/{id}/messages`: newest first by (`created_at`, `id`); each message carries
 * `is_pinned` (the pinned strip is MOD-12-API-08's, GAP-MOD12-38).
 */
export const GroupMessagesPageSchema = page(GroupMessageSchema).openapi('GroupMessagesPage');

/**
 * `POST /v1/groups/{id}/messages` (rules 10–14). `client_msg_id` makes a retry return the original
 * (rule 13; `group_message_client_ids`, 0134). `body` ≤ 2,000 (the ceiling); the API applies
 * `groups.message_max_chars` and the abuse rules (rule 12).
 */
export const SendGroupMessageRequestSchema = z
  .object({
    client_msg_id: z.uuid(),
    body: boundedText({ min: 1, max: GROUP_MESSAGE_BODY_CEILING, multiline: true }),
    reply_to_id: z.uuid().optional(),
  })
  .strict()
  .openapi('SendGroupMessageRequest');

export const SendGroupMessageResultSchema = z
  .object({
    message: GroupMessageSchema,
    /** True for a repeat of a known `client_msg_id`: the original message, nothing written. */
    replayed: z.boolean(),
  })
  .openapi('SendGroupMessageResult');

/**
 * `GET /v1/groups/{id}/pinned`: the pinned strip (GAP-MOD12-38), every pinned message newest
 * first (normally at most `groups.pinned_max`; a lowered limit hides none); never a blocked pair's.
 */
export const GroupPinnedSchema = z
  .object({ items: z.array(GroupMessageSchema) })
  .openapi('GroupPinned');

/** The reactions on one message after a change (summary only; no reactor ids, GAP-MOD12-19). */
export const GroupReactionsSchema = z
  .object({ message_id: z.uuid(), reactions: z.array(GroupReactionSummarySchema) })
  .openapi('GroupReactions');

/** `PUT /v1/groups/{id}/messages/{messageId}/reaction`: one of `groups.reaction_set` (TRX-101). */
export const GroupReactionRequestSchema = z
  .object({ emoji: boundedText({ min: 1, max: GROUP_REACTION_EMOJI_MAX }) })
  .strict()
  .openapi('GroupReactionRequest');

/** `POST /v1/groups/{id}/read` (TRX-037): read up to this message; the unread count clears. */
export const GroupReadRequestSchema = z
  .object({ last_read_message_id: z.uuid() })
  .strict()
  .openapi('GroupReadRequest');

// ---- Invites ----

/** An invite (GC3, D13A). Past `expires_at` a pending invite reads as `expired`. */
export const GroupInviteSchema = z
  .object({
    id: z.uuid(),
    group_id: z.uuid(),
    group_name: z.string(),
    inviter_id: z.uuid(),
    invitee_id: z.uuid(),
    status: GroupInviteStatusSchema,
    created_at: z.iso.datetime(),
    responded_at: z.iso.datetime().nullable(),
    expires_at: z.iso.datetime(),
  })
  .openapi('GroupInvite');

export const GroupInvitesPageSchema = page(GroupInviteSchema).openapi('GroupInvitesPage');

/**
 * `POST /v1/groups/{id}/invites` (GC3; rule 15): at most `groups.invite_batch_max` ids a request
 * (the API's; more are skipped `over_batch`); only people matched or chatted with.
 */
export const GroupInviteRequestSchema = z
  .object({ invitee_ids: z.array(z.uuid()).min(1) })
  .strict()
  .openapi('GroupInviteRequest');

export const GroupInviteResultSchema = z
  .object({
    created: z.array(GroupInviteSchema),
    skipped: z.array(z.object({ user_id: z.uuid(), reason: GroupInviteSkipReasonSchema })),
  })
  .openapi('GroupInviteResult');

/** `POST /v1/group-invites/{id}/accept|decline`: the invite, and on accept the membership. */
export const GroupInviteAnswerSchema = z
  .object({ invite: GroupInviteSchema, membership: GroupMembershipSchema.nullable() })
  .openapi('GroupInviteAnswer');

/** A row of `GET /v1/groups/invite-candidates` (TRX-037): matched or chatted with, no blocks. */
export const GroupInviteCandidateSchema = z
  .object({
    user_id: z.uuid(),
    nickname: z.string().nullable(),
    photo_url: z.url().nullable(),
  })
  .openapi('GroupInviteCandidate');

export const GroupInviteCandidatesPageSchema = page(GroupInviteCandidateSchema).openapi(
  'GroupInviteCandidatesPage',
);

// ---- Admin (`/admin/v1`, A18; `groups.moderate`) ----

/** `GET /groups?status&city_id&join_rule&has_reports&q&cursor` (plan §4.1; TRX-026). */
export const AdminGroupsQuerySchema = z.object({
  status: GroupStatusSchema.default('pending_review'),
  city_id: z.coerce.number().int().positive().optional(),
  join_rule: GroupJoinRuleSchema.optional(),
  has_reports: queryFlag,
  q: z.string().trim().min(1).max(GROUP_NAME_MAX).optional(),
  cursor: CursorSchema.optional(),
});

/** A row of the A18 list: no member words. */
export const AdminGroupRowSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    description: z.string().nullable(),
    owner_id: z.uuid(),
    owner_nickname: z.string().nullable(),
    owner_role: z.string(),
    city_id: z.number().int().nullable(),
    /** The city's name (P-0887): the console shows it without the markets catalogue. */
    city_name: z.string().nullable(),
    join_rule: GroupJoinRuleSchema,
    post_rule: GroupPostRuleSchema,
    status: GroupStatusSchema,
    member_count: z.number().int().min(0),
    max_members: z.number().int(),
    created_at: z.iso.datetime(),
  })
  .openapi('AdminGroupRow');

export const AdminGroupsPageSchema = page(AdminGroupRowSchema).openapi('AdminGroupsPage');

/**
 * `GET /groups/:id` (TRX-026; plan §5): counts only for the parts whose sources are not built
 * (GAP-MOD12-20: events with MOD-13, reports with MOD-09). Never a message body (rule 22).
 */
export const AdminGroupDetailSchema = z
  .object({
    ...AdminGroupRowSchema.shape,
    topic: GroupTopicSchema,
    icon_key: z.string().nullable(),
    slug: z.string().nullable(),
    rules: z.array(GroupRuleSchema).max(GROUP_RULES_MAX),
    review_note_key: z.string().nullable(),
    rename_requested_at: z.iso.datetime().nullable(),
    member_counts: z.object({
      by_role: z.object({
        owner: z.number().int(),
        admin: z.number().int(),
        member: z.number().int(),
      }),
      by_status: z.record(GroupMemberStatusSchema, z.number().int()),
    }),
    flagged_message_count: z.number().int().min(0),
    report_count: z.number().int().min(0),
    event_count: z.number().int().min(0),
  })
  .openapi('AdminGroupDetail');

/** Every A18 write carries a reason (`groups.moderate` requires one). */
export const AdminGroupActionSchema = z
  .object({ reason: AdminReasonSchema })
  .strict()
  .openapi('AdminGroupAction');

/** `POST /groups/:id/transfer`: to an active `admin`-role member; the old owner becomes admin. */
export const AdminGroupTransferSchema = z
  .object({ reason: AdminReasonSchema, user_id: z.uuid() })
  .strict()
  .openapi('AdminGroupTransfer');

/**
 * `GET /groups/:id/members?role&status&cursor` (MOD-12-ADM-02, P-0896; TRX-671): who is in the
 * group, for A18's member list and its transfer picker. Owner, then admins, then members, oldest
 * first. No member words (rule 22).
 */
export const AdminGroupMembersQuerySchema = z.object({
  role: GroupRoleSchema.optional(),
  status: GroupMemberStatusSchema.optional(),
  cursor: CursorSchema.optional(),
});

/** A member of the group: the nickname (null once deleted), group role and status, and tier. */
export const AdminGroupMemberSchema = z
  .object({
    user_id: z.uuid(),
    nickname: z.string().nullable(),
    role: GroupRoleSchema,
    status: GroupMemberStatusSchema,
    /** The member's own role (`users.role`), as the list's `owner_role`. */
    tier: z.string(),
    /** When they joined; null for a request or an invite not yet accepted. */
    joined_at: z.iso.datetime().nullable(),
  })
  .openapi('AdminGroupMember');

export const AdminGroupMembersPageSchema =
  page(AdminGroupMemberSchema).openapi('AdminGroupMembersPage');

/** `POST /groups/:id/request-rename {note_key}` (TRX-026). */
export const AdminGroupRenameRequestSchema = z
  .object({ reason: AdminReasonSchema, note_key: z.string().regex(NOTE_KEY_PATTERN) })
  .strict()
  .openapi('AdminGroupRenameRequest');

// ---- Realtime (`/v1/ws`, server to client) ----

/** TR §8.3: to every active, connected member but those in a blocked pair with the sender. */
export const GROUP_MESSAGE_NEW_EVENT = 'group.message.new';
export const GroupMessageNewDataSchema = z.strictObject({ message: GroupMessageSchema });

/** TRX-034; the payload is a summary with no reactor ids (GAP-MOD12-19, ruled 15 Dec 2026). */
export const GROUP_MESSAGE_REACTION_EVENT = 'group.message.reaction';
export const GroupMessageReactionDataSchema = z.strictObject({
  group_id: z.uuid(),
  message_id: z.uuid(),
  reactions: z.array(z.strictObject({ emoji: z.string(), count: z.number().int().min(1) })),
});

/** TRX-034. */
export const GROUP_MESSAGE_DELETED_EVENT = 'group.message.deleted';
export const GroupMessageDeletedDataSchema = z.strictObject({
  group_id: z.uuid(),
  message_id: z.uuid(),
  deleted_at: z.iso.datetime(),
});

/** TRX-034: the group's status or the receiving member's membership changed. */
export const GROUP_UPDATED_EVENT = 'group.updated';
export const GroupUpdatedDataSchema = z.strictObject({
  group_id: z.uuid(),
  status: GroupStatusSchema,
  membership: GroupMembershipSchema.nullable(),
});

/** Server-to-client events this module publishes, by name. Groups have no client events (§4.2). */
export const GROUPS_SERVER_EVENTS = {
  [GROUP_MESSAGE_NEW_EVENT]: GroupMessageNewDataSchema,
  [GROUP_MESSAGE_REACTION_EVENT]: GroupMessageReactionDataSchema,
  [GROUP_MESSAGE_DELETED_EVENT]: GroupMessageDeletedDataSchema,
  [GROUP_UPDATED_EVENT]: GroupUpdatedDataSchema,
} as const;

export type GroupCard = z.infer<typeof GroupCardSchema>;
export type GroupDetail = z.infer<typeof GroupDetailSchema>;
export type GroupMessage = z.infer<typeof GroupMessageSchema>;
export type GroupMembership = z.infer<typeof GroupMembershipSchema>;
export type CreateGroupRequest = z.infer<typeof CreateGroupRequestSchema>;
