import { z } from 'zod';
import { AppLocaleSchema, IsoCountrySchema } from './primitives';
import { PublicFormEnvelopeSchema } from './public-forms';

// The website waitlist (MOD-15-API-08, P-0620; TRX-427; MOD-15 plan §4.1, rule 18; [WEB W25],
// [WEB §5.3]; TRX-021): join through the public form pipeline, then confirm by the token the W01
// e-mail carries (double opt-in). E-mail only for now: the phone path (SMS code) is GAP-MOD15-23.
// No answer ever says whether an address is already on the list, and none gives a queue position.

export const WaitlistJoinRequestSchema = z
  .object({
    ...PublicFormEnvelopeSchema.shape,
    channel: z
      .literal('email')
      .default('email')
      .meta({ description: 'E-mail only; the phone path is not built (GAP-MOD15-23): 422.' }),
    email: z.string().min(3).max(254),
    city_id: z.number().int().positive().optional(),
    city_text: z.string().trim().min(1).max(60).optional(),
    country: IsoCountrySchema,
    locale: AppLocaleSchema,
    age_confirmed: z.literal(true).meta({ description: 'The 18+ tick; required.' }),
    consent_text_version: z.string().min(1).max(40).meta({
      description:
        'The version of the consent text the form showed; the API reads the text itself, never from the request.',
    }),
    marketing_opt_in: z.boolean().default(false),
    source_page: z.string().max(200).optional(),
    campaign_code: z
      .string()
      .regex(/^[a-z0-9-]{1,40}$/)
      .optional(),
    ref_code: z.string().max(40).optional(),
    src: z.enum(['web', 'qr', 'sms', 'email', 'social']).optional(),
  })
  .refine((body) => (body.city_id === undefined) !== (body.city_text === undefined), {
    message: 'Exactly one of city_id and city_text',
    path: ['city_id'],
  })
  .meta({ id: 'WaitlistJoinRequest' });

/**
 * `submitted` for every join, new or already on the list (rule 18: "a duplicate returns the same
 * message"); `city_live` when the city is already live (rule 18), where the site shows "Get the
 * app" (W07) instead. Nothing else is ever said.
 */
export const WaitlistJoinedSchema = z
  .object({
    status: z.enum(['submitted', 'city_live']).meta({
      description:
        '`submitted`: the join is recorded or was already (the same answer either way); `city_live`: the city is live, so nothing is stored and the site shows "Get the app".',
    }),
  })
  .meta({ id: 'WaitlistJoined' });

export const WaitlistConfirmRequestSchema = z
  .object({
    token: z
      .string()
      .regex(/^[A-Za-z0-9_-]{43}$/)
      .meta({ description: 'From the confirmation e-mail (W01).' }),
  })
  .meta({ id: 'WaitlistConfirmRequest' });

/** One answer for every token: confirmed now, before, or never issued. */
export const WaitlistConfirmedSchema = z
  .object({ status: z.literal('received') })
  .meta({ id: 'WaitlistConfirmed' });

export type WaitlistJoinRequest = z.infer<typeof WaitlistJoinRequestSchema>;

/**
 * The waitlist unsubscribe (P-1178; TRX-952; GAP-MOD15-24): the link in every waitlist e-mail but
 * W01 carries one token for one entry; posting it takes the address off the list. 32 random bytes,
 * base64url without padding; only its SHA-256 is stored.
 */
export const WaitlistUnsubscribeTokenSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43}$/)
  .meta({
    id: 'WaitlistUnsubscribeToken',
    description: 'The token from the unsubscribe link of a waitlist e-mail.',
  });

export const WaitlistUnsubscribeRequestSchema = z
  .object({ token: WaitlistUnsubscribeTokenSchema })
  .strict()
  .meta({ id: 'WaitlistUnsubscribeRequest' });

/** One answer for every token: unsubscribed now, before, expired or never issued. */
export const WaitlistUnsubscribedSchema = z
  .object({ status: z.literal('received') })
  .meta({ id: 'WaitlistUnsubscribed' });

export type WaitlistUnsubscribeRequest = z.infer<typeof WaitlistUnsubscribeRequestSchema>;
