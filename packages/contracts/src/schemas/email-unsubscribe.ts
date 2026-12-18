import { z } from 'zod';
import { NotificationCategoryKeySchema } from './notification-preferences';

// The member e-mail unsubscribe (MOD-11-API-followup-email-unsubscribe, P-0560; TRX-386;
// GAP-MOD11-06, settled by TRX-021; rulings of api-coordinator, 17 Dec 2026). A link in a member's
// e-mail carries one token for one category; the token is the only credential.

/** 32 random bytes, base64url without padding. Only its SHA-256 is stored. */
export const EmailUnsubscribeTokenSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43}$/)
  .meta({
    id: 'EmailUnsubscribeToken',
    description: 'The token from the unsubscribe link of a member e-mail.',
  });

export const EmailUnsubscribeRequestSchema = z
  .object({ token: EmailUnsubscribeTokenSchema })
  .strict()
  .meta({ id: 'EmailUnsubscribeRequest' });
export type EmailUnsubscribeRequest = z.infer<typeof EmailUnsubscribeRequestSchema>;

/** RFC 8058: the body a mail client posts to the `List-Unsubscribe` address on one click. */
export const EmailOneClickBodySchema = z
  .object({ 'List-Unsubscribe': z.literal('One-Click') })
  .meta({ id: 'EmailOneClickBody' });

export const EmailUnsubscribeStateSchema = z
  .object({
    category: NotificationCategoryKeySchema,
    email_enabled: z.boolean().meta({
      description: "Whether this category's e-mail reaches the member. False once unsubscribed.",
    }),
  })
  .meta({
    id: 'EmailUnsubscribeState',
    description:
      'The category of the link and its e-mail switch, nothing else. This route only switches off ' +
      'marketing and optional categories: transactional, billing, security and safety mail is ' +
      'never switched off by it and keeps arriving.',
  });
export type EmailUnsubscribeState = z.infer<typeof EmailUnsubscribeStateSchema>;
