import { problem, type FakeConsole } from './console-api';

// A19's operations (P-0911) on the fake API: one member drifted (cached basic, computed premium);
// three billing events (a failed signed one, a failed unsigned one, a processed one); one
// reconciliation run with an open difference and an explained one. The writes answer as the API
// does: replay a failed signed event (else 409), re-sync a drifted member (the row then leaves),
// explain an open difference (else 409). Made-up data.

export const DRIFTED = '0191a2b3-c4d5-7e6f-8a9b-8d00000d1f71';
export const FAILED_HOOK = '0191a2b3-c4d5-7e6f-8a9b-840000000001';
export const UNSIGNED_HOOK = '0191a2b3-c4d5-7e6f-8a9b-840000000002';
export const DONE_HOOK = '0191a2b3-c4d5-7e6f-8a9b-840000000003';
export const RUN = '0191a2b3-c4d5-7e6f-8a9b-850000000001';
export const OPEN_ITEM = '0191a2b3-c4d5-7e6f-8a9b-860000000001';
export const EXPLAINED_ITEM = '0191a2b3-c4d5-7e6f-8a9b-860000000002';
export const MISSING = '0191a2b3-c4d5-7e6f-8a9b-840000000099';
const OUR_TX = '0191a2b3-c4d5-7e6f-8a9b-820000000001';

const hook = (over: { id: string } & Record<string, unknown>) => ({
  provider: 'flutterwave',
  event_id: 'flw-evt-1001',
  event_type: 'charge.completed',
  signature_valid: true,
  status: 'processed',
  attempts: 1,
  last_error: null,
  permanent: false,
  received_at: '2026-12-22T10:00:00.000Z',
  processed_at: '2026-12-22T10:00:02.000Z',
  ...over,
});

export const answerBillingOps = (console: FakeConsole) => {
  const drift = [
    {
      user_id: DRIFTED,
      cached_role: 'basic',
      computed_role: 'premium',
      cached_plan: null as string | null,
      computed_plan: 'premium' as string | null,
    },
  ];
  const webhooks = [
    hook({
      id: FAILED_HOOK,
      event_id: 'flw-evt-1003',
      status: 'failed',
      attempts: 3,
      last_error: 'verify_timeout',
      received_at: '2026-12-23T08:00:00.000Z',
      processed_at: null,
    }),
    hook({
      id: UNSIGNED_HOOK,
      provider: 'revenuecat',
      event_id: 'rc-evt-77',
      event_type: 'RENEWAL',
      signature_valid: false,
      status: 'failed',
      last_error: 'bad_signature',
      permanent: true,
      received_at: '2026-12-22T12:00:00.000Z',
      processed_at: null,
    }),
    hook({ id: DONE_HOOK }),
  ];
  const run = {
    id: RUN,
    provider: 'flutterwave',
    range_from: '2026-12-22T00:00:00.000Z',
    range_to: '2026-12-23T00:00:00.000Z',
    status: 'succeeded',
    matched: 41,
    missing_ours: 1,
    missing_provider: 0,
    amount_mismatch: 1,
    status_mismatch: 0,
    started_at: '2026-12-23T03:00:00.000Z',
    finished_at: '2026-12-23T03:00:09.000Z',
  };
  const items = [
    {
      id: OPEN_ITEM,
      kind: 'missing_ours',
      provider_transaction_id: 'flw-990001',
      transaction_id: null as string | null,
      status: 'open',
      note: null as string | null,
      explained_at: null as string | null,
    },
    {
      id: EXPLAINED_ITEM,
      kind: 'amount_mismatch',
      provider_transaction_id: 'flw-881234',
      transaction_id: OUR_TX as string | null,
      status: 'explained',
      note: 'Rounded by the provider' as string | null,
      explained_at: '2026-12-23T09:00:00.000Z' as string | null,
    },
  ];
  const page = (list: unknown[]) => ({
    status: 200,
    json: { items: list, next_cursor: null, prev_cursor: null, has_more: false },
  });

  console.answer('GET /admin/v1/billing/drift', () => ({
    status: 200,
    json: { items: drift, truncated: false },
  }));
  console.answer(`POST /admin/v1/billing/drift/${DRIFTED}/resync`, () => {
    drift.splice(0, drift.length);
    return {
      status: 200,
      json: {
        user_id: DRIFTED,
        role_before: 'basic',
        role_after: 'premium',
        store_resync: 'requested',
      },
    };
  });

  console.answer('GET /admin/v1/billing/webhooks', (_body, _state, _path, query) => {
    const list = webhooks
      .filter((w) => !query.get('provider') || w.provider === query.get('provider'))
      .filter((w) => !query.get('status') || w.status === query.get('status'))
      .sort((a, b) =>
        query.get('sort') === 'received_at:asc'
          ? a.received_at.localeCompare(b.received_at)
          : b.received_at.localeCompare(a.received_at),
      );
    return page(list);
  });
  for (const w of webhooks) {
    console.answer(`GET /admin/v1/billing/webhooks/${w.id}`, () => ({
      status: 200,
      json: {
        webhook: w,
        payload: { event: w.event_type, data: { id: w.event_id, customer: { email: '***' } } },
        attempt_log:
          w.status === 'failed' ? [{ at: '2026-12-23T08:00:01.000Z', error: w.last_error }] : [],
      },
    }));
    console.answer(`POST /admin/v1/billing/webhooks/${w.id}/replay`, () => {
      if (!(w.status === 'failed' && w.signature_valid)) return problem(409, 'illegal_state');
      w.status = 'received';
      w.last_error = null;
      return { status: 200, json: { id: w.id, status: 'received' } };
    });
  }
  console.answer(`GET /admin/v1/billing/webhooks/${MISSING}`, () => problem(404, 'not_found'));

  console.answer('GET /admin/v1/billing/reconciliation', () => page([run]));
  console.answer(`GET /admin/v1/billing/reconciliation/${RUN}`, () => ({
    status: 200,
    json: { run, items },
  }));
  for (const item of items) {
    console.answer(`POST /admin/v1/billing/reconciliation/items/${item.id}/explain`, (body) => {
      if (item.status !== 'open') return problem(409, 'illegal_state');
      item.status = 'explained';
      item.note = (body as { note: string }).note;
      item.explained_at = '2026-12-23T16:00:00.000Z';
      return {
        status: 200,
        json: {
          id: item.id,
          status: 'explained',
          note: item.note,
          explained_at: item.explained_at,
        },
      };
    });
  }
  return { drift, webhooks, items };
};
