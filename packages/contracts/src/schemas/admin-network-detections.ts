import { z } from '@hono/zod-openapi';
import { AdminReasonSchema } from './admin';
import { IpRuleScopeSchema } from './admin-network-rules';
import { cursorPage, CursorQuerySchema } from './pagination';

// Detections and responses on `/admin/v1` (MOD-17-API-04, second part, P-0781; TRX-556; MOD-17
// plan §3.1 `security_detections`, §4.1, rules 1, 2 and 7; GAP-MOD17-06 (TRX-026)). A response is
// an approval request: an IP rule (block or allow-list the detection's prefix) or a rate-limit
// change; `challenge` is not offered (GAP-MOD17-01, TRX-089).

/** The `security_detections.status` CHECK [SQL]. */
export const DETECTION_STATUSES = ['open', 'responded', 'dismissed'] as const;
export const DetectionStatusSchema = z.enum(DETECTION_STATUSES);

/** The `security_detections.subject_kind` CHECK [SQL]. */
export const DETECTION_SUBJECT_KINDS = [
  'ip_prefix',
  'asn',
  'identifier_hash',
  'user_hash',
  'destination_prefix',
] as const;
export const DetectionSubjectKindSchema = z.enum(DETECTION_SUBJECT_KINDS);

/** A response request's state; a pending request past its expiry reads `expired`. */
export const RESPONSE_STATES = [
  'pending',
  'approved',
  'executed',
  'failed',
  'rejected',
  'cancelled',
  'expired',
] as const;
export const ResponseStateSchema = z.enum(RESPONSE_STATES);

export const AdminDetectionSchema = z
  .object({
    id: z.uuid(),
    rule_key: z.string(),
    subject_kind: DetectionSubjectKindSchema,
    subject_value: z.string(),
    window_start: z.iso.datetime({ offset: true }),
    window_end: z.iso.datetime({ offset: true }),
    evidence: z.record(z.string(), z.unknown()),
    status: DetectionStatusSchema,
    response_approval_id: z.uuid().nullable(),
    /** The linked response's state; `expired`, `rejected`, `cancelled` or `failed` may be proposed again. */
    response_state: ResponseStateSchema.nullable(),
    incident_id: z.uuid().nullable(),
    resolved_by: z.uuid().nullable(),
    resolved_at: z.iso.datetime({ offset: true }).nullable(),
    created_at: z.iso.datetime({ offset: true }),
  })
  .openapi('AdminDetection');
export type AdminDetection = z.infer<typeof AdminDetectionSchema>;

export const AdminDetectionPageSchema =
  cursorPage(AdminDetectionSchema).openapi('AdminDetectionPage');
export type AdminDetectionPage = z.infer<typeof AdminDetectionPageSchema>;

export const AdminDetectionListQuerySchema = z
  .object({ ...CursorQuerySchema.shape, status: DetectionStatusSchema.optional() })
  .openapi('AdminDetectionListQuery');

export const AdminDetectionIdParamsSchema = z
  .object({ id: z.uuid() })
  .openapi('AdminDetectionIdParams');

const common = {
  reason: AdminReasonSchema,
  approver_id: z.uuid().optional(),
};

/** `POST /network/detections/{id}/propose`: the response to ask for. */
export const AdminDetectionProposeSchema = z
  .discriminatedUnion('type', [
    z.strictObject({
      type: z.literal('block_ip'),
      ...common,
      scope: IpRuleScopeSchema,
      /** A deny rule's expiry, within 90 days (rule 3). */
      expires_at: z.iso.datetime({ offset: true }),
      label: z.string().trim().min(1).max(60).optional(),
      confirm_lockout: z.string().max(64).optional(),
    }),
    z.strictObject({
      type: z.literal('allow_list'),
      ...common,
      scope: IpRuleScopeSchema,
      expires_at: z.iso.datetime({ offset: true }).optional(),
      label: z.string().trim().min(1).max(60).optional(),
      confirm_lockout: z.string().max(64).optional(),
    }),
    z.strictObject({
      type: z.literal('rate_limit'),
      ...common,
      policy_key: z.string().trim().min(1).max(80),
      max_requests: z.number().int().min(1).max(1_000_000).optional(),
      window_seconds: z.number().int().min(1).max(31_536_000).optional(),
      lockout_seconds: z.number().int().min(1).max(31_536_000).nullable().optional(),
      is_active: z.boolean().optional(),
    }),
  ])
  .openapi('AdminDetectionPropose');

export const AdminDetectionDismissSchema = z
  .strictObject({ reason: AdminReasonSchema })
  .openapi('AdminDetectionDismiss');

export const AdminNetworkResponseSchema = z
  .object({
    approval_id: z.uuid(),
    type: z.enum(['ip_rule', 'rate_limit']),
    state: ResponseStateSchema,
    requested_by: z.uuid().nullable(),
    requested_at: z.iso.datetime({ offset: true }),
    expires_at: z.iso.datetime({ offset: true }),
    /** The new rule's id, or the rate-limit policy's key. */
    target_id: z.string().nullable(),
    detection: z
      .object({
        id: z.uuid(),
        rule_key: z.string(),
        subject_kind: DetectionSubjectKindSchema,
        subject_value: z.string(),
      })
      .nullable(),
  })
  .openapi('AdminNetworkResponse');
export type AdminNetworkResponse = z.infer<typeof AdminNetworkResponseSchema>;

export const AdminNetworkResponsePageSchema = cursorPage(AdminNetworkResponseSchema).openapi(
  'AdminNetworkResponsePage',
);
export type AdminNetworkResponsePage = z.infer<typeof AdminNetworkResponsePageSchema>;

export const AdminNetworkResponseListQuerySchema = z
  .object({ ...CursorQuerySchema.shape, state: ResponseStateSchema.optional() })
  .openapi('AdminNetworkResponseListQuery');
