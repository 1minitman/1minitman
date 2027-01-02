import type { FakeConsole } from './console-api';

// A36's read tabs (P-1450) on the fake API: made-up exports (filtered by `status`; unfiltered the
// first page has two rows and `next_cursor` "page-2"), consent counts (by `kind`) and one member's
// consents, the retention registry with one failing check, and biometric counts. Counts and dates
// only; every row is synthetic.

export const CONSENT_MEMBER = '0191a2b3-c4d5-7e6f-8a9b-c0c0c0000001';
const at = (day: number) => `2026-12-${String(day).padStart(2, '0')}T10:00:00.000Z`;

const exportRow = (n: number, over: Record<string, unknown>) => ({
  id: `0191a2b3-c4d5-7e6f-8a9b-e0e000000${String(n).padStart(3, '0')}`,
  user_id: `0191a2b3-c4d5-7e6f-8a9b-e0e100000${String(n).padStart(3, '0')}`,
  status: 'ready',
  requested_on: '2026-12-20',
  requested_at: at(20),
  ready_at: at(20),
  bytes: '4300',
  link_expires_at: at(21),
  downloaded_at: null,
  error: null,
  privacy_request_id: null,
  privacy_request_ref: null,
  ...over,
});

export const EXPORTS = [
  exportRow(1, {
    privacy_request_id: '0191a2b3-c4d5-7e6f-8a9b-e0e2000000a1',
    privacy_request_ref: 'PR-12',
  }),
  exportRow(2, {
    status: 'failed',
    ready_at: null,
    bytes: null,
    link_expires_at: null,
    error: 'Build timed out',
  }),
  exportRow(3, { status: 'held', ready_at: null, bytes: null, link_expires_at: null }),
];

const AGGREGATES = [
  { kind: 'marketing', version: '1', action: 'granted', members: 120 },
  { kind: 'marketing', version: '1', action: 'withdrawn', members: 14 },
  { kind: 'biometric', version: '2', action: 'granted', members: 88 },
];

export const answerPrivacyReads = (console: FakeConsole) => {
  answerPrivacyRequests(console);
  console.answer('GET /admin/v1/privacy/exports', (_body, _state, _path, query) => {
    const status = query.get('status');
    const cursor = query.get('cursor');
    const all = status ? EXPORTS.filter((row) => row.status === status) : EXPORTS;
    const items = status ? all : cursor === 'page-2' ? all.slice(2) : all.slice(0, 2);
    const next = !status && cursor !== 'page-2' ? 'page-2' : null;
    return {
      status: 200,
      json: {
        items,
        next_cursor: next,
        prev_cursor: cursor ? 'page-1' : null,
        has_more: next !== null,
      },
    };
  });
  console.answer('GET /admin/v1/privacy/consents', (_body, _state, _path, query) => {
    const kind = query.get('kind');
    const userId = query.get('user_id');
    if (userId && userId !== CONSENT_MEMBER) {
      return { status: 404, json: { reason: 'not_found', status: 404 } };
    }
    return {
      status: 200,
      json: {
        aggregates: kind ? AGGREGATES.filter((row) => row.kind === kind) : AGGREGATES,
        member: userId
          ? {
              user_id: userId,
              current: [
                {
                  kind: 'marketing',
                  action: 'withdrawn',
                  version: '1',
                  document: null,
                  created_at: at(18),
                  erase_by: null,
                },
              ],
              history: {
                items: [
                  {
                    id: '0191a2b3-c4d5-7e6f-8a9b-c0c0c00000d1',
                    kind: 'marketing',
                    action: 'withdrawn',
                    version: '1',
                    document: null,
                    screen_code: 'PM2',
                    ip: '102.89.*.*',
                    user_agent: 'Mozilla/5.0 (…)',
                    created_at: at(18),
                  },
                ],
                next_cursor: null,
                prev_cursor: null,
                has_more: false,
              },
            }
          : null,
      },
    };
  });
  console.answer('GET /admin/v1/privacy/retention', () => ({
    status: 200,
    json: {
      runs_available: true,
      rules: [
        {
          id: 'chat_media',
          data: 'Chat media',
          kept_for: '30 days after the chat ends',
          then: 'Deleted',
          source: 'TR §16.1',
          jobs: [
            {
              name: 'media.expiry',
              schedule: 'Daily 03:00',
              cron: '0 3 * * *',
              next_run: '2027-01-02T03:00:00.000Z',
              last_run: { state: 'completed', created_on: at(31), completed_on: at(31) },
              failures_7d: 0,
              rows_affected: 42,
            },
          ],
        },
      ],
      checks: [
        {
          id: 'expired_media',
          description: 'No chat media kept past its period',
          threshold_source: 'Our proposal (GAP-MOD16-57)',
          count: 0,
          result: 'pass',
        },
        {
          id: 'unpurged_exports',
          description: 'No export file kept past its link',
          threshold_source: 'Our proposal (GAP-MOD16-57)',
          count: 3,
          result: 'fail',
        },
      ],
    },
  }));
  console.answer('GET /admin/v1/privacy/biometrics', () => ({
    status: 200,
    json: {
      templates: { active: 310, deleted: 25, retained_for_ban: 2 },
      withdrawals_30d: { total: 6, completed: 5 },
      sessions_awaiting_video_deletion: 1,
      ndpc_registration: null,
    },
  }));
};

export const REQUEST_MEMBER = '0191a2b3-c4d5-7e6f-8a9b-f0f000000001';
const request = (n: number, over: Record<string, unknown>) => ({
  id: `0191a2b3-c4d5-7e6f-8a9b-f0f10000000${n}`,
  public_ref: `PR-${n}`,
  kind: 'access',
  field: null,
  status: 'open',
  source: 'app',
  user_id: null,
  contact_email: null,
  contact_email_masked: true,
  contact_submission_id: null,
  identity_verified_at: null,
  due_at: '2027-01-12T13:00:00.000Z',
  created_at: at(13),
  completed_at: null,
  handled_by: null,
  notes: null,
  rejection_reason: null,
  evidence_count: 0,
  deletion_id: null,
  ...over,
});

/** P-1451: on 31 Dec 2026 12:00, PR-1 is 12 days away, PR-2 overdue by 3 days, PR-3 closed. */
export const REQUESTS = [
  request(1, { kind: 'erase_account', user_id: REQUEST_MEMBER }),
  request(2, {
    kind: 'object',
    status: 'in_progress',
    source: 'web_form',
    contact_email: 'a***@e***.test',
    due_at: '2026-12-28T12:00:00.000Z',
  }),
  request(3, {
    kind: 'rectify',
    field: 'birth_date',
    status: 'completed',
    source: 'email',
    completed_at: at(20),
  }),
];

export const answerPrivacyRequests = (console: FakeConsole) => {
  console.answer('GET /admin/v1/privacy/requests', (_body, _state, _path, query) => {
    const now = Date.parse('2026-12-31T12:00:00.000Z');
    const items = REQUESTS.filter(
      (row) =>
        (!query.get('status') || row.status === query.get('status')) &&
        (!query.get('kind') || row.kind === query.get('kind')) &&
        (!query.get('source') || row.source === query.get('source')) &&
        (!query.get('user_id') || row.user_id === query.get('user_id')) &&
        (query.get('overdue') !== 'true' ||
          ((row.status === 'open' || row.status === 'in_progress') &&
            Date.parse(row.due_at) < now)),
    );
    return { status: 200, json: { items, next_cursor: null, prev_cursor: null, has_more: false } };
  });
};
