import { z } from '@hono/zod-openapi';
import { AdminReasonSchema } from './admin';
import { IntentionSchema } from './member-onboarding';
import { cursorPage } from './pagination';
import { CalendarDateSchema, CursorSchema } from './primitives';
import { boundedText } from './text';

// Discovery, reactions, matching and Spotlight (MOD-07-API-01, P-0425; MOD-07 plan §4.1, §4.2;
// TRX-228). The value lists mirror the schema's enums and CHECKs (`@1minitman/db`
// `schema/discovery.ts`, `schema/identity.ts`); the contracts package does not depend on the
// database package, so `apps/api` `surfaces/discovery-enums.test.ts` pins them equal. Wire
// fields are snake_case (GAP-STD15-03: the source's `targetId` and `clientId` are `target_id` and
// `client_id`). Where the sources do not give a payload's fields, the shape is kept minimal and
// the rest is listed for a gap in P-0425.

/** Enum `reaction_t`: the D1 reaction bar. */
export const REACTION_KINDS = ['like', 'somewhat', 'pass'] as const;
export const ReactionKindSchema = z.enum(REACTION_KINDS).openapi('ReactionKind');

/** Enum `feed_surface_t`: where a card was shown or a reaction made. */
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
export const FeedSurfaceSchema = z.enum(FEED_SURFACES).openapi('FeedSurface');

/** The D1 tabs (§3.2): the deck surfaces of `feed_surface_t`. `international` is Gold. */
export const DECK_TABS = [
  'for_you',
  'nearby',
  'new',
  'international',
] as const satisfies readonly (typeof FEED_SURFACES)[number][];
export const DeckTabSchema = z.enum(DECK_TABS).openapi('DeckTab');

/** Enum `match_kind_t`: Like + Like is a match; any pair with a Somewhat is a maybe. */
export const MATCH_KINDS = ['match', 'maybe'] as const;
export const MatchKindSchema = z.enum(MATCH_KINDS).openapi('MatchKind');

/** Enum `match_status_t`. */
export const MATCH_STATUSES = [
  'active',
  'intro_expired',
  'moved_on',
  'unmatched',
  'blocked',
  'closed',
] as const;
export const MatchStatusSchema = z.enum(MATCH_STATUSES).openapi('MatchStatus');

/** Enum `presence_t` (D2). `invisible` needs `presence.invisible` (Gold). */
export const PRESENCES = ['online', 'away', 'dnd', 'invisible'] as const;
export const PresenceSchema = z.enum(PRESENCES).openapi('Presence');

/** `partner_preferences.likes_sort` CHECK (D7F): newest, nearest, most shared specs. */
export const LIKES_SORTS = ['new', 'near', 'specs'] as const;
export const LikesSortSchema = z.enum(LIKES_SORTS).openapi('LikesSort');

/** `partner_preferences.likes_kinds` CHECK (D7F); `direct` is a Direct Spec (MOD-08). */
export const LIKES_KINDS = ['like', 'somewhat', 'direct'] as const;
export const LikesKindSchema = z.enum(LIKES_KINDS).openapi('LikesKind');

/** `spotlight_rotations.status` CHECK. */
export const SPOTLIGHT_STATUSES = ['scheduled', 'live', 'done', 'skipped', 'cancelled'] as const;
export const SpotlightStatusSchema = z.enum(SPOTLIGHT_STATUSES).openapi('SpotlightStatus');

/** D7 "Liked you" / "You liked" (§3.2; `received` is the source's spelling, MF1). */
export const LIKES_DIRECTIONS = ['received', 'sent'] as const;
export const LikesDirectionSchema = z.enum(LIKES_DIRECTIONS).openapi('LikesDirection');

/** ES1 reasons (§3.2): no one matches the filters, or everyone was seen today. */
export const DECK_EMPTY_REASONS = ['no_candidates', 'seen_all_today'] as const;

/** `cities.id` (an integer key). */
export const CityIdSchema = z.number().int().positive();

export const UserIdParamsSchema = z.object({ userId: z.uuid() });
export const MatchIdParamsSchema = z.object({ id: z.uuid() });

