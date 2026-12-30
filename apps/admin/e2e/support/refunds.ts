import { answerBilling, LATE_TX, MEMBER, UNMATCHED_TX, UPGRADE_TX } from './billing';
import { permitted, problem, type FakeConsole } from './console-api';

// A20 (P-0890) on the fake API, beside A19's ledger (`answerBilling`: the web Gold upgrade of
// $9.75 is refundable; the App Store renewal is Apple's). Refunds: one waiting for approval, one
// failed at the provider, one a system store refund. Disputes: one needing a response with its
// evidence not yet built, one lost. A refund request answers 202 with an approval; building the
// evidence fills the sections (communications not recorded); a decline or acceptance decides the
// dispute once. Made-up data.

export const PENDING_REFUND = '0191a2b3-c4d5-7e6f-8a9b-860000000001';
export const FAILED_REFUND = '0191a2b3-c4d5-7e6f-8a9b-860000000002';
export const STORE_REFUND = '0191a2b3-c4d5-7e6f-8a9b-860000000003';
export const OPEN_DISPUTE = '0191a2b3-c4d5-7e6f-8a9b-890000000001';
export const LOST_DISPUTE = '0191a2b3-c4d5-7e6f-8a9b-890000000002';
export const APPROVAL = '0191a2b3-c4d5-7e6f-8a9b-880000000002';
export const ADMIN = '0191a2b3-c4d5-7e6f-8a9b-8a0000000077';

const refund = (over: { id: string } & Record<string, unknown>) => ({
  public_ref: 'RF-1001',
  transaction_id: UPGRADE_TX,
  amount_usd_cents: 500,
  reason: 'customer_request',
  status: 'pending_approval',
  initiated_by: 'admin',
  admin_id: ADMIN,
  approval_id: APPROVAL,
  provider_refund_id: null,
  access_action: 'keep_until_period_end',
  failure_message: null,
  attempts: 0,
  store_guided: false,
  attention: null,
  created_at: '2026-12-23T10:00:00.000Z',
  completed_at: null,
  ...over,
});

const SECTIONS = [
  ['receipt', true, { invoice: 'INV-2026-0042', amount_usd: '9.75' }],
  ['terms', true, { terms_version: '3.1', accepted_at: '2026-12-01' }],
  ['refund_policy', true, { version: '2.0' }],
  ['service', true, { grant_days: 14, specs_sent: 6, messages_sent: 41 }],
  ['purchase_context', true, { country: 'NG' }],
  ['three_ds', true, { result: 'authenticated' }],
  ['communications', false, {}],
] as const;

