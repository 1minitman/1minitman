import type { Tx } from '@1minitman/db';
import type { ScreenedEvent } from './events';

/** What the server sets on every row from the session, never from the body (rule 7). */
export interface MemberEventContext {
  platform: 'ios' | 'android' | 'web' | null;
  appVersion: string | null;
  locale: string | null;
  country: string | null;
  plan: 'free' | 'premium' | 'gold' | null;
}

/**
 * The store of `analytics_events`. Append-only (rule 9): it can only insert. Erasure is the
 * separate `AnalyticsErasure` port, for MOD-16 (rule 10).
 */
export interface EventStore {
  /** The member's current `analytics` consent is granted (rule 1; `v_current_consents`). */
  hasConsent(tx: Tx, memberId: string): Promise<boolean>;
  contextOf(tx: Tx, memberId: string, sessionId: string): Promise<MemberEventContext>;
  insert(
    tx: Tx,
    memberId: string,
    context: MemberEventContext,
    events: readonly ScreenedEvent[],
  ): Promise<number>;
}

/**
 * Ids already received, across retries (rule 8; TRX-173). `claim` returns the ids not seen
 * before and marks them seen; `release` forgets ids whose write failed, so a retry is stored.
 * Fails closed: a store that cannot answer throws `dependency_unavailable`.
 */
export interface SeenEvents {
  claim(memberId: string, ids: readonly string[]): Promise<Set<string>>;
  release(memberId: string, ids: readonly string[]): Promise<void>;
}

/**
 * `analytics.batch_max_events` (GAP-MOD18-18): the most events one batch may hold, or null while
 * the owner has not set it, when every batch answers 503.
 */
/** Where the batch maximum is read: the remote-config reader (`analytics.batch_max_events`). */
export interface BatchMaxSource {
  get(key: 'analytics.batch_max_events'): Promise<unknown>;
}

export interface BatchLimit {
  max(): Promise<number | null>;
}

/** Rule 10: erasure deletes the member's rows (GAP-MOD18-20); called by MOD-16's `erasure.run`. */
export interface AnalyticsErasure {
  eraseMember(tx: Tx, memberId: string): Promise<number>;
}