// ---- Cards and the deck ----

/**
 * A profile photo's named sizes (P-1106, TRX-880), each a signed GET like the photo's main URL:
 * `avatar` 256 x 256 (square crop), `card` 720 x 960 (3:4; STD-03 §9.1), `full` the full-size
 * rendition. A size is null when the photo has none (processed before the sizes existed).
 */
export const PhotoVariantsSchema = z
  .object({
    avatar: z.url().nullable(),
    card: z.url().nullable(),
    full: z.url().nullable(),
  })
  .openapi('PhotoVariants');

/** One entry of `photo_variants_list`: the photo's media id and its named sizes (P-1106). */
export const PhotoVariantsEntrySchema = z
  .object({ media_id: z.uuid(), ...PhotoVariantsSchema.shape })
  .openapi('PhotoVariantsEntry');

/**
 * Beside a `photo_url` (P-1106, additive): the photo's media id and named sizes, both null when
 * `photo_url` is.
 */
export const photoVariantFields = {
  photo_media_id: z.uuid().nullable().optional(),
  photo_variants: PhotoVariantsSchema.nullable().optional(),
};

/**
 * A spec card (D1, §3.2): photo, verified rosette, distance band, shared specs, active now. Never
 * an exact location (rule 15). The band's values and the shared-spec chips' form are not in a
 * source: P-0425 gap.
 */
export const SpecCardSchema = z
  .object({
    user_id: z.uuid(),
    nickname: z.string(),
    age: z.number().int().min(18).max(99),
    is_verified: z.boolean(),
    photo_url: z.url().nullable(),
    ...photoVariantFields,
    distance_band: z.string().nullable(),
    shared_specs: z.array(z.string()),
    active_now: z.boolean(),
  })
  .openapi('SpecCard');

/** The daily counter (D1): `limit` is null when the role has no cap (rule 10). */
export const DeckQuotaSchema = z
  .object({
    used: z.number().int().nonnegative(),
    limit: z.number().int().nonnegative().nullable(),
  })
  .openapi('DeckQuota');

/**
 * The scarcity card (rule 16; "3 specs left near you today · 12 people joined Lagos this week ·
 * Widen to 25 km"): real counts only. How `specs_left` is counted and the suggested radius are
 * GAP-MOD07-06; `suggested_distance_km` is null until that is decided.
 */
export const DeckScarcitySchema = z
  .object({
    specs_left: z.number().int().nonnegative(),
    joined_this_week: z.number().int().nonnegative(),
    city_id: CityIdSchema,
    /** The city's name (`cities.name`), for the scarcity copy (GAP-MOD07-43, P-0730). */
    city_name: z.string(),
    suggested_distance_km: z.number().int().min(1).max(500).nullable(),
  })
  .openapi('DeckScarcity');

/** ES1: why the deck is empty, and the filters the copy names (distance and age). */
export const DeckEmptySchema = z
  .object({
    reason: z.enum(DECK_EMPTY_REASONS),
    filters: z.object({
      max_distance_km: z.number().int().min(1).max(500),
      age_min: z.number().int().min(18).max(99),
      age_max: z.number().int().min(18).max(99),
    }),
  })
  .openapi('DeckEmpty');

/** International while no other market is open (rule 17, TRX-006): never an empty list. */
export const DeckOpeningSoonSchema = z
  .object({ waitlist_count: z.number().int().nonnegative() })
  .openapi('DeckOpeningSoon');

/** The deck page size: 10 served (rule 13). */
export const DECK_PAGE_SIZE = 10;

export const DeckQuerySchema = z.object({
  tab: DeckTabSchema.default('for_you'),
  cursor: CursorSchema.optional(),
});

/** `GET /v1/discovery/deck`. */
export const DeckSchema = z
  .object({
    tab: DeckTabSchema,
    cards: z.array(SpecCardSchema).max(DECK_PAGE_SIZE),
    quota: DeckQuotaSchema,
    next_cursor: CursorSchema.nullable(),
    scarcity: DeckScarcitySchema.optional(),
    empty: DeckEmptySchema.optional(),
    opening_soon: DeckOpeningSoonSchema.optional(),
  })
  .openapi('Deck');

