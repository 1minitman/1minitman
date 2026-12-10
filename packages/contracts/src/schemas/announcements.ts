import { z } from '@hono/zod-openapi';
import { AdminReasonSchema } from './admin';
import { BroadcastAudienceSchema } from './broadcasts';
import { TranslationKeySchema } from './i18n';
import { CursorQuerySchema, cursorPage } from './pagination';
import { boundedText } from './text';

/*
 * In-app announcements of MOD-11 (MOD-11-API-05c; plan §4, [ADM A26], rule 18; TRX-037,
 * GAP-MOD11-04, GAP-MOD11-41 to -48, coordinator 10 Dec 2026). Staff write a draft, publish it
 * (an all-member audience only after a second admin approves) and end it. Members read the ones
 * meant for them and dismiss them (GAP-MOD11-46, -47; MOD-11-API-05c-b).
 */

/** `in_app_announcements.placement` [SQL `ck_announce_placement`]. */
export const ANNOUNCEMENT_PLACEMENTS = ['home_banner', 'inbox'] as const;
export const AnnouncementPlacementSchema = z.enum(ANNOUNCEMENT_PLACEMENTS);
export type AnnouncementPlacement = z.infer<typeof AnnouncementPlacementSchema>;

/** GAP-MOD11-42: the `content_status_t` values an announcement uses. `archived` is final. */
export const ANNOUNCEMENT_STATUSES = ['draft', 'published', 'archived'] as const;
export const AnnouncementStatusSchema = z.enum(ANNOUNCEMENT_STATUSES);

/**
 * GAP-MOD11-43: what may still change once an announcement is published. Any other field is
 * refused (409 `illegal_state`, cause `published_locked`): end it and write a new one.
 */
export const ANNOUNCEMENT_PUBLISHED_FIELDS = ['ends_at', 'priority', 'dismissible'] as const;

/**
 * GAP-MOD11-41: the broadcast audience without `active_within_days` (a member reading the app is
 * active). Every key narrows; `{}` is every active member and needs an approval (rule 18).
 */
export const AnnouncementAudienceSchema = BroadcastAudienceSchema.omit({
  active_within_days: true,
}).openapi('AnnouncementAudience');
export type AnnouncementAudience = z.infer<typeof AnnouncementAudienceSchema>;

/** `in_app_announcements.priority` [SQL]: 1 is shown first. */
const PrioritySchema = z.number().int().min(1).max(5);
const placements = z
  .array(AnnouncementPlacementSchema)
  .min(1)
  .max(ANNOUNCEMENT_PLACEMENTS.length)
  .refine((list) => new Set(list).size === list.length, 'Each placement once');

export const AdminAnnouncementSchema = z
  .object({
    id: z.uuid(),
    title_key: z.string(),
    body_key: z.string(),
    cta_label_key: z.string().nullable(),
    cta_deep_link: z.string().nullable(),
    placement: z.array(AnnouncementPlacementSchema),
    audience: AnnouncementAudienceSchema,
    starts_at: z.iso.datetime(),
    ends_at: z.iso.datetime().nullable(),
    dismissible: z.boolean(),
    priority: PrioritySchema,
    status: AnnouncementStatusSchema,
    /** The approval that let an all-member announcement be published. */
    approval_id: z.uuid().nullable(),
    created_by: z.uuid().nullable(),
    created_at: z.iso.datetime(),
    updated_at: z.iso.datetime(),
  })
  .openapi('AdminAnnouncement');
export const AdminAnnouncementPageSchema =
  cursorPage(AdminAnnouncementSchema).openapi('AdminAnnouncementPage');

export const AnnouncementIdParamsSchema = z.object({ id: z.uuid() });

/** GAP-MOD11-48: newest first, filtered by status and placement. */
export const AdminAnnouncementListQuerySchema = CursorQuerySchema.extend({
  status: AnnouncementStatusSchema.optional(),
  placement: AnnouncementPlacementSchema.optional(),
});

const content = {
  title_key: TranslationKeySchema,
  body_key: TranslationKeySchema,
  /** With `cta_deep_link`, or neither [SQL CHECK]. */
  cta_label_key: TranslationKeySchema.nullable(),
  cta_deep_link: boundedText({ min: 1, max: 200 }).nullable(),
  placement: placements,
  audience: AnnouncementAudienceSchema,
  starts_at: z.iso.datetime(),
  ends_at: z.iso.datetime().nullable(),
  dismissible: z.boolean(),
  priority: PrioritySchema,
};

const ctaPaired = (value: { cta_label_key?: unknown; cta_deep_link?: unknown }) =>
  ((value.cta_label_key ?? null) === null) === ((value.cta_deep_link ?? null) === null);

/** A new announcement is always a draft (GAP-MOD11-42); keys need not exist yet (GAP-MOD11-45). */
export const AdminAnnouncementCreateSchema = z
  .object({
    ...content,
    cta_label_key: content.cta_label_key.default(null),
    cta_deep_link: content.cta_deep_link.default(null),
    ends_at: content.ends_at.default(null),
    dismissible: content.dismissible.default(true),
    priority: content.priority.default(3),
    reason: AdminReasonSchema,
  })
  .strict()
  .refine(ctaPaired, { path: ['cta_deep_link'], message: 'Give both CTA fields or neither' })
  .openapi('AdminAnnouncementCreate');

/** GAP-MOD11-46: at most this many announcements in one member read. */
export const MEMBER_ANNOUNCEMENT_LIMIT = 20;

/** `GET /v1/me/announcements` (GAP-MOD11-46): one placement at a time. */
export const MemberAnnouncementQuerySchema = z.object({ placement: AnnouncementPlacementSchema });

/**
 * One announcement as the member sees it (GAP-MOD11-46): its keys, and their published text in the
 * member's locale, else `en` (rule 14). A text is null only when neither is published.
 */
export const MemberAnnouncementSchema = z
  .object({
    id: z.uuid(),
    title_key: z.string(),
    title: z.string().nullable(),
    body_key: z.string(),
    body: z.string().nullable(),
    cta_label_key: z.string().nullable(),
    cta_label: z.string().nullable(),
    cta_deep_link: z.string().nullable(),
    placement: z.array(AnnouncementPlacementSchema),
    dismissible: z.boolean(),
    priority: PrioritySchema,
    starts_at: z.iso.datetime(),
    ends_at: z.iso.datetime().nullable(),
  })
  .openapi('MemberAnnouncement');

/** By `priority` (1 first), then the newest start; at most `MEMBER_ANNOUNCEMENT_LIMIT`. */
export const MemberAnnouncementListSchema = z
  .object({ items: z.array(MemberAnnouncementSchema).max(MEMBER_ANNOUNCEMENT_LIMIT) })
  .openapi('MemberAnnouncementList');
export type MemberAnnouncement = z.infer<typeof MemberAnnouncementSchema>;

/**
 * Field changes, or `status`: `published` (at once, or 202 for an all-member audience) or
 * `archived` (ends it). A status change is sent on its own.
 */
export const AdminAnnouncementPatchSchema = z
  .object({ ...content, status: z.enum(['published', 'archived']) })
  .partial()
  .extend({ reason: AdminReasonSchema, approver_id: z.uuid().optional() })
  .strict()
  .openapi('AdminAnnouncementPatch');
