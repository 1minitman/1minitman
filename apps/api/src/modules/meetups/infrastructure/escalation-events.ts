import type { AdminStreamHub } from '../../../platform/realtime';
import type { EscalationEvents, EscalationWritten } from '../application/escalation-ports';
import { ESCALATION_PERMISSION } from '../domain/escalations';

// `escalation.created` and `escalation.updated` on MOD-00's admin hub (plan §4.2; ADM A15): the
// queue row, which carries no name, number or place, to holders of `safety.escalations`. Scoped by
// the escalation as A15's reads match it (P-1236, TRX-1010; `escalationStreamVisible`): the
// member's country and city, and the assignee.

export const escalationEvents = (hub: Pick<AdminStreamHub, 'publishToAll'>): EscalationEvents => {
  const publish = (type: 'escalation.created' | 'escalation.updated', w: EscalationWritten) =>
    hub.publishToAll({
      type,
      data: w.row,
      permission: ESCALATION_PERMISSION,
      scope: {
        rule: 'escalations',
        ...(w.country ? { country: w.country } : {}),
        ...(w.city ? { city: w.city } : {}),
        ...(w.assignedAdminId ? { owner: w.assignedAdminId } : {}),
      },
    });
  return {
    created: (w) => publish('escalation.created', w),
    updated: (w) => publish('escalation.updated', w),
  };
};