// ---- The spec profile (D4) ----

/**
 * `GET /v1/specs/{userId}`: the profile shaped by the viewer's role (rule 18, [UF §10.1]). A
 * member without the Black Badge is refused (403 `entitlement`); verified members see photos,
 * interests, bio, the clip and the prompts (P-0786, GAP-MOD07-12). The Premium and Gold blocks
 * (lifestyle, career, partner preferences, relationship history) wait for a source shape
 * (GAP-MOD07-35).
 */
/** D4's clip (P-0786, GAP-MOD07-12): the first shown clip, signed; its length when measured. */
export const SpecProfileClipSchema = z
  .object({
    url: z.url(),
    url_expires_at: z.iso.datetime(),
    duration_ms: z.number().int().positive().nullable(),
  })
  .openapi('SpecProfileClip');

/**
 * One of D4's prompt answers (P-0786, GAP-MOD07-12): approved and not removed, in position order.
 * A text answer carries `text`; a voice answer its signed recording and length.
 */
export const SpecProfilePromptSchema = z
  .object({
    /** The prompt answer's id (`prompt_answers.id`): a Direct Spec's `prompt_answer_id` (P-0839). */
    id: z.uuid(),
    position: z.number().int().min(1).max(3),
    prompt_id: z.number().int().positive(),
    /** The prompt's words in the catalogue (`prompts.text_key`). */
    text_key: z.string(),
    kind: z.enum(['text', 'voice']),
    text: z.string().nullable(),
    voice_url: z.url().nullable(),
    voice_url_expires_at: z.iso.datetime().nullable(),
    voice_duration_ms: z.number().int().positive().nullable(),
  })
  .openapi('SpecProfilePrompt');

export const SpecProfileSchema = z
  .object({
    user_id: z.uuid(),
    nickname: z.string(),
    age: z.number().int().min(18).max(99),
    is_verified: z.boolean(),
    intention: IntentionSchema.nullable(),
    photo_urls: z.array(z.url()),
    /** P-1106: per entry of `photo_urls`, in the same order, its media id and named sizes. */
    photo_variants_list: z.array(PhotoVariantsEntrySchema).optional(),
    interests: z.array(z.string()),
    bio: z.string().nullable(),
    distance_band: z.string().nullable(),
    shared_specs: z.array(z.string()),
    /** Rule 18 (verified viewers): the first shown clip, or null (P-0786). */
    clip: SpecProfileClipSchema.nullable(),
    /** Rule 18 (verified viewers): the approved prompt answers, up to 3 (P-0786). */
    prompts: z.array(SpecProfilePromptSchema).max(3),
  })
  .openapi('SpecProfile');

// ---- Reactions ----

/** `POST /v1/reactions`. `client_id` is the outbox key (`reactions.client_reaction_id`). */
export const ReactionRequestSchema = z
  .object({
    target_id: z.uuid(),
    kind: ReactionKindSchema,
    client_id: z.uuid(),
    surface: FeedSurfaceSchema,
  })
  .strict()
  .openapi('ReactionRequest');

/** The pair's match, when this reaction completed (or upgraded) it. */
export const ReactionMatchSchema = z
  .object({
    id: z.uuid(),
    kind: MatchKindSchema,
    intro_session_id: z.uuid().nullable(),
  })
  .openapi('ReactionMatch');

export const ReactionResultSchema = z
  .object({
    reaction_id: z.uuid(),
    /** True for an outbox replay of a known `client_id`: the first outcome, nothing written. */
    replayed: z.boolean(),
    match: ReactionMatchSchema.optional(),
    /** Pass only: the Undo toast's deadline (`discovery.pass_undo_seconds`). */
    undo_until: z.iso.datetime().optional(),
  })
  .openapi('ReactionResult');

/** `POST /v1/reactions/undo` and `/rewind`. */
export const ReactionTargetSchema = z
  .object({ target_id: z.uuid() })
  .strict()
  .openapi('ReactionTarget');

