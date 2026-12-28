/**
 * P-1058 (TRX-834; DB-06 §5 rule 1, "every purge calls has_legal_hold"): the purges that do not
 * check a legal hold, each with the reason it cannot or need not. Every other purge checks
 * `has_legal_hold()` for the subject it deletes. `hold-exempt.test.ts` keeps the names real.
 */
export const HOLD_EXEMPT: Readonly<Record<string, string>> = {
  'exports.admin.purge':
    "staff exports, not a member's data subject: a hold names a member, report, conversation, submission or application, never a console export",
  'notifications.unsubscribe_tokens':
    'a link token with no evidential value; the notification it came with is kept under its own rule',
  'waitlist.unsubscribe_tokens':
    'a waitlist link token with no evidential value; its entry is kept or removed under its own rule',
  'partitions.retain':
    'a hold cannot cover a whole monthly partition; the tables it drops (request samples and rollups, edge events, feed impressions) are telemetry kept for days, not evidence (coordinator, 26 Dec 2026: feed_impressions needs no per-row check)',
};
