import { z } from '@hono/zod-openapi';

// The action that opened a paywall (`pending_actions`): MOD-06's Black Badge gate (TRX-220,
// TRX-229) and the paid gates (P-0877, TRX-652). Shared by the badge and the upgrade schemas.

export const PENDING_ACTION_KINDS = [
  'like',
  'somewhat',
  'open_profile',
  'open_chat',
  'keep_talking',
  'direct_spec',
  'go_international',
] as const;
export const PENDING_ACTION_GATES = ['black_badge', 'premium', 'gold'] as const;

export const PendingActionSummarySchema = z
  .object({
    kind: z.enum(PENDING_ACTION_KINDS),
    gate: z.enum(PENDING_ACTION_GATES),
    target_user_id: z.uuid().nullable(),
    target_ref: z.uuid().nullable(),
    created_at: z.iso.datetime(),
    expires_at: z.iso.datetime(),
  })
  .openapi('PendingActionSummary');
