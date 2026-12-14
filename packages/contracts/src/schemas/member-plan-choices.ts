import { z } from '@hono/zod-openapi';
import { MEMBER_ROLE_VALUES } from './catalogues';
import { IdSchema, IsoCountrySchema, TimestampSchema } from './primitives';

// MOD-10-API-07 (P-0514; TRX-301; MOD-10 plan §4.1, §4.3 rules 10, 11 and 21): the member's lapse
// choices (BL6), international countries (GD2) and cross-border safety briefing (GD3).

/** At most this many ids in one lapse-choices write (the largest media cap is 30, Gold's 20 + 10). */
export const LAPSE_KEPT_MEDIA_MAX = 30;
/** At most this many conversations in one write; the cap itself comes from the new role. */
export const LAPSE_KEPT_CONVERSATIONS_MAX = 200;
/** GD2's own ceiling (rule 21); the role's `discovery.international_countries` applies too. */
export const INTERNATIONAL_COUNTRIES_MAX = 5;
/** GD3 shows four cards; all four are viewed before the confirm tick (rule 21). */
export const SAFETY_BRIEFING_CARDS = [1, 2, 3, 4] as const;

const distinct = <T>(values: readonly T[]) => new Set(values).size === values.length;

export const LapseChoicesPutSchema = z
  .object({
    kept_media_ids: z
      .array(IdSchema)
      .max(LAPSE_KEPT_MEDIA_MAX)
      .refine(distinct, { message: 'each medium once' })
      .openapi({ description: 'Photos and clips to keep; the main photo must be among them.' }),
    kept_conversation_ids: z
      .array(IdSchema)
      .max(LAPSE_KEPT_CONVERSATIONS_MAX)
      .refine(distinct, { message: 'each conversation once' })
      .openapi({ description: 'Open conversations to keep; the rest become read-only.' }),
  })
  .strict()
  .openapi('LapseChoicesPut');

export const LapseChoicesSchema = z
  .object({
    subscription_id: IdSchema,
    to_role: z.enum(MEMBER_ROLE_VALUES),
    kept_media_ids: z.array(IdSchema),
    kept_conversation_ids: z.array(IdSchema),
    hide_until: TimestampSchema,
    saved_at: TimestampSchema,
  })
  .openapi('LapseChoices');

export const InternationalPutSchema = z
  .object({
    countries: z
      .array(IsoCountrySchema)
      .max(INTERNATIONAL_COUNTRIES_MAX)
      .refine(distinct, { message: 'each country once' })
      .openapi({ description: 'In the order shown; an empty list clears them.' }),
  })
  .strict()
  .openapi('InternationalPut');

export const InternationalSchema = z
  .object({ countries: z.array(IsoCountrySchema) })
  .openapi('International');

export const SafetyBriefingAckPutSchema = z
  .object({
    cards_viewed: z
      .array(z.number().int().min(1).max(SAFETY_BRIEFING_CARDS.length))
      .min(1)
      .max(SAFETY_BRIEFING_CARDS.length)
      .refine(distinct, { message: 'each card once' }),
    briefing_version: z
      .number()
      .int()
      .positive()
      .openapi({ description: 'The version shown (GAP-MOD10-45: its source is not set yet).' }),
  })
  .strict()
  .openapi('SafetyBriefingAckPut');

export const SafetyBriefingAckSchema = z
  .object({
    briefing_version: z.number().int().positive(),
    cards_viewed: z.array(z.number().int()),
    acknowledged_at: TimestampSchema,
    expires_at: TimestampSchema,
  })
  .openapi('SafetyBriefingAck');
