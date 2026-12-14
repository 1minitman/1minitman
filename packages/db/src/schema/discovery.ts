import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  date,
  integer,
  pgEnum,
  pgTable,
  primaryKey,
  real,
  smallint,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { TIMESTAMPTZ } from './types';

// Discovery, reactions, matching and Spotlight (MOD-07-DB-01; MOD-07 plan §3.1; schema section 8
// of migration 0001). Constraints, indexes, foreign keys, triggers, partitions and row-level
// security are owned by the SQL migrations; models carry only what queries need: names, types,
// nullability, defaults. Value lists below mirror the enums and CHECKs of migration 0001.
// `reactions`, `reaction_history`, `pair_cooldowns` and `matches` are written only through
// `record_reaction()`, `undo_reaction()` and the other matching functions (src/discovery.ts);
// the models are for reads.

const uuidV7 = sql`uuid_v7()`;

/** Enum `reaction_t` [SQL]: the D1 reaction bar. */
export const REACTION_KINDS = ['like', 'somewhat', 'pass'] as const;
export type ReactionKind = (typeof REACTION_KINDS)[number];
export const reactionKind = pgEnum('reaction_t', REACTION_KINDS);

/** Enum `feed_surface_t` [SQL]: where a card was shown or a reaction made. */
export const FEED_SURFACES = [
  'for_you',
  'nearby',
  'new',
  'international',
  'spotlight',
  'likes',
  'profile',
  'group',
] as const;
export type FeedSurface = (typeof FEED_SURFACES)[number];
export const feedSurface = pgEnum('feed_surface_t', FEED_SURFACES);

/** Enum `cooldown_reason_t` [SQL]: why a pair is hidden from each other for a while. */
export const COOLDOWN_REASONS = ['pass', 'moved_on', 'unblocked', 'unmatched', 'hidden'] as const;
export type CooldownReason = (typeof COOLDOWN_REASONS)[number];
export const cooldownReason = pgEnum('cooldown_reason_t', COOLDOWN_REASONS);

/** Enum `match_kind_t` [SQL]: Like + Like is a match; any pair with a Somewhat is a maybe. */
export const MATCH_KINDS = ['match', 'maybe'] as const;
export type MatchKind = (typeof MATCH_KINDS)[number];
export const matchKind = pgEnum('match_kind_t', MATCH_KINDS);

/** Enum `match_status_t` [SQL]. `active` exactly while `ended_at` is null (CHECK). */
export const MATCH_STATUSES = [
  'active',
  'intro_expired',
  'moved_on',
  'unmatched',
  'blocked',
  'closed',
] as const;
export type MatchStatus = (typeof MATCH_STATUSES)[number];
export const matchStatus = pgEnum('match_status_t', MATCH_STATUSES);

/** Enum `usage_metric_t` [SQL]: the durable quotas of `usage_counters`. */
export const USAGE_METRICS = [
  'specs_viewed',
  'direct_specs_sent',
  'direct_specs_abroad',
  'spotlight_turns',
  'rewinds',
  'data_exports',
  'intro_starts',
] as const;
export type UsageMetric = (typeof USAGE_METRICS)[number];
export const usageMetric = pgEnum('usage_metric_t', USAGE_METRICS);

/** `reactions.undone_via` CHECK: the 6-second Undo toast, or Gold Rewind. */
export const UNDO_VIAS = ['undo_toast', 'rewind'] as const;
export type UndoVia = (typeof UNDO_VIAS)[number];

/** `reaction_history.event` CHECK. */
export const REACTION_EVENTS = ['react', 'undo', 'rewind', 'replace'] as const;
export type ReactionEvent = (typeof REACTION_EVENTS)[number];

/** `usage_counters.period_kind` CHECK: a `week` period starts on a Monday. */
export const USAGE_PERIOD_KINDS = ['day', 'week'] as const;
export type UsagePeriodKind = (typeof USAGE_PERIOD_KINDS)[number];

/** `matches.ended_reason` CHECK. */
export const MATCH_ENDED_REASONS = [
  'unmatch',
  'block',
  'moved_on',
  'intro_expired',
  'account_deleted',
  'moderation',
] as const;
export type MatchEndedReason = (typeof MATCH_ENDED_REASONS)[number];

/** `spotlight_rotations.status` CHECK. */
export const SPOTLIGHT_STATUSES = ['scheduled', 'live', 'done', 'skipped', 'cancelled'] as const;
export type SpotlightStatus = (typeof SPOTLIGHT_STATUSES)[number];

/**
 * Durable quotas; Redis `quota:*` is the fast path. `specs_viewed` per member local day is spent
 * only through `spend_spec_view()` (row-locked). `limit_snapshot` is the cap at the last spend
 * (null: no limit); `count` never passes it (CHECK).
 */
export const usageCounters = pgTable(
  'usage_counters',
  {
    userId: uuid('user_id').notNull(),
    metric: usageMetric().notNull(),
    periodStart: date('period_start').notNull(),
    periodKind: text('period_kind').$type<UsagePeriodKind>().notNull(),
    count: integer().notNull().default(0),
    limitSnapshot: integer('limit_snapshot'),
    updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.metric, table.periodStart] })],
);

