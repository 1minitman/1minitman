import { z } from 'zod';

// The public form pipeline (MOD-14-API-05, P-0554; TRX-339; MOD-14 plan rule 13, §4.4 "the public
// form envelope"): the per-form token a website form asks for before it is sent, and the fields
// every form body carries. GAP-MOD14-27 (the token), ruled by api-coordinator on 15 Dec 2026.

/**
 * The website forms that run the pipeline: `contact` and `safety_report` (MOD-14 plan §6,
 * `form_embed.form_key`), `newsletter` (MOD-11-API-07, [WEB W36]) and `waitlist` (MOD-15-API-08,
 * [WEB W25]). Later forms add their key.
 */
export const PUBLIC_FORM_KEYS = [
  'contact',
  'safety_report',
  'newsletter',
  'waitlist',
  // MOD-15-API-09 (P-0859): a job application and its CV upload ([WEB W30]).
  'careers_apply',
  // MOD-15-API-09 part b (P-0913): the investor enquiry ([WEB §5.5]) and story share ([WEB W27]).
  'investor_contact',
  'story_submission',
] as const;
export const PublicFormKeySchema = z
  .enum(PUBLIC_FORM_KEYS)
  .meta({ id: 'PublicFormKey', description: 'A website form that runs the public form pipeline.' });
export type PublicFormKey = z.infer<typeof PublicFormKeySchema>;

export const PublicFormTokenSchema = z
  .object({
    token: z.string().meta({
      description: 'Sent back as `form_token` with the form; good for one form only.',
    }),
    expires_at: z.iso.datetime().meta({
      description: 'After this the form answers 410 `expired`; ask for a new token.',
    }),
    not_before: z.iso.datetime().meta({
      description:
        'Sent sooner, the form answers 409 `cooldown` (`forms.min_submit_seconds` after issue).',
    }),
  })
  .meta({ id: 'PublicFormToken' });

/**
 * The fields every public form body carries, spread into each form's own schema
 * (`z.object({ ...PublicFormEnvelopeSchema.shape, … })`).
 */
export const PublicFormEnvelopeSchema = z.object({
  form_token: z.string().min(1).meta({
    description: 'From `GET /public/v1/forms/{form_key}/token`.',
  }),
  honeypot: z.string().optional().meta({
    description: 'A field people never see and leave empty. Filled, the form is not processed.',
  }),
});
