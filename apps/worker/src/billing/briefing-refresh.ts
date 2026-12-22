import type { Database } from '@1minitman/db';

// `briefing.refresh` (MOD-10-WRK-02, P-0526; plan §4.2, §4.3 rule 21, §8 row 13; TRX-313). Daily
// (`0 9 * * *`, migration 0113). GD3's cross-border safety briefing is refreshed every
// `gold.briefing_refresh_months` [TR §8.2]: each tick's `expires_at` is written from that key
// (P-0514). For a Gold member (`users.role = 'SUPER'`) whose newest tick has expired, the Gold
// flow's `safety_briefing` step (`upgrade_progress`) is taken away, so the stepper shows GD3
// again ("only steps not yet done are shown" [SQL upgrade_progress]). A new tick records the step
// again (P-0514), so each expired tick is acted on once.
// No notification template asks the member to redo the briefing, and its copy is the owner's
// (GAP-MOD10-87): nothing is sent until one is seeded.

export interface BriefingRefreshOutcome {
  reopened: number;
}

export const runBriefingRefresh = async (
  database: Database,
  {
    now: clock = () => new Date(),
    onlyUsers,
  }: {
    now?: () => Date;
    /** Tests only: consider these members and no others (the suites share a database). */
    onlyUsers?: readonly string[];
  } = {},
): Promise<BriefingRefreshOutcome> => {
  const at = clock().toISOString();
  const scoped = onlyUsers
    ? database.sql`AND p.user_id = ANY(${`{${onlyUsers.join(',')}}`}::uuid[])`
    : database.sql``;
  const reopened = await database.sql<{ user_id: string }[]>`
    DELETE FROM upgrade_progress p
     USING users u
     WHERE u.id = p.user_id AND u.role = 'SUPER' AND u.deleted_at IS NULL
       AND p.flow = 'gold' AND p.step = 'safety_briefing' ${scoped}
       AND (SELECT a.expires_at FROM safety_briefing_acks a
             WHERE a.user_id = p.user_id
             ORDER BY a.acknowledged_at DESC, a.id DESC LIMIT 1) <= ${at}::timestamptz
    RETURNING p.user_id::text AS user_id`;
  return { reopened: reopened.length };
};
