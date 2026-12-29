import type { AdminTrialSchema } from '@1minitman/contracts';
import type { z } from 'zod';

// Admin spec A21 "Trials" (MOD-10-ADM-03, P-1226; TRX-1000): the app's trial rows (`trials`),
// newest first, as `GET /admin/v1/trials` pages them, for one member when `user_id` is set. A store
// trial that `billing.sync` flagged has no row here; A19's subscriptions show it (P-1203). Pure:
// the page and its tests share it.

export type AdminTrial = z.infer<typeof AdminTrialSchema>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (value: string) => UUID.test(value.trim());

export interface TrialSearch {
  user_id?: string;
}

/** `/revenue/trials` search: a member's id when it is a UUID, nothing else. */
export const trialSearch = (raw: Record<string, unknown>): TrialSearch =>
  typeof raw.user_id === 'string' && UUID.test(raw.user_id) ? { user_id: raw.user_id } : {};

export const TRIAL_PAGE_SIZE = 50;

/** What `GET /admin/v1/trials` reads: newest first, the member, the page. */
export const trialQuery = (search: TrialSearch, cursor?: string) => ({
  sort: 'started_at:desc' as const,
  limit: TRIAL_PAGE_SIZE,
  ...(search.user_id ? { user_id: search.user_id } : {}),
  ...(cursor ? { cursor } : {}),
});

export type TrialStatus = 'converted' | 'cancelled' | 'active' | 'ended';

/**
 * Where a trial stands: converted to a paid plan, cancelled, still running, or ended without
 * either. A conversion or cancellation has its own time; otherwise its end decides.
 */
export const trialStatus = (
  trial: Pick<AdminTrial, 'converted_at' | 'cancelled_at' | 'ends_at'>,
  now = Date.now(),
): TrialStatus => {
  if (trial.converted_at) return 'converted';
  if (trial.cancelled_at) return 'cancelled';
  return Date.parse(trial.ends_at) > now ? 'active' : 'ended';
};
