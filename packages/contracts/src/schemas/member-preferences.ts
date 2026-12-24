import { z } from '@hono/zod-openapi';
import { IntentionSchema, InterestSchema } from './member-onboarding';

// MOD-04-API-02 (P-0385; MOD-04 plan §4.1, §4.3 rules 4–5; TRX-068, TRX-202, GAP-MOD04-09): the
// member's own answers (P1, P2, P4, GD2), partner preferences (P3) and the pool count behind
// P3's meter. Both writes replace what they name; neither takes `If-Match` ("natural (replace)").

const SetKey = z
  .string()
  .regex(/^[a-z_]{2,40}$/)
  .openapi({ description: 'An option set (`option_sets.key`).', example: 'smoking' });
const OptionKey = z
  .string()
  .regex(/^[a-z0-9_]{1,40}$/)
  .openapi({ description: 'An option of that set (`options.key`).', example: 'never' });
const LanguageCode = z
  .string()
  .regex(/^[a-z]{2,3}(-[a-z0-9]{2,8})?$/)
  .openapi({ example: 'yo' });

/** At most this many option sets in one write, and options per set. */
export const ANSWER_SETS_MAX = 30;
export const SET_OPTIONS_MAX = 20;

export const AnswersPutSchema = z
  .object({
    answers: z
      .record(SetKey, z.array(OptionKey).max(SET_OPTIONS_MAX))
      .refine((value) => Object.keys(value).length >= 1, { message: 'name at least one set' })
      .refine((value) => Object.keys(value).length <= ANSWER_SETS_MAX, {
        message: `at most ${ANSWER_SETS_MAX} sets`,
      })
      .openapi({
        description:
          'Each named set is replaced by these options; an empty list clears it. Sets not named ' +
          'are kept. A set takes one option unless it is multi-select (then up to its ' +
          '`max_select`); "prefer not to say" is always accepted (rule 5). Faith and genotype ' +
          'need their consent (403 `consent_missing`, rule 4). A premium-only set is accepted ' +
          'from a verified member and used only while `profile.premium_sections` is held ' +
          '(TRX-068).',
      }),
  })
  .strict()
  .openapi('AnswersPut');

export const AnswersSchema = z
  .object({
    answers: z.record(SetKey, z.array(OptionKey)).openapi({
      description:
        'The member’s own answers, every set they have answered. Sensitive sets are returned to ' +
        'the member only, never to another member or the console (rule 4).',
    }),
    profile_strength: z.number().int().min(0).max(100),
  })
  .openapi('Answers');

export const PREFERENCE_LANGUAGES_MAX = 34;

export const PreferencesSchema = z
  .object({
    show_me: InterestSchema,
    age_min: z.number().int().min(18).max(99),
    age_max: z.number().int().min(18).max(99),
    max_distance_km: z.number().int().min(1).max(500),
    intentions: z.array(IntentionSchema).min(1).max(5),
    verified_only: z.boolean(),
    active_this_week: z.boolean(),
    include_international: z.boolean().openapi({
      description: 'Gold (`discovery.international`); stored from a verified member (TRX-068).',
    }),
    open_to_long_distance: z.boolean(),
    open_to_relocating: z.boolean(),
    open_when_travelling: z.boolean(),
    options: z
      .record(SetKey, z.array(OptionKey).max(SET_OPTIONS_MAX))
      .refine((value) => Object.keys(value).length <= ANSWER_SETS_MAX, {
        message: `at most ${ANSWER_SETS_MAX} sets`,
      })
      .openapi({
        description: 'The options the member is open to, per set that can be a deal-breaker.',
      }),
    dealbreakers: z
      .array(SetKey)
      .max(ANSWER_SETS_MAX)
      .openapi({
        description:
          'Sets that must match (Premium, `profile.premium_sections`; stored from a verified ' +
          'member, TRX-068). Each needs options in `options`.',
      }),
    languages: z.array(LanguageCode).max(PREFERENCE_LANGUAGES_MAX),
  })
  .strict()
  .refine((value) => value.age_min <= value.age_max, {
    message: 'age_min is at most age_max',
    path: ['age_min'],
  })
  .openapi('Preferences');

