import type { Tx } from '@1minitman/db';
import type { MemberRole } from '@1minitman/entitlements';
import type { Logger } from '../../../platform/logger';

// MOD-07-API-03 (P-0429, TRX-237): the daily spec-view quota (MOD-07 plan §4.3 rules 10 and 11;
// GAP-MOD07-07 as ruled by the coordinator, 12 Dec 2026).
//
// - A spec view is spent on the member's first reaction (Like, Somewhat or Pass) to a target in
//   the member's local day, through `spend_spec_view()` and its row lock, inside the reaction's
//   transaction. Opening a full profile does not spend; Undo and Rewind never refund.
// - `usage_counters` (`specs_viewed`, the day) is the authority. Redis
//   `quota:specs:{member_id}:{local_day}` is only the fast path for reads: a miss, a flush or an
//   error falls back to the database, so nothing is lost.
// - The deck (MOD-07-API-02) reads `remaining()` to serve at most that many unreacted cards, and
//   answers `402 quota_exhausted` with `capPayload()` at the cap.

/** The Black Badge upsell (1MM-STD-13 §5.1), for unverified roles at the cap. */
export const QUOTA_BLACK_BADGE_UPSELL = 'B0';
/** The Premium plan upsell, for verified Free (`ACTIVE`) at the cap (rule 11). */
export const QUOTA_PREMIUM_UPSELL = 'D15?plan=premium';

/** The day's count and cap; `limit` null means no daily limit (`CLASSIC`, `SUPER`). */
export interface QuotaSnapshot {
  used: number;
  limit: number | null;
}

/** `remaining` is null with no limit; never below 0 (a cap lowered mid-day). */
export interface QuotaState extends QuotaSnapshot {
  remaining: number | null;
}

/** The `402 quota_exhausted` extensions (registry: `upsell`, `limit`, `used`). */
export interface QuotaExhaustedDetails {
  upsell: string;
  limit: number;
  used: number;
}

/** The durable side, on PostgreSQL. */
export interface SpecViewLedger {
  /** `usage_counters` and `daily_spec_cap(role)`, in a member transaction of its own. */
  read(memberId: string, localDay: string): Promise<QuotaSnapshot>;
  /**
   * Takes the pair's advisory lock (the one `record_reaction()` takes), then answers whether the
   * actor already reacted to the target in `localDay` (so this reaction spends nothing).
   */
  reactedOn(tx: Tx, actorId: string, targetId: string, localDay: string): Promise<boolean>;
  /** `spend_spec_view()`: false at the cap, with nothing spent. */
  spend(tx: Tx, memberId: string, localDay: string): Promise<QuotaSnapshot & { allowed: boolean }>;
  /** `users.role`, for the upsell. */
  role(tx: Tx, memberId: string): Promise<MemberRole>;
}

/** The Redis fast path. Every call may reject (down, timeout): callers fall back or ignore it. */
export interface QuotaCache {
  /** Null on a miss. */
  get(memberId: string, localDay: string): Promise<QuotaSnapshot | null>;
  /** Never moves `used` backwards (writes after commit can arrive out of order). */
  put(memberId: string, localDay: string, snapshot: QuotaSnapshot): Promise<void>;
}

/** What the deck uses; there is deliberately no `spend()` (a profile open does not spend). */
export interface SpecQuota {
  remaining(memberId: string, localDay: string): Promise<QuotaState>;
  capPayload(member: { role: MemberRole; used: number; limit: number }): QuotaExhaustedDetails;
}

/** No Black Badge yet: `BASIC`, `PENDING_REVIEW`. */
export const unverifiedRole = (role: MemberRole): boolean =>
  role === 'BASIC' || role === 'PENDING_REVIEW';

/** Rule 11: Black Badge for unverified roles, Premium for verified Free. */
export const quotaUpsell = (role: MemberRole): string =>
  unverifiedRole(role) ? QUOTA_BLACK_BADGE_UPSELL : QUOTA_PREMIUM_UPSELL;

export const capPayload: SpecQuota['capPayload'] = ({ role, used, limit }) => ({
  upsell: quotaUpsell(role),
  limit,
  used,
});

export const quotaState = ({ used, limit }: QuotaSnapshot): QuotaState => ({
  used,
  limit,
  remaining: limit === null ? null : Math.max(limit - used, 0),
});

const atCap = ({ used, limit }: QuotaSnapshot) => limit !== null && used >= limit;

export interface SpecQuotaDeps {
  ledger: SpecViewLedger;
  cache: QuotaCache;
  logger: Logger;
}

const reason = (error: unknown) => (error instanceof Error ? error.message : 'unknown');

export const createSpecQuota = ({ ledger, cache, logger }: SpecQuotaDeps): SpecQuota => ({
  async remaining(memberId, localDay) {
    let cached: QuotaSnapshot | null = null;
    let cacheUp = true;
    try {
      cached = await cache.get(memberId, localDay);
    } catch (error) {
      cacheUp = false;
      logger.warn('spec quota cache unavailable, reading the database', { error: reason(error) });
    }
    // A cached cap is confirmed against the database: the member may have been verified or
    // upgraded since (a stale limit must not hold the deck shut), or the cap raised in A24.
    if (cached && !atCap(cached)) return quotaState(cached);
    const fresh = await ledger.read(memberId, localDay);
    if (cacheUp) {
      await cache.put(memberId, localDay, fresh).catch((error: unknown) => {
        logger.warn('spec quota cache not re-seeded', { error: reason(error) });
      });
    }
    return quotaState(fresh);
  },
  capPayload,
});
