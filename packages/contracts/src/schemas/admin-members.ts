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
 * consent IP and user agent) are below (MOD-05-API-03a).
 */
export const MEMBER_REVEAL_FIELDS = [
  'email',
  'phone',
  'birth_date',
  'first_name',
  'last_name',
] as const;
export type MemberRevealField = (typeof MEMBER_REVEAL_FIELDS)[number];

/** Each field once. */
const fieldList = <const F extends readonly [string, ...string[]]>(fields: F) =>
  z
    .array(z.enum(fields))
    .min(1)
    .refine((list) => new Set(list).size === list.length, 'Each field once');

/**
 * Row-level reveals (MOD-05-API-03a, rule 3): a device's `last_ip`, a consent record's `ip` and
 * `user_agent`. The row must belong to the member.
 */
export const DEVICE_REVEAL_FIELDS = ['last_ip'] as const;
export const CONSENT_REVEAL_FIELDS = ['ip', 'user_agent'] as const;
export type DeviceRevealField = (typeof DEVICE_REVEAL_FIELDS)[number];
export type ConsentRevealField = (typeof CONSENT_REVEAL_FIELDS)[number];

/** The member's own fields (MOD-05-API-01). */
export const MemberFieldRevealRequestSchema = z
  .object({ fields: fieldList(MEMBER_REVEAL_FIELDS), reason: AdminReasonSchema })
  .strict();

/** One device of the member (`devices.id`): its last address. */
export const DeviceRevealRequestSchema = z
  .object({
    target: z.object({ device_id: z.uuid() }).strict(),
    fields: fieldList(DEVICE_REVEAL_FIELDS),
    reason: AdminReasonSchema,
  })
  .strict();

/** One consent record of the member (`consent_records.id`): its address and user agent. */
export const ConsentRevealRequestSchema = z
  .object({
    target: z.object({ consent_id: z.uuid() }).strict(),
    fields: fieldList(CONSENT_REVEAL_FIELDS),
    reason: AdminReasonSchema,
  })
  .strict();

/**
 * `POST /members/{id}/pii/reveal`: one or more fields, each once, and the reason (rule 5). With
 * no `target` the fields are the member's own (MOD-05-API-01); with `{device_id}` or
 * `{consent_id}` they are that row's (MOD-05-API-03a).
 */
export const MemberRevealRequestSchema = z
  .union([MemberFieldRevealRequestSchema, DeviceRevealRequestSchema, ConsentRevealRequestSchema])
  .openapi('MemberRevealRequest');
export type MemberRevealRequest = z.infer<typeof MemberRevealRequestSchema>;
export type RowRevealRequest =
  z.infer<typeof DeviceRevealRequestSchema> | z.infer<typeof ConsentRevealRequestSchema>;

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
        last_ip: z.string().nullable(),
        ip: z.string().nullable(),
        user_agent: z.string().nullable(),
      })
      .partial(),
    /** The row a row-level reveal named; absent for the member's own fields. */
    target: z
      .union([
        z.object({ device_id: z.uuid() }).strict(),
        z.object({ consent_id: z.uuid() }).strict(),
      ])
      .optional(),
    reveal_until: z.iso.datetime({ offset: true }),
  })
  .openapi('MemberReveal');
export type MemberReveal = z.infer<typeof MemberRevealSchema>;
