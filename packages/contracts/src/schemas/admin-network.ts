import { z } from '@hono/zod-openapi';
import { AdminReasonSchema } from './admin';
import { cursorPage, CursorQuerySchema } from './pagination';

// MOD-17 security incidents register on `/admin/v1` (MOD-17-API-05, P-0656;
// MOD-17 plan §3.1 `security_incidents`, §4.1, §4.3 rules 12–15; [ADM A32]; TRX-437).

/** The `security_incidents.category` CHECK (v3.4 B50). */
export const INCIDENT_CATEGORIES = [
  'account_takeover',
  'credential_stuffing',
  'password_spraying',
  'otp_abuse',
  'scraping',
  'data_breach',
  'scam_wave',
  'vendor_outage',
  'admin_access_abuse',
  'other',
] as const;
export const IncidentCategorySchema = z.enum(INCIDENT_CATEGORIES);

/** Rule 13: forward only, in this order. */
export const INCIDENT_STATUSES = ['open', 'contained', 'resolved', 'post_mortem'] as const;
export const IncidentStatusSchema = z.enum(INCIDENT_STATUSES);

/**
 * Rule 15: an incident is open while `open` or `contained` (the set of `idx_incidents_open`). One
 * definition: MOD-01's early-unlock check (`lockIncidentOpen`) reads this set too.
 */
export const OPEN_INCIDENT_STATUSES = ['open', 'contained'] as const;

export const IncidentSeveritySchema = z.number().int().min(1).max(4);

/** Rule 14: the row an incident was opened from; that row keeps the incident's id. */
export const INCIDENT_LINK_KINDS = ['detection', 'security_alert', 'chain_run'] as const;
export const IncidentLinkSchema = z
  .strictObject({ kind: z.enum(INCIDENT_LINK_KINDS), id: z.uuid() })
  .openapi('IncidentLink');

/**
 * A link as the register answers it (P-0699, TRX-477): an admin's link above, or one the system
 * writes when a break-glass grant is closed (MOD-17 plan §1 item 5; `closeBreakGlass`): the grant
 * itself and the closed admin's audit range for the review. Only the admin kinds can be sent.
 */
export const IncidentLinkViewSchema = z
  .union([
    IncidentLinkSchema,
    z.strictObject({ kind: z.literal('admin_user_role'), id: z.uuid() }),
    z.strictObject({
      kind: z.literal('admin_audit_range'),
      admin_id: z.uuid(),
      from: z.iso.datetime({ offset: true }),
      to: z.iso.datetime({ offset: true }),
    }),
  ])
  .openapi('IncidentLinkView');

export const IncidentTimelineEntrySchema = z
  .strictObject({
    at: z.iso.datetime({ offset: true }),
    admin_id: z.uuid().nullable(),
    note: z.string(),
  })
  .openapi('IncidentTimelineEntry');

/**
 * Rule 12: a `data_breach` incident's NDPA clock, 72 hours from `aware_at`, stopped by
 * `regulator_notified_at`. Shown only: nothing here notifies anyone. Null for other categories.
 */
export const IncidentBreachClockSchema = z
  .strictObject({
    deadline: z.iso.datetime({ offset: true }),
    notified_at: z.iso.datetime({ offset: true }).nullable(),
    overdue: z.boolean(),
  })
  .openapi('IncidentBreachClock');

export const AdminIncidentSchema = z
  .strictObject({
    id: z.uuid(),
    public_ref: z.string(),
    title: z.string(),
    severity: IncidentSeveritySchema,
    category: IncidentCategorySchema,
    status: IncidentStatusSchema,
    owner_admin_id: z.uuid().nullable(),
    aware_at: z.iso.datetime({ offset: true }),
    contained_at: z.iso.datetime({ offset: true }).nullable(),
    resolved_at: z.iso.datetime({ offset: true }).nullable(),
    regulator_notified_at: z.iso.datetime({ offset: true }).nullable(),
    regulator_reference: z.string().nullable(),
    regulator_notice: z.string().nullable(),
    member_impact_count: z.number().int().nonnegative().nullable(),
    summary: z.string().nullable(),
    post_mortem_url: z.string().nullable(),
    links: z.array(IncidentLinkViewSchema),
    timeline: z.array(IncidentTimelineEntrySchema),
    breach_clock: IncidentBreachClockSchema.nullable(),
    created_by: z.uuid().nullable(),
    created_at: z.iso.datetime({ offset: true }),
    updated_at: z.iso.datetime({ offset: true }),
  })
  .openapi('AdminIncident');

export const AdminIncidentPageSchema = cursorPage(AdminIncidentSchema).openapi('AdminIncidentPage');

export const AdminIncidentListQuerySchema = z
  .object({
    ...CursorQuerySchema.shape,
    status: IncidentStatusSchema.optional(),
    severity: z.coerce.number().pipe(IncidentSeveritySchema).optional(),
  })
  .openapi('AdminIncidentListQuery');

const reason = AdminReasonSchema;
const httpsUrl = z.url().regex(/^https:\/\//, 'An https link');

export const AdminIncidentCreateSchema = z
  .strictObject({
    title: z.string().trim().min(5).max(160),
    severity: IncidentSeveritySchema,
    category: IncidentCategorySchema,
    summary: z.string().trim().max(10_000).optional(),
    /** When the team became aware; now when left out. Rule 12's clock starts here. */
    aware_at: z.iso.datetime({ offset: true }).optional(),
    member_impact_count: z.number().int().nonnegative().optional(),
    links: z.array(IncidentLinkSchema).max(20).optional(),
    reason,
  })
  .openapi('AdminIncidentCreate');

export const AdminIncidentPatchSchema = z
  .strictObject({
    /** Rule 13: forward only; `contained` stamps `contained_at`, `resolved` `resolved_at`. */
    status: IncidentStatusSchema.optional(),
    owner_admin_id: z.uuid().nullable().optional(),
    /** Appended to the timeline; the timeline is never rewritten. */
    note: z.string().trim().min(1).max(2000).optional(),
    member_impact_count: z.number().int().nonnegative().nullable().optional(),
    summary: z.string().trim().max(10_000).nullable().optional(),
    regulator_notified_at: z.iso.datetime({ offset: true }).optional(),
    regulator_reference: z.string().trim().min(1).max(200).optional(),
    regulator_notice: z.string().trim().min(1).max(5000).optional(),
    post_mortem_url: httpsUrl.nullable().optional(),
    /** Added to the incident's links; a source row already linked elsewhere keeps its link. */
    links: z.array(IncidentLinkSchema).max(20).optional(),
    reason,
  })
  .openapi('AdminIncidentPatch');

export const AdminIncidentIdParamsSchema = z.object({ id: z.uuid() });

export type AdminIncident = z.infer<typeof AdminIncidentSchema>;
export type AdminIncidentPage = z.infer<typeof AdminIncidentPageSchema>;
export type AdminIncidentListQuery = z.infer<typeof AdminIncidentListQuerySchema>;
export type AdminIncidentCreate = z.infer<typeof AdminIncidentCreateSchema>;
export type AdminIncidentPatch = z.infer<typeof AdminIncidentPatchSchema>;
