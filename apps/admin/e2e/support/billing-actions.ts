import { answerBilling, MEMBER, WEB_SUB } from './billing';
import { problem, type FakeConsole } from './console-api';

// A19's subscription actions (P-0912) on the fake API: the ledger's web Gold plan, plus a web
// Premium plan paused by an admin and one paused by a suspension. Each action answers 202 the
// way P-0875's route does and, as `billing.sync` would once it applies, changes the row; a
// state the action does not apply to is 409. The plans list carries the API's rank. Made-up data.

export const ADMIN_PAUSED = '0191a2b3-c4d5-7e6f-8a9b-810000000011';
export const SUSPENDED = '0191a2b3-c4d5-7e6f-8a9b-810000000012';

const plans = [
  { code: 'free', rank: 0, grants_role: null, name_key: 'plan.free', is_active: true },
  { code: 'premium', rank: 1, grants_role: 'premium', name_key: 'plan.premium', is_active: true },
  { code: 'gold', rank: 2, grants_role: 'gold', name_key: 'plan.gold', is_active: true },
];

export const answerSubscriptionActions = (console: FakeConsole) => {
  const ledger = answerBilling(console);
  const web = ledger.subscriptions.find((item) => item.id === WEB_SUB)!;
  const paused = (id: string, reason: string) => ({
    ...web,
    id,
    plan: 'premium',
    provider_subscription_id: `47${id.slice(-2)}`,
    status: 'paused',
    paused_reason: reason,
  });
  const extra = [paused(ADMIN_PAUSED, 'admin'), paused(SUSPENDED, 'suspension')];
  for (const item of extra) {
    console.answer(`GET /admin/v1/billing/subscriptions/${item.id}`, () => ({
      status: 200,
      json: {
        subscription: item,
        events: [],
        grants: [],
        transactions: [],
        trial: null,
        lapse_choice: null,
      },
    }));
  }
  console.answer('GET /admin/v1/plans', () => ({ status: 200, json: { items: plans } }));

  const accepted = (id: string, action: string) => ({
    status: 202,
    json: {
      subscription_id: id,
      action,
      status: 'requested',
      hand_off_id: '0191a2b3-c4d5-7e6f-8a9b-850000000001',
      requested_at: '2026-12-23T12:00:00.000Z',
    },
  });
  for (const item of [web, ...extra] as Record<string, unknown>[]) {
    const id = item.id as string;
    const path = `POST /admin/v1/billing/subscriptions/${id}`;
    console.answer(`${path}/cancel`, () => {
      if (item.cancel_at_period_end && !item.scheduled_plan) return problem(409, 'illegal_state');
      item.cancel_at_period_end = true;
      item.scheduled_plan = null;
      item.scheduled_change_at = null;
      return accepted(id, 'cancel');
    });
    console.answer(`${path}/resume`, () => {
      if (!item.cancel_at_period_end) return problem(409, 'illegal_state');
      item.cancel_at_period_end = false;
      item.scheduled_plan = null;
      item.scheduled_change_at = null;
      return accepted(id, 'resume');
    });
    console.answer(`${path}/pause`, () => {
      if (item.status === 'paused') return problem(409, 'illegal_state');
      item.status = 'paused';
      item.paused_reason = 'admin';
      return accepted(id, 'pause');
    });
    console.answer(`${path}/unpause`, () => {
      if (item.paused_reason !== 'admin') return problem(409, 'illegal_state');
      item.status = 'active';
      item.paused_reason = null;
      return accepted(id, 'unpause');
    });
    console.answer(`${path}/change`, (body) => {
      const plan = (body as { plan?: string }).plan;
      if (item.plan !== 'gold' || plan !== 'premium') return problem(409, 'illegal_state');
      item.cancel_at_period_end = true;
      item.scheduled_plan = plan;
      item.scheduled_change_at = item.current_period_end;
      return accepted(id, 'change');
    });
  }
  return { ...ledger, web, member: MEMBER };
};
