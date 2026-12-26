import { z } from '@hono/zod-openapi';
import { AdminReasonSchema } from './admin';
import { CursorQuerySchema, cursorPage } from './pagination';
import { CalendarDateSchema, IsoCountrySchema } from './primitives';

/*
 * A13 media and prompt moderation (MOD-04-API-05; plan §4.1, rules 16–21, [ADM A13]; TRX-206)
 * and the shared review queue (rulings R16, R29). A queue row is one open `moderation_cases` row;
 * the media routes take the media id and act on every open case of that media (a photo can be in
 * both the flagged and the face-match queues), so one reviewer claims and decides it whole.
 */

/** `media_kind_t` [SQL]. */
export const MEDIA_KINDS = [
  'photo',
  'clip',
  'voice_prompt',
  'voice_intro',
  'chat_image',
  'chat_voice',
  'evidence',
  'group_avatar',
] as const;
export const MediaKindSchema = z.enum(MEDIA_KINDS);

/** Kinds never bulk-decided (rule 20): voice is listened to one at a time. */
export const BULK_REFUSED_MEDIA_KINDS = ['voice_prompt', 'voice_intro', 'chat_voice'] as const;

/** `media_status_t`, `face_match_t`, `moderation_status_t` [SQL]. */
export const MediaStatusSchema = z.enum([
  'quarantine',
  'processing',
  'active',
  'hidden',
  'rejected',
  'deleted',
  // P-1054 (TRX-830): the member pipeline's terminal state after its last attempt (0317).
  'failed',
]);
export const FaceMatchSchema = z.enum([
  'pending',
  'match',
  'no_match',
  'manual_review',
  'not_required',
]);
export const ModerationStatusSchema = z.enum(['pending', 'approved', 'flagged', 'rejected']);

/** The A13 tabs [ADM A13]. Group avatars shows nothing until MOD-12 ships `groups.enabled`. */
export const MODERATION_TABS = ['media', 'face_match', 'prompts', 'group_avatars'] as const;
export const ModerationTabSchema = z.enum(MODERATION_TABS);

/** The schema's own ceiling on a bulk decision; `media.bulk_decide_max` may lower it. */
export const MEDIA_BULK_DECIDE_CEILING = 50;

/** A `decision_reasons.code` (its CHECK). */
export const ReasonCodeSchema = z.string().regex(/^[a-z_]{3,40}$/);

const MemberRefSchema = z.object({
  user_id: z.uuid().nullable(),
  nickname: z.string().nullable(),
  country: z.string().nullable(),
});

const CaseRefSchema = z.object({
  case_id: z.uuid(),
  kind: z.enum(['media_review', 'face_mismatch_review']),
  status: z.enum(['queued', 'claimed', 'awaiting_member', 'decided', 'closed']),
  priority: z.number().int(),
  sla_due_at: z.string(),
  claimed_by: z.uuid().nullable(),
  claimed_at: z.string().nullable(),
  escalated_at: z.string().nullable(),
});

const MediaFieldsSchema = {
  media_id: z.uuid(),
  media_kind: MediaKindSchema,
  mime_type: z.string(),
  status: MediaStatusSchema,
  moderation_status: ModerationStatusSchema,
  moderation_labels: z.record(z.string(), z.unknown()),
  face_match: FaceMatchSchema,
  face_match_score: z.number().nullable(),
  ai_generated_score: z.number().nullable(),
  colour_filter_detected: z.boolean(),
  duration_ms: z.number().int().nullable(),
  member: MemberRefSchema,
  uploaded_at: z.string(),
};

export const AdminMediaQueueItemSchema = z
  .object({
    type: z.literal('media'),
    case_id: z.uuid(),
    kind: CaseRefSchema.shape.kind,
    /** The case's status; `status` is the media's. */
    case_status: CaseRefSchema.shape.status,
    priority: z.number().int(),
    sla_due_at: z.string(),
    claimed_by: z.uuid().nullable(),
    claimed_at: z.string().nullable(),
    escalated_at: z.string().nullable(),
    ...MediaFieldsSchema,
    /**
     * A 5-minute link to the smallest rendition the pipeline kept (never the blurred one or the raw
     * upload), so the card shows what a bulk decision decides (P-0891); null while the media is
     * still processing.
     */
    preview_url: z.string().nullable(),
    preview_expires_at: z.string().nullable(),
  })
  .openapi('AdminMediaQueueItem');

export const AdminPromptQueueItemSchema = z
  .object({
    type: z.literal('prompt'),
    answer_id: z.uuid(),
    prompt_id: z.number().int(),
    prompt_key: z.string(),
    kind: z.enum(['text', 'voice']),
    text: z.string().nullable(),
    transcript: z.string().nullable(),
    media_id: z.uuid().nullable(),
    moderation_status: ModerationStatusSchema,
    moderation_labels: z.record(z.string(), z.unknown()),
    member: MemberRefSchema,
    updated_at: z.string(),
  })
  .openapi('AdminPromptQueueItem');

export const AdminModerationQueueItemSchema = z
  .discriminatedUnion('type', [AdminMediaQueueItemSchema, AdminPromptQueueItemSchema])
  .openapi('AdminModerationQueueItem');

export const AdminModerationQueuePageSchema = cursorPage(AdminModerationQueueItemSchema).openapi(
  'AdminModerationQueuePage',
);