export const ReactionUndoneSchema = z.object({ reaction_id: z.uuid() }).openapi('ReactionUndone');

// ---- Likes ----

/** `kinds` as a comma-separated list of `LIKES_KINDS`, for example `like,somewhat`. */
export const LIKES_KINDS_QUERY_PATTERN = /^(like|somewhat|direct)(,(like|somewhat|direct))*$/;

export const LikesQuerySchema = z.object({
  direction: LikesDirectionSchema,
  sort: LikesSortSchema.optional(),
  kinds: z.string().regex(LIKES_KINDS_QUERY_PATTERN).optional(),
  cursor: CursorSchema.optional(),
});

/**
 * One like. Without `likes.see_who` a received like is `blurred`: the kind, the time and a
 * blurred image only, never an identity or a sharp image URL (rule 19).
 */
export const LikeItemSchema = z
  .discriminatedUnion('blurred', [
    z.object({
      blurred: z.literal(false),
      user_id: z.uuid(),
      nickname: z.string(),
      age: z.number().int().min(18).max(99),
      photo_url: z.url().nullable(),
      ...photoVariantFields,
      kind: LikesKindSchema,
      created_at: z.iso.datetime(),
    }),
    z.object({
      blurred: z.literal(true),
      blurred_photo_url: z.url().nullable(),
      kind: LikesKindSchema,
      created_at: z.iso.datetime(),
    }),
  ])
  .openapi('LikeItem');

export const LikesPageSchema = z
  .object({
    items: z.array(LikeItemSchema),
    count: z.number().int().nonnegative(),
    next_cursor: CursorSchema.nullable(),
    has_more: z.boolean(),
  })
  .openapi('LikesPage');

/** `GET /v1/likes/summary`: tab badge and D7F counts. */
export const LikesSummarySchema = z
  .object({
    new_likes: z.number().int().nonnegative(),
    counts: z.object({
      like: z.number().int().nonnegative(),
      somewhat: z.number().int().nonnegative(),
      direct: z.number().int().nonnegative(),
    }),
  })
  .openapi('LikesSummary');

/** `PUT /v1/me/likes-filter` (D7F): at least one kind (CHECK). */
export const LikesFilterSchema = z
  .object({
    sort: LikesSortSchema,
    kinds: z.array(LikesKindSchema).min(1).max(LIKES_KINDS.length),
  })
  .strict()
  .openapi('LikesFilter');

// ---- Spotlight (member) ----

/** A Spotlight turn as its member sees it (MF6). */
export const SpotlightTurnSchema = z
  .object({
    id: z.uuid(),
    status: SpotlightStatusSchema,
    starts_at: z.iso.datetime(),
    ends_at: z.iso.datetime(),
    impressions: z.number().int().nonnegative(),
    likes_received: z.number().int().nonnegative(),
    somewhats_received: z.number().int().nonnegative(),
  })
  .openapi('SpotlightTurn');

/** `GET /v1/spotlight`: the live or next turn (null when none is planned) and the opt-out. */
export const SpotlightViewSchema = z
  .object({ turn: SpotlightTurnSchema.nullable(), opt_out: z.boolean() })
  .openapi('SpotlightView');

export const SpotlightOptOutSchema = z
  .object({ opt_out: z.boolean() })
  .strict()
  .openapi('SpotlightOptOut');

// ---- Status (D2) ----

/** The status note: at most 40 characters (CHECK) and the contact-detail filter (rule 24). */
export const STATUS_NOTE_MAX = 40;

export const MemberStatusSchema = z
  .object({
    presence: PresenceSchema,
    note: boundedText({ min: 1, max: STATUS_NOTE_MAX }).nullable().optional(),
  })
  .strict()
  .openapi('MemberStatus');

export const MemberStatusSavedSchema = z
  .object({ presence: PresenceSchema, note: z.string().nullable() })
  .openapi('MemberStatusSaved');

// ---- Matches ----

