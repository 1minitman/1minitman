import { z } from '@hono/zod-openapi';
import { AdminReasonSchema } from './admin';
import { CMS_LOCALES } from './cms-settings';
import { CursorQuerySchema, cursorPage } from './pagination';

/*
 * A28 site settings and redirects (MOD-15-API-04, P-0579; TRX-364; plan §4.1, rules 13–14). Every
 * write takes a reason (`site_settings.manage` requires one) and an `Idempotency-Key`; a change of
 * an existing row takes `If-Match`. `maintenance` and `emergency_numbers` change only through a
 * second admin's approval, in every environment (202 with the request).
 */

/** The `site_settings` keys that change only through approval [SQL] `trg_site_settings_approval`. */
export const CMS_APPROVAL_SETTINGS = ['maintenance', 'emergency_numbers'] as const;

export const AdminCmsSettingSchema = z
  .object({
    key: z.string(),
    value: z.unknown(),
    version: z.int().min(1),
    etag: z.string(),
    updated_at: z.iso.datetime({ offset: true }),
    updated_by: z.uuid().nullable(),
    approval: z.boolean().meta({ description: 'A change needs a second admin’s approval.' }),
    pending_approval_id: z
      .uuid()
      .nullable()
      .meta({ description: 'A request waiting for a decision.' }),
  })
  .openapi('AdminCmsSetting');

export const AdminCmsSettingListSchema = z
  .object({ items: z.array(AdminCmsSettingSchema) })
  .openapi('AdminCmsSettingList');

export const AdminCmsSettingPutSchema = z
  .object({ value: z.unknown(), reason: AdminReasonSchema, approver_id: z.uuid().optional() })
  .strict()
  .openapi('AdminCmsSettingPut');

/** `redirects.code` CHECK [SQL]; a 410 has no target. */
export const CMS_REDIRECT_CODES = [301, 302, 410] as const;

export const AdminCmsRedirectSchema = z
  .object({
    id: z.uuid(),
    from_path: z.string(),
    to_target: z.string().nullable(),
    code: z.union([z.literal(301), z.literal(302), z.literal(410)]),
    locale: z.enum(CMS_LOCALES).nullable(),
    source: z.enum(['manual', 'slug_change', 'import']),
    expires_at: z.iso.datetime({ offset: true }).nullable(),
    hits: z.int().min(0),
    last_hit_at: z.iso.datetime({ offset: true }).nullable(),
    created_by: z.uuid().nullable(),
    created_at: z.iso.datetime({ offset: true }),
    etag: z.string(),
  })
  .openapi('AdminCmsRedirect');

const redirectFields = {
  to_target: z.string().min(1).nullable(),
  code: z.union([z.literal(301), z.literal(302), z.literal(410)]),
  locale: z.enum(CMS_LOCALES).nullable(),
  expires_at: z.iso.datetime({ offset: true }).nullable(),
};

export const AdminCmsRedirectCreateSchema = z
  .object({
    from_path: z.string().min(1),
    ...redirectFields,
    locale: redirectFields.locale.optional(),
    expires_at: redirectFields.expires_at.optional(),
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('AdminCmsRedirectCreate');

export const AdminCmsRedirectPatchSchema = z
  .object({ ...z.object(redirectFields).partial().shape, reason: AdminReasonSchema })
  .strict()
  .openapi('AdminCmsRedirectPatch');

export const AdminCmsRedirectDeleteSchema = z
  .object({ reason: AdminReasonSchema })
  .strict()
  .openapi('AdminCmsRedirectDelete');

export const AdminCmsRedirectListQuerySchema = CursorQuerySchema.extend({
  source: z.enum(['manual', 'slug_change', 'import']).optional(),
  from_path: z.string().min(1).optional().meta({ description: 'Paths starting with this.' }),
});

export const AdminCmsRedirectPageSchema =
  cursorPage(AdminCmsRedirectSchema).openapi('AdminCmsRedirectList');