/**
 * The A13 queue's filters [ADM A13]: kind, label, country, and (P-0985, GAP-MOD04-55, TRX-760) the
 * face-match state and the upload range. `uploaded_from` and `uploaded_to` are UTC calendar days,
 * both included; a range that ends before it starts is refused on `uploaded_to`. A prompt has no
 * face, so `face_match` on the prompts tab is refused rather than ignored.
 */
export const AdminModerationQueueQuerySchema = z
  .object({
    ...CursorQuerySchema.shape,
    tab: ModerationTabSchema.default('media'),
    kind: MediaKindSchema.optional(),
    label: z
      .string()
      .regex(/^[a-z0-9_.-]{1,60}$/)
      .optional(),
    country: IsoCountrySchema.optional(),
    face_match: FaceMatchSchema.optional(),
    uploaded_from: CalendarDateSchema.optional(),
    uploaded_to: CalendarDateSchema.optional(),
  })
  .strict()
  .superRefine((query, ctx) => {
    if (query.uploaded_from && query.uploaded_to && query.uploaded_to < query.uploaded_from) {
      ctx.addIssue({
        code: 'custom',
        path: ['uploaded_to'],
        message: 'The range ends before it starts',
      });
    }
    if (query.tab === 'prompts' && query.face_match !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['face_match'],
        message: 'A prompt answer has no face match',
      });
    }
  })
  .openapi('AdminModerationQueueQuery');

export const AdminMediaIdParamSchema = z.object({ id: z.uuid() });
export const AdminPromptAnswerIdParamSchema = z.object({ id: z.uuid() });

const ActionRefSchema = z.object({
  id: z.uuid(),
  action: z.string(),
  reason_code: z.string(),
  admin_id: z.uuid().nullable(),
  created_at: z.string(),
});

export const AdminMediaDetailSchema = z
  .object({
    ...MediaFieldsSchema,
    /**
     * A 5-minute link to the reviewed rendition in the variants bucket; null while the media is
     * still processing (never the raw upload, which keeps EXIF and GPS).
     */
    preview: z
      .object({ url: z.string(), mime_type: z.string(), expires_at: z.string() })
      .nullable(),
    cases: z.array(CaseRefSchema),
    actions: z.array(ActionRefSchema),
  })
  .openapi('AdminMediaDetail');

export const AdminMediaClaimSchema = z
  .object({ media_id: z.uuid(), cases: z.array(CaseRefSchema) })
  .openapi('AdminMediaClaim');

export const AdminClaimReleaseSchema = z
  .object({ reason: AdminReasonSchema.optional() })
  .openapi('AdminClaimRelease');

export const MEDIA_DECISIONS = ['approve', 'reject', 'hide', 'escalate'] as const;

export const AdminMediaDecideSchema = z
  .strictObject({
    decision: z.enum(MEDIA_DECISIONS),
    /** Required when the media waits on a manual face review and the decision is approve. */
    face_match: z.enum(['match', 'no_match']).optional(),
    /** A `decision_reasons` code of domain `media_reject`; required to reject. */
    reason_code: ReasonCodeSchema.optional(),
    reason: AdminReasonSchema,
  })
  .openapi('AdminMediaDecide');

export const AdminMediaDecisionSchema = z
  .object({
    media_id: z.uuid(),
    status: MediaStatusSchema,
    moderation_status: ModerationStatusSchema,
    face_match: FaceMatchSchema,
    cases: z.array(CaseRefSchema),
  })
  .openapi('AdminMediaDecision');

export const AdminMediaBulkDecideSchema = z
  .strictObject({
    decision: z.enum(['approve', 'reject']),
    media_ids: z.array(z.uuid()).min(1).max(MEDIA_BULK_DECIDE_CEILING),
    reason_code: ReasonCodeSchema.optional(),
    reason: AdminReasonSchema,
  })
  .openapi('AdminMediaBulkDecide');

export const AdminMediaBulkDecisionSchema = z
  .object({ decided: z.number().int().nonnegative(), media_ids: z.array(z.uuid()) })
  .openapi('AdminMediaBulkDecision');

export const AdminPromptDecideSchema = z
  .strictObject({
    decision: z.enum(['approve', 'remove']),
    /** Required to remove (GAP-MOD04-12: no reason catalogue covers prompts yet). */
    reason_code: ReasonCodeSchema.optional(),
    reason: AdminReasonSchema,
  })
  .openapi('AdminPromptDecide');

export const AdminPromptDecisionSchema = z
  .object({
    answer_id: z.uuid(),
    moderation_status: ModerationStatusSchema,
    removed_at: z.string().nullable(),
  })
  .openapi('AdminPromptDecision');

/**
 * A `media_reject` reason the reviewer picks to reject (rule 17): the active rows of
 * `decision_reasons` in `sort` order (P-0891). `label_key` names the reviewer's label and
 * `member_message_key` the notice the member is sent.
 */
export const AdminMediaRejectReasonSchema = z
  .object({
    code: z.string(),
    label_key: z.string(),
    member_message_key: z.string().nullable(),
    sort: z.number().int(),
  })
  .openapi('AdminMediaRejectReason');

export const AdminMediaRejectReasonListSchema = z
  .object({ items: z.array(AdminMediaRejectReasonSchema) })
  .openapi('AdminMediaRejectReasonList');
