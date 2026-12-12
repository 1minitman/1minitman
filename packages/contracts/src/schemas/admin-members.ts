import { z } from '@hono/zod-openapi';
import { AdminReasonSchema } from './admin';

/*
 * Member administration on the admin surface (MOD-05; plan §4.1, §4.3 rules 3 and 7, [ADM §1.3],
 * [ADM A10]). MOD-05-API-01: the PII reveal. Email, phone, birth date and real name are masked in
 * every other answer; this one returns the named fields unmasked to a holder of `users.pii.read`,
 * with a reason and step-up, and the audit row names the fields, never their values.
 */

/**
 * The fields a reveal may name (rule 3): `users.email`, the member's phone (`phone_numbers.e164`),
 * `profiles.birth_date`, `users.first_name`, `users.last_name`. Row-level reveals (device IP,
 * consent IP and user agent) join this endpoint with MOD-05-API-03.
 */
export const MEMBER_REVEAL_FIELDS = [
  'email',
  'phone',
  'birth_date',
  'first_name',
  'last_name',
] as const;
export type MemberRevealField = (typeof MEMBER_REVEAL_FIELDS)[number];

/** `POST /members/{id}/pii/reveal`: one or more fields, each once, and the reason (rule 5). */
export const MemberRevealRequestSchema = z
  .object({
    fields: z
      .array(z.enum(MEMBER_REVEAL_FIELDS))
      .min(1)
      .refine((list) => new Set(list).size === list.length, 'Each field once'),
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('MemberRevealRequest');
export type MemberRevealRequest = z.infer<typeof MemberRevealRequestSchema>;

/**
 * The named fields, unmasked; a field the member has no value for is null. `reveal_until` is when
 * the console masks them again: now + `admin.pii_reveal_seconds` (GAP-MOD05-05). Served with
 * `Cache-Control: no-store`.
 */
export const MemberRevealSchema = z
  .object({
    member_id: z.uuid(),
    /** Exactly the fields asked for. */
    fields: z
      .object({
        email: z.string().nullable(),
        phone: z.string().nullable(),
        birth_date: z.string().nullable(),
        first_name: z.string().nullable(),
        last_name: z.string().nullable(),
      })
      .partial(),
    reveal_until: z.iso.datetime({ offset: true }),
  })
  .openapi('MemberReveal');
export type MemberReveal = z.infer<typeof MemberRevealSchema>;
