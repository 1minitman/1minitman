import { z } from '@hono/zod-openapi';
import { AdminReasonSchema } from './admin';
import { cursorPage } from './pagination';
import { IsoCountrySchema } from './primitives';

// The waitlist in the admin console (MOD-15-API-08b, P-0645; TRX-428; MOD-15 plan §(g) "Waitlist",
// §4.2 rows `GET /cms/waitlist`, `POST /cms/waitlist/notify-launch` and the beta invites, rule 19;
// [ADM A29]; api-coordinator 16 Dec 2026). No address is ever shown here: the list carries the
// entry's city, state and dates; only the approved export opens addresses, and only of entries
// that opted in to marketing.

export const WAITLIST_STATUSES = [
  'pending',
  'confirmed',
  'invited',
  'notified',
  'deleted',
] as const;
export const WaitlistStatusSchema = z.enum(WAITLIST_STATUSES).openapi('WaitlistStatus');

export const AdminWaitlistEntrySchema = z
  .object({
    id: z.uuid(),
    channel: z.enum(['email', 'sms', 'whatsapp']),
    city_id: z.number().int().nullable(),
    city_text: z.string().nullable(),
    country: IsoCountrySchema,
    status: WaitlistStatusSchema,
    marketing_opt_in: z.boolean(),
    campaign_code: z.string().nullable(),
    src: z.string().nullable(),
    created_at: z.iso.datetime(),
    confirmed_at: z.iso.datetime().nullable(),
    invited_at: z.iso.datetime().nullable(),
    notified_at: z.iso.datetime().nullable(),
    unsubscribed_at: z.iso.datetime().nullable().openapi({
      description:
        'When the person left the list by the link in a waitlist e-mail (P-1178); no waitlist mail or invite reaches them while set. A fresh join clears it.',
    }),
  })
  .openapi('AdminWaitlistEntry');

export const AdminWaitlistPageSchema =
  cursorPage(AdminWaitlistEntrySchema).openapi('AdminWaitlistPage');

/** The list's filters; the export takes the same ones. */
export const AdminWaitlistFiltersSchema = z.object({
  city_id: z.coerce.number().int().positive().optional(),
  country: IsoCountrySchema.optional(),
  status: WaitlistStatusSchema.optional(),
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
  unsubscribed: z.enum(['true', 'false']).optional().openapi({
    description:
      '`true`: only entries that left the list; `false`: only those still on it; absent: both (P-1178).',
  }),
});

export const AdminWaitlistListQuerySchema = AdminWaitlistFiltersSchema.extend({
  cursor: z.string().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

/** "Counts per city and week" ([ADM A29]): staff figures, not suppressed (coordinator). */
export const AdminWaitlistCountSchema = z
  .object({
    city_id: z.number().int().nullable(),
    city: z.string().meta({ description: 'The city’s name, or the name the visitor typed.' }),
    country: IsoCountrySchema,
    week: z.iso.date().meta({ description: 'The Monday of the ISO week the entries joined.' }),
    pending: z.number().int(),
    confirmed: z.number().int(),
    invited: z.number().int(),
    notified: z.number().int(),
  })
  .openapi('AdminWaitlistCount');

export const AdminWaitlistCountsQuerySchema = z.object({
  country: IsoCountrySchema.optional(),
  weeks: z.coerce.number().int().min(1).max(52).default(12),
});

export const AdminWaitlistCountsSchema = z
  .object({ items: z.array(AdminWaitlistCountSchema) })
  .openapi('AdminWaitlistCounts');

export const AdminWaitlistExportSchema = z
  .object({
    filters: AdminWaitlistFiltersSchema.strict().default({}),
    format: z.literal('csv'),
    include_unsubscribed: z.boolean().default(false).openapi({
      description:
        'Entries that left the list are left out unless this is true (P-1178); the reason says why they are needed. `filters.unsubscribed` = `true` needs it.',
    }),
    reason: AdminReasonSchema,
    approver_id: z.uuid().optional(),
  })
  .strict()
  .refine((body) => body.include_unsubscribed || body.filters.unsubscribed !== 'true', {
    message: 'Exporting entries that left the list needs include_unsubscribed',
    path: ['include_unsubscribed'],
  })
  .openapi('AdminWaitlistExport');

export const AdminWaitlistNotifyLaunchSchema = z
  .object({
    city_id: z.number().int().positive(),
    reason: AdminReasonSchema,
    approver_id: z.uuid().optional(),
  })
  .strict()
  .openapi('AdminWaitlistNotifyLaunch');

export const AdminWaitlistIdParamsSchema = z.object({ id: z.uuid() });

export const AdminBetaInviteSendSchema = z
  .object({ reason: AdminReasonSchema })
  .strict()
  .openapi('AdminBetaInviteSend');

export const AdminBetaInviteRevokeSchema = z
  .object({ reason: AdminReasonSchema })
  .strict()
  .openapi('AdminBetaInviteRevoke');

export const AdminBetaInviteSchema = z
  .object({
    id: z.uuid(),
    waitlist_entry_id: z.uuid().nullable(),
    city_id: z.number().int().nullable(),
    status: z.enum(['sent', 'redeemed', 'expired', 'revoked']),
    expires_at: z.iso.datetime(),
    created_at: z.iso.datetime(),
  })
  .openapi('AdminBetaInvite');

export { WAITLIST_NOTIFY_LAUNCH_JOB, WaitlistNotifyLaunchParamsSchema } from './waitlist-jobs';

export type AdminWaitlistFilters = z.infer<typeof AdminWaitlistFiltersSchema>;
