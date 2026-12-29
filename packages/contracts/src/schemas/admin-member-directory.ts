import { z } from '@hono/zod-openapi';
import { AdminReasonSchema } from './admin';
import { cursorPage, directedListQuerySchema } from './pagination';

// The member directory on `/admin/v1` (MOD-05-API-02, P-0396; MOD-05 plan §3.1 A09, §4.1;
// TRX-026, TRX-211; GAP-MOD05-08). No contact details in any row or export (rule 3).

const STATUSES = [
  'onboarding',
  'active',
  'restricted',
  'suspended',
  'banned',
  'deletion_pending',
  'deleted',
] as const;
const ROLES = ['BASIC', 'PENDING_REVIEW', 'ACTIVE', 'CLASSIC', 'SUPER'] as const;
const PLANS = ['free', 'premium', 'gold'] as const;
const SIGNUP_PATHS = ['email', 'google', 'apple'] as const;
const GENDERS = ['man', 'woman'] as const;
const INTENTIONS = [
  'long_term',
  'long_open_short',
  'short_term',
  'friends',
  'figuring_out',
] as const;
const RESTRICTIONS = ['restricted', 'suspended', 'banned'] as const;

/** `a,b,c` in the query string, each one of `values`. */
const anyOf = <const V extends readonly [string, ...string[]]>(values: V, example: string) =>
  z
    .string()
    .transform((text) => text.split(',').map((part) => part.trim()))
    .pipe(z.array(z.enum(values)).min(1).max(values.length))
    .optional()
    .openapi({ description: `Any of: ${values.join(', ')} (comma-separated).`, example });

const yesNo = z
  .enum(['true', 'false'])
  .transform((value) => value === 'true')
  .optional();

const instant = z.iso.datetime({ offset: true }).optional();

export const MemberDirectoryQuerySchema = z
  .object({
    // P-1207 (GAP-MOD05-16): last active and nickname too; never-active members and members
    // with no nickname come last either way, and nickname compares case-blind.
    ...directedListQuerySchema(
      [
        'created_at:desc',
        'created_at:asc',
        'last_active_at:desc',
        'last_active_at:asc',
        'nickname:asc',
        'nickname:desc',
      ],
      'created_at:desc',
    ).shape,
    q: z.string().trim().min(1).max(254).optional().openapi({
      description:
        'The last 8 characters of a member id, or the start of a nickname. An e-mail or phone (anything with an "@" or a leading "+", or nine digits in a row) is refused here with 422: it is searched with `POST /admin/v1/members/search`, so it never sits in a URL (GAP-MOD05-18).',
    }),
    status: anyOf(STATUSES, 'active,restricted'),
    role: anyOf(ROLES, 'ACTIVE'),
    plan: anyOf(PLANS, 'premium,gold'),
    verified: yesNo,
    country: z
      .string()
      .transform((text) => text.split(',').map((part) => part.trim().toUpperCase()))
      .pipe(
        z
          .array(z.string().regex(/^[A-Z]{2}$/))
          .min(1)
          .max(50),
      )
      .optional()
      .openapi({ description: 'ISO 3166-1 alpha-2 codes, comma-separated.', example: 'NG,GH' }),
    city: z
      .string()
      .transform((text) => text.split(',').map((part) => Number(part.trim())))
      .pipe(z.array(z.number().int().positive()).min(1).max(50))
      .optional()
      .openapi({ description: 'City ids, comma-separated.', example: '12,40' }),
    signup_path: anyOf(SIGNUP_PATHS, 'google,apple'),
    onboarding_step: z
      .string()
      .transform((text) => text.split(',').map((part) => Number(part.trim())))
      .pipe(z.array(z.number().int().min(1).max(10)).min(1).max(10))
      .optional()
      .openapi({ description: 'Steps 1–10, comma-separated.', example: '3,4' }),
    signed_up_from: instant,
    signed_up_to: instant,
    last_active_from: instant,
    last_active_to: instant,
    restriction: anyOf(RESTRICTIONS, 'suspended,banned'),
    open_reports: yesNo,
    deletion_pending: yesNo,
    gender: anyOf(GENDERS, 'woman'),
    intention: anyOf(INTENTIONS, 'long_term'),
  })
  .openapi('MemberDirectoryQuery');

/** The directory's filters, sort and page for an identifier search: everything but `q`. */
export const MemberSearchQuerySchema = MemberDirectoryQuerySchema.omit({ q: true }).openapi(
  'MemberSearchQuery',
);
export type MemberSearchQuery = z.output<typeof MemberSearchQuerySchema>;

export const MemberSearchRequestSchema = z
  .object({
    q: z.string().trim().min(1).max(254).openapi({
      description:
        'An e-mail or phone: anything with an "@" or a leading "+", or nine digits in a row. A full one is matched exactly and audited masked as `member.search.identifier` (rule 4); part of one matches no member. Anything else is 422: nicknames and ids are searched with `GET /admin/v1/members?q=`.',
      example: 'member@example.test',
    }),
  })
  .strict()
  .openapi('MemberSearchRequest');

export const MemberDirectoryRowSchema = z
  .object({
    id: z.uuid(),
    id_last8: z.string().length(8),
    nickname: z.string().nullable(),
    age: z.number().int().nullable().openapi({ description: 'Whole years; never the birth date.' }),
    has_photo: z.boolean(),
    tier: z.enum(ROLES),
    plan: z.enum(PLANS),
    status: z.enum(STATUSES),
    verified: z.boolean(),
    country: z.string().nullable(),
    city: z.string().nullable(),
    signed_up_at: z.iso.datetime(),
    last_active_at: z.iso.datetime().nullable(),
    onboarding_step: z.number().int().min(1).max(10),
    restrictions: z.array(z.enum(RESTRICTIONS)),
    open_reports: z.boolean(),
    erased_at: z.iso.datetime().nullable().openapi({ description: '"Erased on …" rows (A09).' }),
  })
  .openapi('MemberDirectoryRow');

export const MemberDirectoryPageSchema =
  cursorPage(MemberDirectoryRowSchema).openapi('MemberDirectoryPage');

/** The most members one export may select: `admin.bulk_action_max`'s ceiling (migration 0055). */
export const MEMBER_EXPORT_MAX = 50;

export const MemberExportRequestSchema = z
  .object({
    member_ids: z
      .array(z.uuid())
      .min(1)
      .max(MEMBER_EXPORT_MAX)
      .refine((ids) => new Set(ids).size === ids.length, { message: 'each member once' })
      .openapi({
        description:
          'The selected members, at most `admin.bulk_action_max` (GAP-MOD05-08: selected members only, never a filter).',
      }),
    reason: AdminReasonSchema,
    approver_id: z.uuid().optional().openapi({
      description: 'An admin to ask; any holder of `users.export` may decide when absent.',
    }),
  })
  .strict()
  .openapi('MemberExportRequest');
