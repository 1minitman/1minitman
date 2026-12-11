import { ADMIN_ID, OTHER_ADMIN_ID, permitted, problem, type FakeConsole } from './console-api';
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
  run_by: null as string | null,
  incident_id: result === 'broken' ? '00000000-0000-4000-8000-00000005e042' : null,
});

/** The API's search, simplified: the range limit, exact filters and the action prefix. */
export const answerAudit = (
  console: FakeConsole,
  {
    maxDays = 31,
    chain = 'verified',
    run = chainRun('ok'),
    rangeRun = null,
    rangeDays = 5,
    rangeRuns,
    rows: all = auditRows(),
  }: {
    /** The rows the log holds; a test may add one to it, as a new write would. */
    rows?: AuditRowFixture[];
    maxDays?: number;
    chain?: 'verified' | 'broken' | 'unchecked';
    run?: ReturnType<typeof chainRun> | null;
    /** The latest range check ("Verify range now", TRX-181); null before the first. */
    rangeRun?: ReturnType<typeof chainRun> | null;
    /** The longest range check the fake API takes, in days. */
    rangeDays?: number;
    /**
     * `POST /audit/chain-runs`: what the next one answers (`waiting` is a 409 `duplicate`), and
     * the range checks the worker has run for those filed so far, newest last.
     */
    rangeRuns?: { next: 'filed' | 'waiting'; done: ReturnType<typeof chainRun>[] };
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
    const rows = [...all]
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .filter(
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
    const found = all.find((row) => path.endsWith(`/${row.id}`));
    if (!found) return { status: 404, json: { reason: 'not_found', status: 404 } };
    return { status: 200, json: detail(found, chain) };
  });
  console.answer('GET /admin/v1/audit/chain-status', () => ({
    status: 200,
    json: { run, range_run: rangeRuns?.done.at(-1) ?? rangeRun },
  }));
  // The API's checks, simplified: the permission, at most `rangeDays` days, `to` not in the
  // future. Not the API's 7, so a console that wrote 7 itself would show the wrong number.
  console.answer('POST /admin/v1/audit/chain-runs', (body, state) => {
    const refused = permitted(state, 'audit.verify_chain');
    if (refused) return refused;
    const { from, to } = body as { from: string; to: string };
    const span = Date.parse(to) - Date.parse(from);
    if (!(span > 0) || Date.parse(to) > Date.now() + state.clockAhead) {
      return problem(422, 'validation', { errors: [{ path: 'to', code: 'out_of_range' }] });
    }
    if (span > rangeDays * 86_400_000) {
      return problem(422, 'validation', {
        errors: [{ path: 'to', code: 'out_of_range' }],
        limit: rangeDays,
      });
    }
    if (rangeRuns?.next === 'waiting') return problem(409, 'duplicate');
    rangeRuns?.done.push({
      ...chainRun('ok'),
      id: `00000000-0000-4000-8000-0000000c4b${String(rangeRuns.done.length).padStart(2, '0')}`,
      range_from: from,
      range_to: to,
      rows_checked: 412,
      run_by: ADMIN_ID,
    });
    return { status: 202, json: { request_id: '00000000-0000-4000-8000-0000000d0001' } };
  });
};

/** The search parameters of every audit list read. */
export const auditQueries = (console: FakeConsole) =>
  console.state.calls
    .filter((call) => call.path === '/admin/v1/audit')
    .map((call) => new URLSearchParams(call.query));

export const EXPORT_ID = '00000000-0000-4000-8000-0000000e7a01';
export const DOWNLOAD_PATH = '/downloads/audit_2026-11-02_2026-11-18.csv';

export type ExportFixture = Record<string, unknown> & { id: string; status: string };

export const exportItem = (over: Partial<ExportFixture> = {}): ExportFixture => ({
  id: EXPORT_ID,
  module: 'A07',
  kind: 'audit_log',
  format: 'csv',
  status: 'ready',
  filters: {},
  created_at: '2026-11-19T19:40:00.000Z',
  expires_at: '2026-11-20T19:41:00.000Z',
  row_count: '30118',
  bytes: '5200000',
  error: null,
  download_count: 0,
  downloaded_at: null,
  ...over,
});

/**
 * The export paths: the request (needs `audit.export` and a recent check), my exports, and the
 * download link. `items` is the admin's own exports; a new request is added to it as `queued`,
 * and `after` says what it becomes the next time the list is read once `build.done` is true.
 */
export const answerExports = (
  console: FakeConsole,
  {
    items = [],
    after = 'ready',
    build = { done: true },
  }: {
    items?: ExportFixture[];
    after?: string;
    /** While `done` is false a queued export stays queued, so a test sees it building. */
    build?: { done: boolean };
  } = {},
) => {
  console.answer('POST /admin/v1/audit/exports', (body, state) => {
    const refused = permitted(state, 'audit.export');
    if (refused) return refused;
    const request = body as { format: string; filters: object };
    const made = exportItem({
      id: '00000000-0000-4000-8000-0000000e7a02',
      status: 'queued',
      format: request.format,
      filters: request.filters,
      created_at: new Date().toISOString(),
      expires_at: null,
      row_count: null,
      bytes: null,
    });
    items.unshift(made);
    return { status: 202, json: made };
  });
  console.answer('GET /admin/v1/exports', () => {
    const json = {
      items: items.map((item) => ({ ...item })),
      next_cursor: null,
      prev_cursor: null,
      has_more: false,
    };
    for (const item of items) {
      if (item.status === 'queued' && build.done) {
        Object.assign(
          item,
          after === 'ready'
            ? {
                status: 'ready',
                row_count: '30118',
                bytes: '5200000',
                expires_at: new Date(Date.now() + 86_400_000).toISOString(),
              }
            : { status: after, error: 'stopped' },
        );
      }
    }
    return { status: 200, json };
  });
  console.answer('POST /admin/v1/exports/{id}/download-link', (_body, state, path) => {
    const refused = permitted(state, 'audit.export');
    if (refused) return refused;
    const item = items.find((entry) => path.includes(entry.id));
    if (!item) return problem(404, 'not_found');
    if (item.status === 'expired') return problem(410, 'expired');
    if (item.status !== 'ready') return problem(409, 'illegal_state');
    item.download_count = Number(item.download_count) + 1;
    return {
      status: 200,
      json: { url: DOWNLOAD_PATH, expires_at: item.expires_at },
    };
  });
};
