import { z } from '@hono/zod-openapi';
import { cursorPage, CursorQuerySchema } from './pagination';
import { TimestampSchema } from './primitives';
import { boundedText } from './text';

/*
 * The console shell's own rows (MOD-00 plan §4.1, stage B; [ADM A04]; GAP-MOD00-07, TRX-026;
 * MOD-00-API-followup-notifications-saved-views): the notifications bell and `/notifications`,
 * and saved views. Both are the signed-in admin's own rows; no permission opens another admin's.
 */

// ---- Notifications ---------------------------------------------------------------------------

/** `admin_notifications.priority`: 1 high (a banner), 2 normal, 3 low. */
export const ADMIN_NOTIFICATION_PRIORITIES = [1, 2, 3] as const;

export const AdminNotificationSchema = z
  .object({
    id: z.uuid(),
    /** Dotted type (`approval.requested`, `job.failed`, …); the console words it from the catalogue. */
    type: z.string(),
    priority: z.union([z.literal(1), z.literal(2), z.literal(3)]),
    title: z.string(),
    body: z.string().nullable(),
    /** A console route, or null. */
    link: z.string().startsWith('/').nullable(),
    created_at: TimestampSchema,
    read_at: TimestampSchema.nullable(),
  })
  .openapi('AdminNotification');
export type AdminNotification = z.infer<typeof AdminNotificationSchema>;

export const AdminNotificationQuerySchema = CursorQuerySchema.extend({
  unread: z
    .enum(['true', 'false'])
    .optional()
    .openapi({ description: '`true`: unread only. Absent or `false`: every notification.' }),
  type: z
    .string()
    .regex(/^[a-z_]+\.[a-z_.]+$/)
    .max(80)
    .optional()
    .openapi({ description: 'Only this type.' }),
});

export const AdminNotificationPageSchema = cursorPage(AdminNotificationSchema)
  .extend({
    /** Every unread notification of the admin, whatever the filters: the bell's count. */
    unread_count: z.number().int().nonnegative(),
  })
  .openapi('AdminNotificationPage');
export type AdminNotificationPage = z.infer<typeof AdminNotificationPageSchema>;

export const AdminNotificationsMarkedSchema = z
  .object({ marked: z.number().int().nonnegative() })
  .openapi('AdminNotificationsMarked');

// ---- Saved views -----------------------------------------------------------------------------

/** A console module id (`A09`): the list a view belongs to. */
export const ADMIN_MODULE_PATTERN = /^A[0-9]{2}$/;
/** The column limits of `admin_saved_views`. */
export const SAVED_VIEW_NAME_MAX = 60;
export const SAVED_VIEW_QUERY_MAX = 4000;
export const SAVED_VIEW_COLUMNS_MAX = 50;
const COLUMN_KEY = /^[a-z][a-z0-9_.]{0,59}$/;

const moduleId = z
  .string()
  .regex(ADMIN_MODULE_PATTERN)
  .openapi({ description: 'The console module whose list the view filters, as `A09`.' });

/**
 * A saved view (GAP-MOD00-85, GAP-MOD00-86): the list URL's query string and the columns shown.
 * Saved member lists (`member_ids`) are not offered until MOD-04 defines how they are read.
 */
export const AdminSavedViewSchema = z
  .object({
    id: z.uuid(),
    module: z.string(),
    name: z.string(),
    query: z.string(),
    columns: z.array(z.string()),
    /** The role it is shared with, or null. Only its owner sees this for a view they own. */
    shared_role_id: z.uuid().nullable(),
    /** False for the admin's own view; true for one another admin shared with a role they hold. */
    shared: z.boolean(),
    /**
     * On the owner's own shared view: whether it is shared now, that is whether the owner still
     * holds `shared_role_id` through a live grant (P-0723, TRX-502). While false, the view
     * shows to no one else; `shared_role_id` is kept, so sharing resumes if the role comes back.
     * Null on a view that is not shared, and on another admin's view.
     */
    share_active: z.boolean().nullable(),
    created_at: TimestampSchema,
    updated_at: TimestampSchema,
    /**
     * The view's version: its `ETag` without the quotes (GAP-MOD00-95). A change or delete sends
     * it back as `If-Match: "<version>"`, so a view read from the list can be changed.
     */
    version: z.string().regex(/^\d+$/),
  })
  .openapi('AdminSavedView');
export type AdminSavedView = z.infer<typeof AdminSavedViewSchema>;

export const AdminSavedViewQuerySchema = z.object({ module: moduleId });

export const AdminSavedViewListSchema = z
  .object({ items: z.array(AdminSavedViewSchema) })
  .openapi('AdminSavedViewList');

const viewFields = {
  name: boundedText({ min: 1, max: SAVED_VIEW_NAME_MAX }),
  query: z
    .string()
    .max(SAVED_VIEW_QUERY_MAX)
    .refine((value) => !value.startsWith('?'), 'Without the leading "?"')
    .openapi({ description: 'The list URL query string, without `?`.' }),
  columns: z.array(z.string().regex(COLUMN_KEY)).max(SAVED_VIEW_COLUMNS_MAX),
  shared_role_id: z.uuid().nullable().openapi({
    description:
      'Share it with a role the admin holds through a live grant (GAP-MOD00-85); null keeps it private.',
  }),
};

export const AdminSavedViewCreateSchema = z
  .strictObject({
    module: moduleId,
    name: viewFields.name,
    query: viewFields.query,
    columns: viewFields.columns.default([]),
    shared_role_id: viewFields.shared_role_id.default(null),
  })
  .openapi('AdminSavedViewCreate');

export const AdminSavedViewPatchSchema = z
  .strictObject({
    name: viewFields.name.optional(),
    query: viewFields.query.optional(),
    columns: viewFields.columns.optional(),
    shared_role_id: viewFields.shared_role_id.optional(),
  })
  .refine((patch) => Object.keys(patch).length > 0, 'Nothing to change')
  .openapi('AdminSavedViewPatch');
