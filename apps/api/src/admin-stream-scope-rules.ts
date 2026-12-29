import type { AdminStreamScopeRules } from './modules/admin-access';
import { escalationStreamVisible } from './modules/meetups';
import { reviewStreamVisible } from './modules/review-queue';
import { caseStreamVisible } from './modules/safety-cases';
import { ticketStreamVisible } from './modules/support';

/**
 * P-1236 (TRX-1010; GAP-MOD01-20): each module's own read rule for its admin stream broadcasts
 * (`scope.rule`), handed to MOD-01's stream filter by main.ts. Each is the function the module's
 * REST reads use for one row, so a scoped holder's stream carries what their reads show.
 */
export const ADMIN_STREAM_SCOPE_RULES: AdminStreamScopeRules = {
  cases: caseStreamVisible,
  review: reviewStreamVisible,
  tickets: ticketStreamVisible,
  escalations: escalationStreamVisible,
};
