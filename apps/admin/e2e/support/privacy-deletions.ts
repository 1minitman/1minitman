import { problem, type FakeConsole } from './console-api';

// A36's Deletions tab (P-1418) on the fake API: made-up `account_deletions` rows as
// `GET /admin/v1/privacy/deletions` answers them (P-1406's `objects_pending`, the hold state, the
// LH reference only for an admin who also holds `privacy.legal_holds`). Filtered by `status`;
// unfiltered, the first page has three rows and `next_cursor` "page-2". "Erase now" (P-1445):
// `ERASABLE` needs a step-up and is then accepted; `REFUSED` is 409 `illegal_state`.

export const ERASING_MEMBER = '0191a2b3-c4d5-7e6f-8a9b-de1e00000001';

const at = (day: number) => `2026-12-${String(day).padStart(2, '0')}T10:00:00.000Z`;

type Row = Record<string, unknown> & { id: string; status: string };

const row = (n: number, over: Partial<Row>): Row => ({
  id: `0191a2b3-c4d5-7e6f-8a9b-de1d0000000${n}`,
  user_id: `0191a2b3-c4d5-7e6f-8a9b-de1e0000000${n}`,
  status: 'scheduled',
  source: 'member',
  requested_at: at(1),
  scheduled_for: at(15),
  reminder_sent_at: null,
  cancelled_at: null,
  executed_at: null,
  store_cancel_warned: false,
  web_billing_cancelled_at: null,
  objects_pending: 0,
  has_legal_hold: false,
  ...over,
});

export const DELETIONS: Row[] = [
  row(1, {
    status: 'executed',
    executed_at: at(15),
    reminder_sent_at: at(8),
    objects_pending: 2,
    has_legal_hold: true,
  }),
  row(2, { status: 'executed', executed_at: at(16), source: 'privacy_request' }),
  row(3, {
    scheduled_for: at(30),
    reminder_sent_at: at(23),
    store_cancel_warned: true,
    web_billing_cancelled_at: at(16),
  }),
  row(4, { status: 'cancelled', cancelled_at: at(5), source: 'admin_duplicate' }),
  row(5, { status: 'failed', source: 'admin_erase' }),
  row(6, { has_legal_hold: true }),
];

/** Scheduled, no hold: "Erase now" asks for a step-up, then is accepted (202). */
export const ERASABLE = '0191a2b3-c4d5-7e6f-8a9b-de1e00000003';
/** Failed, no hold: "Erase now" is refused with 409 `illegal_state` (onboarding, say). */
export const REFUSED = '0191a2b3-c4d5-7e6f-8a9b-de1e00000005';
export const ERASE_APPROVAL = '0191a2b3-c4d5-7e6f-8a9b-de1a00000001';

export const answerDeletions = (console: FakeConsole) => {
  console.answer('GET /admin/v1/privacy/deletions', (_body, state, _path, query) => {
    const seesRef = state.permissions.includes('privacy.legal_holds');
    const shown = (item: Row) =>
      item.has_legal_hold && seesRef ? { ...item, legal_hold_ref: 'LH-007' } : item;
    const status = query.get('status');
    const cursor = query.get('cursor');
    const all = status ? DELETIONS.filter((item) => item.status === status) : DELETIONS;
    const items = status ? all : cursor === 'page-2' ? all.slice(3) : all.slice(0, 3);
    const next = !status && cursor !== 'page-2' ? 'page-2' : null;
    return {
      status: 200,
      json: {
        items: items.map(shown),
        next_cursor: next,
        prev_cursor: cursor ? 'page-1' : null,
        has_more: next !== null,
      },
    };
  });
};

export const answerEraseNow = (console: FakeConsole) => {
  console.answer(`POST /admin/v1/privacy/deletions/${ERASABLE}/erase-now`, (_body, state) =>
    state.calls.some((call) => call.path === '/admin/v1/auth/step-up')
      ? {
          status: 202,
          json: {
            approval_id: ERASE_APPROVAL,
            status: 'pending',
            expires_at: new Date(Date.now() + 72 * 3_600_000).toISOString(),
          },
        }
      : problem(403, 'reauth_required', { permission: 'users.erase' }),
  );
  console.answer(`POST /admin/v1/privacy/deletions/${REFUSED}/erase-now`, () =>
    problem(409, 'illegal_state'),
  );
};