/** The count stops here (GAP-MOD04-09): beyond it, `more` is true. */
export const DISCOVERY_COUNT_CAP = 999;

/**
 * The privacy floor of the pool count (GAP-MOD07-44, P-0731; coordinator, 20 Dec 2026): a pool of
 * 1 to 4 is answered `{count: 0, few: true}`, never its size. A count is a probe: narrow filters
 * (an exact age, 1 km, verified only) that answer 1 tell a member that someone with those traits
 * is near, and a draft count makes such probes cheap. Below this many matches the number is
 * withheld on both counts, saved and draft, so neither can be used to get round the other.
 */
export const DISCOVERY_COUNT_FLOOR = 5;

/**
 * Above the floor, both counts round down to a multiple of this (5, 10, 15 … 995; beyond 999 the
 * cap answers 999 with `more`), coordinator 20 Dec 2026, from the review of #708: two drafts that
 * differ by one filter, both at or above the floor, would otherwise tell their exact difference,
 * and a difference of 1 or 2 is as telling as a small pool. Rounded, one candidate more or fewer
 * rarely changes the answer.
 */
export const DISCOVERY_COUNT_STEP = 5;

export const DiscoveryCountSchema = z
  .object({
    count: z
      .number()
      .int()
      .min(0)
      .max(DISCOVERY_COUNT_CAP)
      .openapi({
        description:
          `A multiple of ${DISCOVERY_COUNT_STEP} rounded down from ${DISCOVERY_COUNT_FLOOR} up, ` +
          `or ${DISCOVERY_COUNT_CAP} with \`more\`; 0 for none and below the floor.`,
      }),
    more: z.boolean().openapi({
      description: `True when more than ${DISCOVERY_COUNT_CAP} members match (GAP-MOD04-09).`,
    }),
    few: z.boolean().openapi({
      description:
        `True when 1 to ${DISCOVERY_COUNT_FLOOR - 1} members match: \`count\` is then 0, never ` +
        'the number (the privacy floor, GAP-MOD07-44). False for a real zero.',
    }),
    dealbreakers_applied: z
      .literal(false)
      .optional()
      .openapi({
        description:
          'Only on a draft count whose draft names deal-breakers: always false, as a draft is ' +
          'counted before deal-breakers (GAP-MOD07-45). Absent otherwise; the saved count applies ' +
          'the saved deal-breakers while `profile.premium_sections` is held.',
      }),
  })
  .openapi('DiscoveryCount');

/**
 * One preference section P3 asks about (`GET /v1/me/preference-sets`, P-0779, GAP-MOD04-49): an
 * option set with `in_preferences`. Its options are read with `GET /v1/options/option-set.<key>`.
 * A set that needs a consent (faith, genotype) is listed only to a member whose latest record of
 * that consent is a grant, so it never reaches a member who has not consented (rule 4).
 */
export const PreferenceSetSchema = z
  .object({
    key: SetKey,
    label_key: z.string(),
    question_key: z.string().nullable(),
    multi_select: z.boolean(),
    max_select: z.number().int().nullable(),
    /** A deal-breaker switch is offered (Premium, `profile.premium_sections`). */
    can_be_dealbreaker: z.boolean(),
    /** Asked of verified members only while in the Premium flow (TRX-068). */
    premium_only: z.boolean(),
  })
  .openapi('PreferenceSet');
export const PreferenceSetsSchema = z
  .object({ items: z.array(PreferenceSetSchema) })
  .openapi('PreferenceSets');

/** One profile section, as `GET /v1/me/profile-sets` lists it (P-0925, GAP-MOD04-53). */
export const ProfileSetSchema = PreferenceSetSchema.omit({ can_be_dealbreaker: true }).openapi(
  'ProfileSet',
);
export const ProfileSetsSchema = z
  .object({ items: z.array(ProfileSetSchema) })
  .openapi('ProfileSets');