/** `GET /v1/matches/{id}` (D5, MF1): the match and the other member's card. */
export const MatchViewSchema = z
  .object({
    id: z.uuid(),
    kind: MatchKindSchema,
    status: MatchStatusSchema,
    intro_session_id: z.uuid().nullable(),
    intro_expires_at: z.iso.datetime(),
    created_at: z.iso.datetime(),
    other: SpecCardSchema,
  })
  .openapi('MatchView');

// ---- Realtime (§4.2, [TR §8.3]) ----

/**
 * `match.created` and `maybe.created`: server to client on `ch:user:{user_id}`, to both members
 * (the reaction response already carries the match for the member who completed it; the event is
 * for the other member and for other devices). The payload is the match's ids and deadline; the
 * client reads the card with `GET /v1/matches/{id}`. No source lists the payload's fields:
 * P-0425 gap.
 */
export const MATCH_CREATED_EVENT = 'match.created';
export const MAYBE_CREATED_EVENT = 'maybe.created';

const matchEventData = <K extends (typeof MATCH_KINDS)[number]>(kind: K) =>
  z.strictObject({
    match_id: z.uuid(),
    kind: z.literal(kind),
    intro_session_id: z.uuid().nullable(),
    intro_expires_at: z.iso.datetime(),
  });

export const MatchCreatedDataSchema = matchEventData('match');
export type MatchCreatedData = z.infer<typeof MatchCreatedDataSchema>;
export const MaybeCreatedDataSchema = matchEventData('maybe');
export type MaybeCreatedData = z.infer<typeof MaybeCreatedDataSchema>;

// ---- Admin Spotlight (A24): registered by MOD-07-API-08, not before ----

export const AdminSpotlightQuerySchema = z.object({
  /** The rotation week's Monday. */
  week: CalendarDateSchema,
  city_id: z.coerce.number().pipe(CityIdSchema),
});

export const AdminSpotlightTurnSchema = z
  .object({
    id: z.uuid(),
    user_id: z.uuid(),
    city_id: CityIdSchema.nullable(),
    week_start: CalendarDateSchema,
    turn_no: z.number().int().min(1).max(3),
    position: z.number().int().nonnegative().nullable(),
    is_priority: z.boolean(),
    starts_at: z.iso.datetime(),
    ends_at: z.iso.datetime(),
    status: SpotlightStatusSchema,
    impressions: z.number().int().nonnegative(),
    likes_received: z.number().int().nonnegative(),
    /**
     * The member, as other admin lists show one (P-0787, GAP-MOD07-16 (b)): the nickname, null
     * once the account is deleted; and the main photo signed for the console (audience `admin`,
     * at most 5 minutes), both null when there is no shown, approved main photo or no storage.
     */
    nickname: z.string().nullable(),
    photo: z.object({
      url: z.url().nullable(),
      url_expires_at: z.iso.datetime().nullable(),
    }),
  })
  .openapi('AdminSpotlightTurn');

export const AdminSpotlightListSchema = z
  .object({ items: z.array(AdminSpotlightTurnSchema) })
  .openapi('AdminSpotlightList');

export const AdminSpotlightActionSchema = z
  .object({ reason: AdminReasonSchema })
  .strict()
  .openapi('AdminSpotlightAction');

/**
 * One person on H5's hidden list (`GET /v1/me/hidden`, P-0752, TRX-529): the counterpart of
 * `DELETE /v1/me/hidden/{userId}`. Nickname and photo are null when the member is no longer shown
 * to the viewer (deleted, blocked either way, or their profile hidden); the row stays so it can be
 * shown again, as the blocked list keeps a member deleted since.
 */
export const HiddenMemberSchema = z
  .object({
    user_id: z.uuid(),
    nickname: z.string().nullable(),
    /** A signed GET of the main photo's processed rendition; null when there is none. */
    photo_url: z.string().nullable(),
    photo_url_expires_at: z.iso.datetime().nullable(),
    hidden_at: z.iso.datetime(),
  })
  .openapi('HiddenMember');
export const HiddenMemberPageSchema = cursorPage(HiddenMemberSchema).openapi('HiddenMemberPage');
