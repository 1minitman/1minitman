import { z } from '@hono/zod-openapi';
import { APP_LOCALES } from './primitives';

const Locale = z.enum(APP_LOCALES);

// Nickname, location, consents and the legal read (MOD-03-API-03c; MOD-03 plan §4.1; TRX-160;
// GAP-MOD03-55 to GAP-MOD03-61).

export const NicknameRequestSchema = z
  .object({
    nickname: z
      .string()
      .min(1)
      .max(40)
      .openapi({
        description:
          '2–20 characters after trimming; no contact details; not reserved or held by another ' +
          'member. Before C4 it waits in the onboarding draft (GAP-MOD03-53).',
        example: 'Ada',
      }),
  })
  .openapi('NicknameRequest');

const InviteCode = z
  .string()
  .min(1)
  .max(64)
  .nullable()
  .optional()
  .openapi({
    description:
      'Sign-up in a beta city while `markets.beta_requires_invite` is on (GAP-MOD03-57). Redeemed ' +
      'once; an unknown, used or expired code is 422 on `invite_code`.',
  });

export const LocationRequestSchema = z
  .discriminatedUnion('source', [
    z.object({
      source: z.literal('gps'),
      latitude: z.number().min(-90).max(90),
      longitude: z.number().min(-180).max(180),
      precise_ok: z.boolean().openapi({ description: 'The member allowed precise location.' }),
      invite_code: InviteCode,
    }),
    z.object({
      source: z.literal('city'),
      city_id: z.number().int().positive(),
      invite_code: InviteCode,
    }),
  ])
  .openapi('LocationRequest', {
    description:
      'C6 and OB3. The point is snapped to 0.01° (about 1 km) before it is stored ' +
      '(GAP-MOD03-55); a GPS point takes the nearest city within 50 km (GAP-MOD03-56).',
  });

export const LocationResponseSchema = z
  .object({
    city: z
      .object({
        id: z.number().int(),
        name: z.string(),
        country: z.string().length(2),
      })
      .nullable(),
    market_status: z.enum(['live', 'beta', 'waitlist']).nullable(),
  })
  .openapi('LocationResponse');

export const ConsentKindSchema = z
  .enum(['age_18', 'terms', 'privacy', 'guidelines', 'location'])
  .openapi('MemberConsentKind');

export const ConsentRequestSchema = z
  .object({
    kind: z
      .string()
      .min(1)
      .max(40)
      .openapi({
        description:
          '`age_18`, `terms`, `privacy`, `guidelines` (C5) or `location` (C6). Other kinds are ' +
          'recorded by their own modules: 422 `not_allowed`.',
      }),
    action: z.enum(['granted', 'withdrawn']).openapi({
      description: 'Only `location` may be withdrawn here.',
    }),
    document_id: z
      .string()
      .uuid()
      .nullable()
      .optional()
      .openapi({
        description:
          'The document shown, for `terms`, `privacy` and `guidelines`. `age_18` and `location` ' +
          'name none and take the current Terms and Privacy versions (GAP-MOD03-59, -61).',
      }),
    version: z.string().max(20).nullable().optional().openapi({
      description: 'The version shown; when it is no longer current, 422 `version_not_current`.',
    }),
    screen_code: z
      .string()
      .regex(/^[A-Z]{1,3}[0-9]{1,2}[a-z]?$/)
      .openapi({ example: 'C5' }),
    text_hash: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .nullable()
      .optional()
      .openapi({ description: 'Hex SHA-256 of the text the member saw.' }),
  })
  .openapi('ConsentRequest');

export const ConsentResponseSchema = z
  .object({ id: z.uuid(), kind: ConsentKindSchema, version: z.string() })
  .openapi('ConsentResponse');

export const LegalKindSchema = z
  .enum([
    'terms',
    'privacy',
    'guidelines',
    'biometric_notice',
    'cookies',
    'accessibility',
    'offer_terms',
    'refund_policy',
  ])
  .openapi('LegalKind');

export const LegalParamsSchema = z.object({
  kind: LegalKindSchema.openapi({ param: { name: 'kind', in: 'path' } }),
});

export const LegalQuerySchema = z.object({
  locale: Locale.optional().openapi({
    param: { name: 'locale', in: 'query' },
    description:
      'Defaults to `en`; a locale without the document falls back to `en` (GAP-MOD03-60).',
  }),
});

export const LegalDocumentSchema = z
  .object({
    id: z.uuid(),
    kind: LegalKindSchema,
    locale: Locale.openapi({ description: 'The locale actually served.' }),
    version: z.string(),
    title: z.string(),
    short_version_md: z.string(),
    body_md: z.string(),
    status: z.enum(['published', 'draft']).openapi({
      description: 'Always `published` in production; elsewhere the latest draft stands in.',
    }),
    published_at: z.iso.datetime({ offset: true }).nullable(),
    effective_at: z.iso.datetime({ offset: true }).nullable(),
  })
  .openapi('LegalDocument');
