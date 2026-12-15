import { z } from 'zod';
import { AppLocaleSchema } from './primitives';
import { PublicFormEnvelopeSchema } from './public-forms';

// The website newsletter (MOD-11-API-07, P-0559; TRX-344; [WEB W36]; MOD-11 plan §4.1 lines 230-231,
// rules 21 and 22; GAP-MOD11-06): sign-up through the public form pipeline, then confirm,
// preferences and unsubscribe by the token the e-mail carries. Double opt-in (STD-11 THR-74).

/** The topics `ck_newsletter_topics` allows [SQL]. */
export const NEWSLETTER_TOPICS = [
  'product_news',
  'city_launches',
  'safety_tips',
  'circle',
  'investor_updates',
] as const;
export const NewsletterTopicSchema = z.enum(NEWSLETTER_TOPICS).meta({ id: 'NewsletterTopic' });
export type NewsletterTopic = z.infer<typeof NewsletterTopicSchema>;

const Topics = z
  .array(NewsletterTopicSchema)
  .min(1)
  .max(NEWSLETTER_TOPICS.length)
  .refine((topics) => new Set(topics).size === topics.length, { message: 'Each topic once' });

export const NewsletterSignupRequestSchema = z
  .object({
    ...PublicFormEnvelopeSchema.shape,
    email: z.string().min(3).max(254),
    topics: Topics,
    locale: AppLocaleSchema,
    age_confirmed: z.literal(true).meta({ description: 'The 18+ tick; required.' }),
    consent_text_version: z.string().min(1).max(40).meta({
      description:
        'The version of the consent text the form showed. The API hashes the text itself; it never takes the text from the request.',
    }),
    source_page: z.string().max(200).optional(),
    campaign_code: z
      .string()
      .regex(/^[a-z0-9-]{1,40}$/)
      .optional(),
    src: z.enum(['web', 'qr', 'sms', 'email', 'social']).optional(),
  })
  .meta({ id: 'NewsletterSignupRequest' });

/** The same body for every address, subscribed or not (rule 21). */
export const NewsletterSubmittedSchema = z
  .object({ status: z.literal('submitted') })
  .meta({ id: 'NewsletterSubmitted' });

const Token = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const NewsletterConfirmRequestSchema = z
  .object({ token: Token.meta({ description: 'From the confirmation e-mail (W03).' }) })
  .meta({ id: 'NewsletterConfirmRequest' });

export const NewsletterPreferencesRequestSchema = z
  .object({
    token: Token.meta({ description: 'The manage token the confirmation answered.' }),
    topics: Topics.optional(),
    locale: AppLocaleSchema.optional(),
    consent_text_version: z.string().min(1).max(40).optional().meta({
      description:
        'Required when the topics subscribe an unsubscribed address again: the version of the consent text the page showed.',
    }),
  })
  .meta({ id: 'NewsletterPreferencesRequest' });

export const NewsletterUnsubscribeRequestSchema = z
  .object({ token: Token.meta({ description: 'The manage token.' }) })
  .meta({ id: 'NewsletterUnsubscribeRequest' });

export const NewsletterStateSchema = z
  .object({
    status: z.enum(['pending', 'confirmed', 'unsubscribed', 'bounced', 'complained']),
    topics: z.array(NewsletterTopicSchema),
    locale: AppLocaleSchema,
  })
  .meta({ id: 'NewsletterState' });

export const NewsletterConfirmedSchema = z
  .object({
    ...NewsletterStateSchema.shape,
    manage_token: z.string().meta({
      description:
        'For preferences and unsubscribe; good until the subscriber is deleted. Never shown again.',
    }),
  })
  .meta({ id: 'NewsletterConfirmed' });
