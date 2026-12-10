import { ADMIN_ID, OTHER_ADMIN_ID, type FakeConsole } from './console-api';
import { APPROVAL } from './approvals';
import { ROLE } from './rbac';

// Made-up audit rows for the A07 pages (MOD-01-ADM-05a). Times are fixed instants; the spec
// runs in Africa/Lagos (UTC+1) so the shown times are stable.

export const ROW = {
  approve: { created_at: '2026-11-19T19:58:02.000Z', id: '44812' },
  reveal: { created_at: '2026-11-19T19:58:40.000Z', id: '44813' },
  job: { created_at: '2026-11-19T01:30:00.000Z', id: '44790' },
  fresh: { created_at: '2026-11-19T20:13:00.000Z', id: '44820' },
};

const HASH = (tail: string) => `${'4b1d'}${'0'.repeat(52)}${tail}`;

export interface AuditRowFixture {
  id: string;
  created_at: string;
  actor_kind: string;
  admin_id: string | null;
  admin_display_name: string | null;
  session_id: string | null;
  permission_key: string | null;
  action: string;
  target_type: string;
  target_id: string | null;
  reason: string | null;
  approval_id: string | null;
  ip: string | null;
  user_agent: string | null;
  request_id: string | null;
}

const entry = (
  over: Partial<AuditRowFixture> &
    Pick<AuditRowFixture, 'id' | 'created_at' | 'action' | 'target_type'>,
): AuditRowFixture => ({
  actor_kind: 'admin',
  admin_id: OTHER_ADMIN_ID,
  admin_display_name: 'Bola Admin',
  session_id: '00000000-0000-4000-8000-0000000005e5',
  permission_key: null,
  target_id: null,
  reason: null,
  approval_id: null,
  ip: '203.0.113.21',
  user_agent: 'Edge on Windows',
  request_id: 'req_7Hk2Q91c',
  ...over,
});

export const auditRows = () => [
  entry({
    ...ROW.fresh,
    action: 'approval.request',
    target_type: 'admin_approval',
    target_id: APPROVAL.rename,
    approval_id: APPROVAL.rename,
    permission_key: 'roles.manage',
    reason: 'Night-shift bans go to a Trust & Safety lead from 23 Nov',
  }),
  entry({
    ...ROW.reveal,
    action: 'member.pii.reveal',
    target_type: 'users',
    target_id: 'usr_01JD8Q7d10',
    permission_key: 'users.pii.read',
    reason: 'Safety escalation SE-312: calling back',
    admin_id: ADMIN_ID,
    admin_display_name: 'Ada Admin',
  }),
  entry({
    ...ROW.approve,
    action: 'role.update',
    target_type: 'admin_role',
    target_id: ROLE.reviewer,
    approval_id: APPROVAL.rename,
    permission_key: 'roles.manage',
    reason: 'Rename for the Accra team',
  }),
  entry({
    ...ROW.job,
    actor_kind: 'system',
    admin_id: null,
    admin_display_name: null,
    session_id: null,
    action: 'approval.expire',
    target_type: 'admin_approval',
    target_id: APPROVAL.expired,
    ip: null,
    user_agent: null,
    request_id: null,
  }),
];

type Row = AuditRowFixture;

const detail = (row: Row, chain: 'verified' | 'broken' | 'unchecked') => ({
  ...row,
  before: row.action === 'role.update' ? { name: 'Reviewer', status: 'active' } : null,
  after: row.action === 'role.update' ? { name: 'Accra reviewer', status: 'active' } : {},
  chain_seq: '90412',
  prev_hash: HASH('77ab'),
  row_hash: HASH('e92a'),
  chain: {
    status: chain,
    run_id: chain === 'unchecked' ? null : '00000000-0000-4000-8000-0000000c4a17',
    checked_at: chain === 'unchecked' ? null : '2026-11-19T01:30:00.000Z',
  },
});

export const chainRun = (result: 'ok' | 'broken' | 'failed' | null) => ({
  id: '00000000-0000-4000-8000-0000000c4a17',
  started_at: '2026-11-19T01:30:00.000Z',
  finished_at: result === null ? null : '2026-11-19T01:30:41.000Z',
  range_from: '2026-11-02T00:00:00.000Z',
  range_to: '2026-11-18T23:00:00.000Z',
  rows_checked: result === null ? null : 30118,
  result,
  first_bad_chain_seq: result === 'broken' ? '44790' : null,
  first_bad_created_at: result === 'broken' ? '2026-11-17T02:12:00.000Z' : null,
  last_chain_seq: '90412',
  break_cause: result === 'broken' ? 'chain_mismatch' : null,
  null_chain_seq_rows: result === 'broken' ? 0 : null,
  run_by: null,
  incident_id: result === 'broken' ? '00000000-0000-4000-8000-00000005e042' : null,
});

/** The API's search, simplified: the range limit, exact filters and the action prefix. */
export const answerAudit = (
  console: FakeConsole,
  {
    maxDays = 31,
    chain = 'verified',
    run = chainRun('ok'),
  }: {
    maxDays?: number;
    chain?: 'verified' | 'broken' | 'unchecked';
    run?: ReturnType<typeof chainRun> | null;
  } = {},
) => {
  console.answer('GET /admin/v1/audit', (_body, _state, _path, query) => {
    const from = Date.parse(query.get('from') ?? '');
    const to = Date.parse(query.get('to') ?? '');
    if (!(to > from) || to - from > maxDays * 86_400_000) {
      return {
        status: 422,
        json: {
          reason: 'validation',
          status: 422,
          errors: [{ path: 'to', code: 'out_of_range', message: 'Pick fewer days' }],
          ...(to > from ? { limit: maxDays } : {}),
        },
      };
    }
    const exact = ['admin_id', 'actor_kind', 'target_type', 'target_id', 'permission_key'];
    const rows = auditRows().filter(
      (row) =>
        exact.every((key) => !query.get(key) || row[key as keyof Row] === query.get(key)) &&
        (!query.get('action') || row.action.startsWith(query.get('action') ?? '')) &&
        (!query.get('approval_id') || row.approval_id === query.get('approval_id')) &&
        (!query.get('q') || row.request_id === query.get('q')) &&
        (!query.get('has_reason') ||
          (row.reason !== null) === (query.get('has_reason') === 'true')),
    );
    if (query.get('sort') === 'created_at:asc') rows.reverse();
    return {
      status: 200,
      json: { items: rows, next_cursor: null, prev_cursor: null, has_more: false },
    };
  });
  console.answer('GET /admin/v1/audit/{created_at}/{id}', (_body, _state, path) => {
    const found = auditRows().find((row) => path.endsWith(`/${row.id}`));
    if (!found) return { status: 404, json: { reason: 'not_found', status: 404 } };
    return { status: 200, json: detail(found, chain) };
  });
  console.answer('GET /admin/v1/audit/chain-status', () => ({ status: 200, json: { run } }));
};

/** The search parameters of every audit list read. */
export const auditQueries = (console: FakeConsole) =>
  console.state.calls
    .filter((call) => call.path === '/admin/v1/audit')
    .map((call) => new URLSearchParams(call.query));