/**
 * Cards shown (D1 tabs, Spotlight, Likes). The parent of a table partitioned monthly by
 * `shown_at` (`feed_impressions_default` takes a month with no partition; retention 90 days,
 * `partitions.ensure`); queries and inserts name the parent. No foreign keys (high volume).
 */
export const feedImpressions = pgTable(
  'feed_impressions',
  {
    userId: uuid('user_id').notNull(),
    shownAt: timestamp('shown_at', TIMESTAMPTZ).notNull().defaultNow(),
    targetId: uuid('target_id').notNull(),
    surface: feedSurface().notNull(),
    position: smallint().notNull(),
    rankScore: real('rank_score'),
    requestId: uuid('request_id'),
    countedForQuota: boolean('counted_for_quota').notNull().default(true),
  },
  (table) => [primaryKey({ columns: [table.userId, table.shownAt, table.targetId] })],
);

/**
 * One current reaction per direction (UNIQUE `actor_id, target_id`) with the outbox idempotency
 * key (UNIQUE `actor_id, client_reaction_id`). `undo_until` is set only on a Pass (CHECK).
 * Row-level security: a member reads the rows they made or received.
 */
export const reactions = pgTable('reactions', {
  id: uuid().primaryKey().default(uuidV7),
  actorId: uuid('actor_id').notNull(),
  targetId: uuid('target_id').notNull(),
  kind: reactionKind().notNull(),
  surface: feedSurface().notNull().default('for_you'),
  clientReactionId: uuid('client_reaction_id').notNull(),
  passCount: smallint('pass_count').notNull().default(0),
  undoUntil: timestamp('undo_until', TIMESTAMPTZ),
  undoneAt: timestamp('undone_at', TIMESTAMPTZ),
  undoneVia: text('undone_via').$type<UndoVia>(),
  seenByTargetAt: timestamp('seen_by_target_at', TIMESTAMPTZ),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
});

/** Append-only history of reactions, undos and rewinds. No foreign keys; retention 13 months. */
export const reactionHistory = pgTable('reaction_history', {
  id: bigint({ mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  actorId: uuid('actor_id').notNull(),
  targetId: uuid('target_id').notNull(),
  kind: reactionKind().notNull(),
  event: text().$type<ReactionEvent>().notNull(),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
});

/** Hide-for-a-while rules; discovery excludes rows with `until > now()`. */
export const pairCooldowns = pgTable(
  'pair_cooldowns',
  {
    userId: uuid('user_id').notNull(),
    otherId: uuid('other_id').notNull(),
    reason: cooldownReason().notNull(),
    until: timestamp('until', TIMESTAMPTZ).notNull(),
    createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.otherId, table.reason] })],
);

/** D4 "Hide from My Specs": the person is not told; reversible in H5. */
export const hiddenProfiles = pgTable(
  'hidden_profiles',
  {
    userId: uuid('user_id').notNull(),
    hiddenUserId: uuid('hidden_user_id').notNull(),
    createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.hiddenUserId] })],
);

/**
 * Mutual reactions, one active row per pair in canonical order (`user_a < user_b`;
 * `uq_matches_active_pair`). `intro_expires_at` = created + `intro.window_hours`.
 */
export const matches = pgTable('matches', {
  id: uuid().primaryKey().default(uuidV7),
  userA: uuid('user_a').notNull(),
  userB: uuid('user_b').notNull(),
  kind: matchKind().notNull(),
  status: matchStatus().notNull().default('active'),
  completedBy: uuid('completed_by'),
  introExpiresAt: timestamp('intro_expires_at', TIMESTAMPTZ).notNull(),
  seenByAAt: timestamp('seen_by_a_at', TIMESTAMPTZ),
  seenByBAt: timestamp('seen_by_b_at', TIMESTAMPTZ),
  endedAt: timestamp('ended_at', TIMESTAMPTZ),
  endedBy: uuid('ended_by'),
  endedReason: text('ended_reason').$type<MatchEndedReason>(),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
});

/**
 * MF6 Spotlight turns: 3 rotations a week (`turn_no` 1–3, OD-18), `week_start` a Monday, Gold
 * first (`is_priority`, then `position`).
 */
export const spotlightRotations = pgTable('spotlight_rotations', {
  id: uuid().primaryKey().default(uuidV7),
  userId: uuid('user_id').notNull(),
  weekStart: date('week_start').notNull(),
  turnNo: smallint('turn_no').notNull(),
  isPriority: boolean('is_priority').notNull().default(false),
  cityId: integer('city_id'),
  startsAt: timestamp('starts_at', TIMESTAMPTZ).notNull(),
  endsAt: timestamp('ends_at', TIMESTAMPTZ).notNull(),
  status: text().$type<SpotlightStatus>().notNull().default('scheduled'),
  pushSentAt: timestamp('push_sent_at', TIMESTAMPTZ),
  impressions: integer().notNull().default(0),
  likesReceived: integer('likes_received').notNull().default(0),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  position: smallint(),
  somewhatsReceived: integer('somewhats_received').notNull().default(0),
});
