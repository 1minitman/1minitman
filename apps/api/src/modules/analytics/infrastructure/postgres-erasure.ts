import { analyticsEvents } from '@1minitman/db/schema';
import { eq } from 'drizzle-orm';
import type { AnalyticsErasure } from '../domain/ports';

// Rule 10 (GAP-MOD18-20, coordinator 10 Dec 2026; the owner may overrule): erasure deletes the
// member's rows, which were stored only on consent. The port is defined here and called by
// MOD-16's `erasure.run` in its own transaction; it is the only delete path for the table besides
// partition retention (rule 9).
export const createPostgresAnalyticsErasure = (): AnalyticsErasure => ({
  async eraseMember(tx, memberId) {
    const rows = await tx
      .delete(analyticsEvents)
      .where(eq(analyticsEvents.userId, memberId))
      .returning({ id: analyticsEvents.id });
    return rows.length;
  },
});
