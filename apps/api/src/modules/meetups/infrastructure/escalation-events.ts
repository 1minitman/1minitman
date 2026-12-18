import type { AdminStreamHub } from '../../../platform/realtime';
import type { EscalationEvents, EscalationWritten } from '../application/escalation-ports';
import { ESCALATION_PERMISSION } from '../domain/escalations';

// `escalation.created` and `escalation.updated` on MOD-00's admin hub (plan §4.2; ADM A15): the
// queue row, which carries no name, number or place, to holders of `safety.escalations`. The
// scope is the member's country; the hub's stream filter does not match scope yet
// (GAP-MOD01-20), so only global holders receive these until it does (coordinator, 15 Dec 2026).

export const escalationEvents = (hub: Pick<AdminStreamHub, 'publishToAll'>): EscalationEvents => {
  const publish = (type: 'escalation.created' | 'escalation.updated', w: EscalationWritten) =>
    hub.publishToAll({
      type,
      data: w.row,
      permission: ESCALATION_PERMISSION,
      scope: w.country ? { country: w.country } : {},
    });
  return {
    created: (w) => publish('escalation.created', w),
    updated: (w) => publish('escalation.updated', w),
  };
};
