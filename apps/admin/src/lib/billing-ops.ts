import type {
  AdminReconciliationDetailSchema,
  AdminReconciliationRunSchema,
  AdminRoleDriftSchema,
  AdminWebhookDetailSchema,
  AdminWebhookSchema,
} from '@1minitman/contracts';
import type { z } from 'zod';

// Admin spec A19's operations (MOD-10-ADM-01, P-0911; TRX-686; coordinator rulings of
// 23 Dec 2026): entitlement drift and its re-sync, billing webhooks and their replay, and
// reconciliation runs with "Mark explained". Pure: the pages and their tests share it.

export type AdminRoleDrift = z.infer<typeof AdminRoleDriftSchema>;
export type DriftRow = AdminRoleDrift['items'][number];
export type AdminWebhook = z.infer<typeof AdminWebhookSchema>;
export type AdminWebhookDetail = z.infer<typeof AdminWebhookDetailSchema>;
export type AdminReconciliationRun = z.infer<typeof AdminReconciliationRunSchema>;
export type AdminReconciliationDetail = z.infer<typeof AdminReconciliationDetailSchema>;
export type ReconciliationItem = AdminReconciliationDetail['items'][number];

/** The billing providers whose events `GET /billing/webhooks` lists. */
export const WEBHOOK_PROVIDERS = ['revenuecat', 'flutterwave'] as const;
/** `webhook_events.status` [SQL]. */
export const WEBHOOK_STATUSES = [
  'received',
  'processing',
  'processed',
  'failed',
  'ignored',
] as const;

export interface WebhookSearch {
  provider?: (typeof WEBHOOK_PROVIDERS)[number];
  status?: (typeof WEBHOOK_STATUSES)[number];
  oldest?: true;
}

export const webhookSearch = (raw: Record<string, unknown>): WebhookSearch => {
  const search: WebhookSearch = {};
  if (WEBHOOK_PROVIDERS.includes(raw.provider as never)) {
    search.provider = raw.provider as WebhookSearch['provider'];
  }
  if (WEBHOOK_STATUSES.includes(raw.status as never)) {
    search.status = raw.status as WebhookSearch['status'];
  }
  if (raw.oldest === true || raw.oldest === 'true') search.oldest = true;
  return search;
};

export const webhookQuery = (search: WebhookSearch, cursor?: string) => ({
  ...(search.provider ? { provider: search.provider } : {}),
  ...(search.status ? { status: search.status } : {}),
  sort: search.oldest ? 'received_at:asc' : 'received_at:desc',
  limit: 50,
  ...(cursor ? { cursor } : {}),
});

/**
 * Replay is for a failed, signed event only (`POST /billing/webhooks/{id}/replay`; P-0524): the
 * API refuses anything else, so the console offers it only there. Replaying twice changes nothing
 * the second time (the handler dedupes on the provider and event id).
 */
export const canReplay = (webhook: Pick<AdminWebhook, 'status' | 'signature_valid'>) =>
  webhook.status === 'failed' && webhook.signature_valid;

/** A reconciliation difference can be explained while it is open. */
export const canExplain = (item: Pick<ReconciliationItem, 'status'>) => item.status === 'open';

/** "Mark explained"'s note: what was found, 1 to 2,000 characters. */
export const NOTE_MAX = 2000;
export const noteOk = (note: string) => {
  const length = note.trim().length;
  return length >= 1 && length <= NOTE_MAX;
};

/** A drifted row: the cached and computed role or plan differ (the view lists only these). */
export const driftChanges = (row: DriftRow) => ({
  role: row.cached_role !== row.computed_role,
  plan: row.cached_plan !== row.computed_plan,
});

/** A webhook status's badge tone. */
export const webhookTone = (status: string): 'success' | 'error' | 'neutral' | 'warning' =>
  status === 'processed'
    ? 'success'
    : status === 'failed'
      ? 'error'
      : status === 'ignored'
        ? 'neutral'
        : 'warning';
