import { z } from '@hono/zod-openapi';
import { AdminReasonSchema } from './admin';
import { LegalKindSchema } from './member-setup';
import { cursorPage, listQuerySchema } from './pagination';
import { AppLocaleSchema } from './primitives';
import { boundedText } from './text';

/*
 * A30 legal authoring (MOD-16-API-01; MOD-16 plan §4.1 admin table, rules 1–9 and 23; [ADM A30];
 * TRX-360). One `legal_documents` row per kind, version and locale (TRX-063). A draft is created
 * and edited under `content.manage`; publishing is an approval request under `legal.publish`
 * (step-up through the permission's `requires_reauth`), executed when a second admin approves.
 */

/** `ck_legal_short` [SQL], [OD-36]: the short version is at most 600 characters (rule 2). */
export const LEGAL_SHORT_MAX = 600;
/** `ck_legal_reaccept` [SQL], [TR §16.2]: re-acceptance starts at least 14 days after publish. */
export const LEGAL_REACCEPT_MIN_DAYS = 14;
/** `legal_documents.change_summary` CHECK [SQL]: at most 1,000 characters. */
export const LEGAL_CHANGE_SUMMARY_MAX = 1000;
/** `legal_documents.version` CHECK [SQL]: two numbers, `1.0` (TRX-063). */
export const LEGAL_VERSION_PATTERN = /^[0-9]+\.[0-9]+$/;
/**
 * Kinds that cannot be published without `counsel_review_ref` (`ck_legal_counsel_ref` [SQL],
 * [OD-10]; rule 4).
 */
export const LEGAL_COUNSEL_KINDS = [
  'terms',
  'privacy',
  'guidelines',
  'biometric_notice',
  'offer_terms',
] as const;
/**
 * Provisional caps where the schema has none (GAP-MOD16-15): a title, a body and a counsel
 * reference.
 */
export const LEGAL_TITLE_MAX = 200;
export const LEGAL_BODY_MAX = 100_000;
export const LEGAL_COUNSEL_REF_MAX = 200;

/** `content_status_t` [SQL]. A legal row goes draft → published in one approved step. */
export const CONTENT_STATUSES = [
  'draft',
  'in_review',
  'approved',
  'scheduled',
  'published',
  'archived',
] as const;

export const LegalVersionSchema = z
  .string()
  .max(20)
  .regex(LEGAL_VERSION_PATTERN, 'Expected two numbers such as 1.0')
  .openapi({ example: '1.0' });

export const AdminLegalDocumentSchema = z
  .object({
    id: z.uuid(),
    kind: LegalKindSchema,
    locale: AppLocaleSchema,
    version: z.string(),
    title: z.string(),
    short_version_md: z.string(),
    body_md: z.string(),
    is_material_change: z.boolean(),
    status: z.enum(CONTENT_STATUSES),
    published_at: z.iso.datetime({ offset: true }).nullable(),
    effective_at: z.iso.datetime({ offset: true }).nullable(),
    reaccept_from: z.iso.datetime({ offset: true }).nullable(),
    approved_by: z.uuid().nullable(),
    approved_at: z.iso.datetime({ offset: true }).nullable(),
    published_by: z.uuid().nullable(),
    change_summary: z.string().nullable(),
    counsel_review_ref: z.string().nullable(),
    fallback_to_en: z.boolean(),
    native_reviewed_by: z.uuid().nullable(),
    native_reviewed_at: z.iso.datetime({ offset: true }).nullable(),
    updated_by: z.uuid().nullable(),
    created_at: z.iso.datetime({ offset: true }),
    updated_at: z.iso.datetime({ offset: true }),
    /** The row's entity tag, for `If-Match` on `PATCH /legal/{id}`. */
    etag: z.string(),
  })
  .openapi('AdminLegalDocument');

export const AdminLegalPageSchema = cursorPage(AdminLegalDocumentSchema).openapi('AdminLegalPage');

export const AdminLegalListQuerySchema = listQuerySchema(
  ['created_at:desc'] as const,
  'created_at:desc',
).extend({
  kind: LegalKindSchema.optional(),
  locale: AppLocaleSchema.optional(),
});

export const AdminLegalIdParamsSchema = z.object({
  id: z.uuid().openapi({ param: { name: 'id', in: 'path' } }),
});

const instant = z.iso.datetime({ offset: true });

const editable = {
  title: boundedText({ min: 1, max: LEGAL_TITLE_MAX }),
  short_version_md: boundedText({ min: 1, max: LEGAL_SHORT_MAX, multiline: true }),
  body_md: boundedText({ min: 1, max: LEGAL_BODY_MAX, multiline: true }),
  is_material_change: z.boolean(),
  effective_at: instant.nullable(),
  reaccept_from: instant.nullable().openapi({
    description: `For a material change, at least ${LEGAL_REACCEPT_MIN_DAYS} days after publish (rule 7); checked when publishing is asked and again when it is approved.`,
  }),
  change_summary: boundedText({
    min: 1,
    max: LEGAL_CHANGE_SUMMARY_MAX,
    multiline: true,
  }).nullable(),
  counsel_review_ref: boundedText({ min: 1, max: LEGAL_COUNSEL_REF_MAX }).nullable(),
  /** The locale is not translated yet; the website and the app serve English (A30). */
  fallback_to_en: z.boolean(),
};

