import { z } from '@hono/zod-openapi';
import { AdminReasonSchema } from './admin';
import { cursorPage, PageLimitSchema } from './pagination';
import { AppLocaleSchema, CursorSchema } from './primitives';

// Translations (MOD-02-API-08, [ADM A25], rules 19–22 of the MOD-02 plan; TRX-036, TRX-082,
// TRX-129). Field names follow `i18n_strings` and `i18n_publishes`.

/** `i18n_strings.status` [SQL]. */
export const I18N_STATUSES = ['draft', 'machine', 'reviewed', 'published'] as const;
export const I18nStatusSchema = z.enum(I18N_STATUSES);
export type I18nStatus = z.infer<typeof I18nStatusSchema>;

/** The `i18n_strings.key` check [SQL]: 2 to 160 of letters, digits, `_`, `.` and `-`. */
export const I18N_KEY_PATTERN = /^[a-zA-Z0-9_.-]{2,160}$/;
export const TranslationKeySchema = z
  .string()
  .regex(I18N_KEY_PATTERN, 'Expected a translation key');

/**
 * The published catalogue of one locale, as members and the website read it: the newest
 * publish's snapshot, byte for byte (TRX-082). `version` 0 means nothing has been published yet
 * and `strings` holds the rows seeded as `published`. Clients overlay it on the bundled
 * `packages/i18n` catalogue and fall back to English for a key it lacks (rule 20).
 */
export const I18nCatalogueSchema = z
  .object({
    locale: AppLocaleSchema,
    version: z.number().int().nonnegative(),
    strings: z.record(z.string(), z.string()),
  })
  .openapi('I18nCatalogue');
export type I18nCatalogue = z.infer<typeof I18nCatalogueSchema>;

export const I18nLocaleParamsSchema = z.object({ locale: AppLocaleSchema });

/** One `i18n_strings` row as A25 shows it. */
export const AdminI18nStringSchema = z
  .object({
    key: TranslationKeySchema,
    locale: AppLocaleSchema,
    value: z.string(),
    description: z.string().nullable(),
    is_icu: z.boolean(),
    status: I18nStatusSchema,
    max_length: z.number().int().positive().nullable(),
    updated_by: z.uuid().nullable(),
    updated_at: z.iso.datetime(),
    reviewed_by: z.uuid().nullable(),
    reviewed_at: z.iso.datetime().nullable(),
  })
  .openapi('AdminI18nString');

/**
 * `GET /i18n`: by key, then locale. `key_prefix` is the "Used by" filter (rule 21); `key` is one
 * key exactly, for a translation's own page (A25e) and a catalogue item's labels (A24e), with no
 * spill to longer keys that start the same (MOD-02-API-followup-i18n-exact-key); the two are not
 * sent together. `missing` lists the English rows whose key has no row in that locale yet (A25
 * "missing locale").
 */
export const AdminI18nListQuerySchema = z
  .object({
    limit: PageLimitSchema,
    cursor: CursorSchema.optional(),
    key: TranslationKeySchema.optional(),
    key_prefix: z
      .string()
      .regex(/^[a-zA-Z0-9_.-]{1,160}$/)
      .optional(),
    locale: AppLocaleSchema.optional(),
    status: I18nStatusSchema.optional(),
    missing: z.enum(['pcm', 'fr']).optional(),
  })
  .refine((query) => query.key === undefined || query.key_prefix === undefined, {
    path: ['key'],
    message: 'Send key or key_prefix, not both',
  });

export const AdminI18nPageSchema = cursorPage(AdminI18nStringSchema).openapi('AdminI18nPage');

/**
 * P-1273 (TRX-1047): `GET /i18n/pending`, per locale how many keys a publish would change now:
 * reviewed rows to apply, published rows the live snapshot lacks (all of them before a locale's
 * first publish, as after a fresh import), retired keys to drop. 0: nothing to publish. Null: the
 * live snapshot cannot be read, so the count is unknown.
 */
export const AdminI18nPendingSchema = z
  .object({
    en: z.number().int().min(0).nullable(),
    pcm: z.number().int().min(0).nullable(),
    fr: z.number().int().min(0).nullable(),
  })
  .openapi('AdminI18nPending');

export const AdminI18nStringParamsSchema = z.object({
  key: TranslationKeySchema,
  locale: AppLocaleSchema,
});

/**
 * `PUT /i18n/{key}/{locale}`: creates or replaces the working copy. An ICU syntax error or a
 * value over `max_length` is a 422 on `value` (rule 20). The row returns to `draft`.
 * `description`, `max_length` and `is_icu` keep their stored values when left out.
 */
export const AdminI18nSaveSchema = z
  .object({
    value: z.string().min(1),
    description: z.string().max(2000).nullable().optional(),
    max_length: z.number().int().min(1).max(32767).nullable().optional(),
    is_icu: z.boolean().optional(),
    reason: AdminReasonSchema,
  })
  .openapi('AdminI18nSave');

/** `POST /i18n/{key}/{locale}/review` and `POST /i18n/publish` carry the reason only. */
export const AdminI18nReviewSchema = z
  .object({ reason: AdminReasonSchema })
  .openapi('AdminI18nReview');

export const AdminI18nPublishSchema = z
  .object({
    locale: AppLocaleSchema,
    reason: AdminReasonSchema,
    /** P-1095: confirms a publish that drops more than 50 retired keys at once. */
    allow_mass_drop: z.boolean().optional(),
  })
  .openapi('AdminI18nPublish');

/** One `i18n_publishes` row: the version made live and its snapshot's size and hash. */
export const AdminI18nPublishResultSchema = z
  .object({
    locale: AppLocaleSchema,
    version: z.number().int().positive(),
    strings_count: z.number().int().nonnegative(),
    changed: z.number().int().positive(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    published_at: z.iso.datetime(),
  })
  .openapi('AdminI18nPublishResult');