export const answerRefunds = (console: FakeConsole, { dueInHours = 30 } = {}) => {
  const ledger = answerBilling(console);
  const refunds = [
    refund({ id: PENDING_REFUND }),
    refund({
      id: FAILED_REFUND,
      public_ref: 'RF-1000',
      status: 'failed',
      approval_id: '0191a2b3-c4d5-7e6f-8a9b-880000000001',
      failure_message: 'Transaction already refunded at the provider',
      attempts: 3,
      created_at: '2026-12-22T10:00:00.000Z',
    }),
    refund({
      id: STORE_REFUND,
      public_ref: 'RF-0999',
      reason: 'store_refund',
      status: 'succeeded',
      initiated_by: 'system',
      admin_id: null,
      approval_id: null,
      access_action: null,
      created_at: '2026-12-21T10:00:00.000Z',
      completed_at: '2026-12-21T10:00:00.000Z',
    }),
  ];
  const dispute = (over: { id: string } & Record<string, unknown>) => ({
    transaction_id: UPGRADE_TX,
    user_id: MEMBER,
    provider_dispute_id: 'FLW-CB-7781',
    reason: 'fraudulent',
    amount_usd_cents: 975,
    status: 'needs_response',
    evidence_due_by: new Date(Date.now() + dueInHours * 3_600_000).toISOString(),
    overdue: dueInHours < 0,
    evidence_submitted_at: null,
    closed_at: null,
    decision: null,
    decided_by: null,
    decided_at: null,
    created_at: '2026-12-22T08:00:00.000Z',
    ...over,
  });
  const disputes: Record<string, unknown>[] = [
    dispute({ id: OPEN_DISPUTE }),
    dispute({
      id: LOST_DISPUTE,
      provider_dispute_id: 'FLW-CB-7702',
      status: 'lost',
      evidence_due_by: null,
      closed_at: '2026-12-20T08:00:00.000Z',
      decision: 'declined',
      decided_by: ADMIN,
      decided_at: '2026-12-18T08:00:00.000Z',
      created_at: '2026-12-15T08:00:00.000Z',
    }),
  ];
  const evidence = new Map<string, unknown[]>();

  console.answer('GET /admin/v1/billing/refunds', (_body, _state, _path, query) => {
    const status = query.get('status');
    const tx = query.get('transaction_id');
    return {
      status: 200,
      json: {
        items: refunds.filter(
          (item) => (!status || item.status === status) && (!tx || item.transaction_id === tx),
        ),
      },
    };
  });
  for (const item of refunds) {
    console.answer(`GET /admin/v1/billing/refunds/${item.id}`, () => ({ status: 200, json: item }));
  }
  console.answer('POST /admin/v1/billing/refunds', (body, state) => {
    const refused = permitted(state, 'billing.refund');
    if (refused) return refused;
    // P-1301: an unmatched renewal is refunded only with the admin's confirmation.
    const sent = body as { transaction_id?: string; confirm_unmatched_renewal?: boolean };
    if (
      (sent.transaction_id === UNMATCHED_TX || sent.transaction_id === LATE_TX) &&
      sent.confirm_unmatched_renewal !== true
    )
      return problem(409, 'renewal_unmatched_review');
    return {
      status: 202,
      json: {
        approval_id: '0191a2b3-c4d5-7e6f-8a9b-880000000009',
        status: 'pending',
        expires_at: new Date(Date.now() + 48 * 3_600_000).toISOString(),
      },
    };
  });

  console.answer('GET /admin/v1/billing/disputes', (_body, _state, _path, query) => {
    const status = query.get('status');
    return {
      status: 200,
      json: {
        items: disputes.filter((item) => !status || item.status === status),
      },
    };
  });
  const detail = (item: Record<string, unknown>) => ({
    ...item,
    evidence: evidence.get(item.id as string) ?? [],
    transaction: {
      kind: 'upgrade',
      status: 'disputed',
      amount_usd_cents: 975,
      product_code: 'gold_monthly',
      occurred_at: '2026-12-20T09:05:00.000Z',
    },
  });
  for (const item of disputes) {
    const id = item.id as string;
    console.answer(`GET /admin/v1/billing/disputes/${id}`, () => ({
      status: 200,
      json: detail(item),
    }));
    console.answer(`POST /admin/v1/billing/disputes/${id}/evidence-pack`, (_body, state) => {
      const refused = permitted(state, 'billing.disputes');
      if (refused) return refused;
      if (item.decision) return problem(409, 'already_decided');
      evidence.set(
        id,
        SECTIONS.map(([key, recorded, facts]) => ({ key, recorded, included: recorded, facts })),
      );
      return { status: 200, json: detail(item) };
    });
    const decide = (decision: 'accepted' | 'declined') => () => {
      if (item.decision) return problem(409, 'already_decided');
      Object.assign(item, {
        decision,
        decided_by: ADMIN,
        decided_at: new Date().toISOString(),
        status: decision === 'accepted' ? 'closed' : 'under_review',
        evidence_submitted_at: decision === 'declined' ? new Date().toISOString() : null,
      });
      return { status: 202, json: item };
    };
    console.answer(`POST /admin/v1/billing/disputes/${id}/submit`, decide('declined'));
    console.answer(`POST /admin/v1/billing/disputes/${id}/accept`, decide('accepted'));
  }
  return { ...ledger, refunds, disputes };
};