/** `POST /legal`: a new draft version (rule 1: a change to a published text is a new version). */
export const AdminLegalCreateSchema = z
  .object({
    kind: LegalKindSchema,
    locale: AppLocaleSchema,
    version: LegalVersionSchema,
    title: editable.title,
    short_version_md: editable.short_version_md,
    body_md: editable.body_md,
    is_material_change: editable.is_material_change.optional(),
    effective_at: editable.effective_at.optional(),
    reaccept_from: editable.reaccept_from.optional(),
    change_summary: editable.change_summary.optional(),
    counsel_review_ref: editable.counsel_review_ref.optional(),
    fallback_to_en: editable.fallback_to_en.optional(),
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('AdminLegalCreate');

/** `PATCH /legal/{id}`: a draft only; a published row is 409 `already_published` (rule 1). */
export const AdminLegalPatchSchema = z
  .object({
    version: LegalVersionSchema.optional(),
    title: editable.title.optional(),
    short_version_md: editable.short_version_md.optional(),
    body_md: editable.body_md.optional(),
    is_material_change: editable.is_material_change.optional(),
    effective_at: editable.effective_at.optional(),
    reaccept_from: editable.reaccept_from.optional(),
    change_summary: editable.change_summary.optional(),
    counsel_review_ref: editable.counsel_review_ref.optional(),
    fallback_to_en: editable.fallback_to_en.optional(),
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('AdminLegalPatch');

/** `POST /legal/{id}/native-review`: the reason only (MOD-16-API-01b; GAP-MOD16-18). */
export const AdminLegalNativeReviewSchema = z
  .object({ reason: AdminReasonSchema })
  .strict()
  .openapi('AdminLegalNativeReview');

/** `POST /legal/{id}/publish`: the reason, and optionally the admin asked to approve. */
export const AdminLegalPublishSchema = z
  .object({ reason: AdminReasonSchema, approver_id: z.uuid().optional() })
  .strict()
  .openapi('AdminLegalPublish');

export const AdminLegalDiffQuerySchema = z.object({
  against: z
    .uuid()
    .optional()
    .openapi({
      param: { name: 'against', in: 'query' },
      description:
        'Another version of the same kind. Absent: the newest published version of the same kind and locale, else nothing (every line added).',
    }),
});

export const LEGAL_DIFF_FIELDS = ['title', 'short_version_md', 'body_md'] as const;
export const LEGAL_DIFF_SETTINGS = [
  'version',
  'is_material_change',
  'effective_at',
  'reaccept_from',
  'change_summary',
  'counsel_review_ref',
  'fallback_to_en',
] as const;

const DiffLineSchema = z.object({
  op: z.enum(['equal', 'add', 'remove']),
  text: z.string(),
});

export const AdminLegalDiffSchema = z
  .object({
    id: z.uuid(),
    against: z.uuid().nullable(),
    /** One entry per text field: its source lines marked equal, added or removed. */
    fields: z.array(
      z.object({
        field: z.enum(LEGAL_DIFF_FIELDS),
        changed: z.boolean(),
        added: z.number().int().nonnegative(),
        removed: z.number().int().nonnegative(),
        lines: z.array(DiffLineSchema),
      }),
    ),
    /** The other fields whose value differs, old and new. */
    settings: z.array(
      z.object({
        field: z.enum(LEGAL_DIFF_SETTINGS),
        before: z.union([z.string(), z.boolean()]).nullable(),
        after: z.union([z.string(), z.boolean()]).nullable(),
      }),
    ),
    /** A plain-text summary, e.g. "body_md: +3 −1 lines; title changed". */
    summary: z.string(),
  })
  .openapi('AdminLegalDiff');

export const LEGAL_PLATFORMS = ['ios', 'android', 'web', 'other', 'unknown'] as const;

/** `GET /legal/{id}/acceptance`: counts only, never a member row (plan §4.1). */
export const AdminLegalAcceptanceSchema = z
  .object({
    id: z.uuid(),
    kind: LegalKindSchema,
    version: z.string(),
    /** Active members. */
    must_accept: z.number().int().nonnegative(),
    /** Active members whose current consent of the kind is this version, granted. */
    accepted: z.number().int().nonnegative(),
    not_yet: z.number().int().nonnegative(),
    by_country: z.array(
      z.object({
        country: z.string().nullable(),
        must_accept: z.number().int().nonnegative(),
        accepted: z.number().int().nonnegative(),
        not_yet: z.number().int().nonnegative(),
      }),
    ),
    /** Accepted members by the platform read from the accepting record's user agent. */
    by_platform: z
      .array(
        z.object({
          platform: z.enum(LEGAL_PLATFORMS),
          accepted: z.number().int().nonnegative(),
        }),
      )
      .openapi({
        description:
          'Approximate (user agent): the platform is read from the user agent of the accepting ' +
          'consent record (Android; iPhone, iPad, iOS or Darwin; other browsers `web`; none ' +
          '`unknown`), not from a device record (GAP-MOD16-17).',
      }),
    /** Active members who granted this version, by UTC day of the grant. */
    daily: z.array(
      z.object({
        date: z.iso.date(),
        accepted: z.number().int().nonnegative(),
      }),
    ),
  })
  .openapi('AdminLegalAcceptance');
