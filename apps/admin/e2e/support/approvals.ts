import { ADMIN_ID, OTHER_ADMIN_ID, permitted, problem, type FakeConsole } from './console-api';
import { ROLE, THIRD_ADMIN_ID } from './rbac';

// Made-up approval requests for the A06 pages (MOD-01-ADM-04a). Ids end in a short readable
// tail; expiry times are counted from now so the hours left stay stable whenever tests run.

export const APPROVAL = {
  newRole: '00000000-0000-4000-8000-00000000a601',
  rename: '00000000-0000-4000-8000-00000000a602',
  myGrant: '00000000-0000-4000-8000-00000000a603',
  retired: '00000000-0000-4000-8000-00000000a604',
  failed: '00000000-0000-4000-8000-00000000a605',
  expired: '00000000-0000-4000-8000-00000000a606',
};
export const MISSING_APPROVAL = '00000000-0000-4000-8000-00000000a6ff';

const hoursFromNow = (hours: number) =>
  new Date(Date.now() + hours * 3_600_000 + 60_000).toISOString();

export interface ApprovalFixture {
  id: string;
  action: string;
  permission_key: string;
  target_type: string;
  target_id: string | null;
  payload: { before: Record<string, unknown> | null; after: Record<string, unknown> };
  reason: string;
  requested_by: string;
  requested_at: string;
  status: string;
  decided_by: string | null;
  decided_at: string | null;
  decision_note: string | null;
  executed_at: string | null;
  execution_error: string | null;
  expires_at: string;
  approver_id: string | null;
}

const approval = (
  change: Partial<ApprovalFixture> & Pick<ApprovalFixture, 'id' | 'action' | 'payload' | 'reason'>,
): ApprovalFixture => ({
  permission_key: 'roles.manage',
  target_type: 'admin_role',
  target_id: ROLE.lagos,
  requested_by: OTHER_ADMIN_ID,
  requested_at: '2026-12-09T08:00:00.000Z',
  status: 'pending',
  decided_by: null,
  decided_at: null,
  decision_note: null,
  executed_at: null,
  execution_error: null,
  expires_at: hoursFromNow(40),
  approver_id: null,
  ...change,
});

export const approvals = (): ApprovalFixture[] => [
  approval({
    id: APPROVAL.newRole,
    action: 'role.create',
    target_id: null,
    payload: {
      before: null,
      after: {
        key: 'weekend_reviewer',
        name: 'Weekend reviewer',
        description: 'Reviews badges on Saturdays and Sundays.',
        permissions: ['badges.review', 'users.read'],
      },
    },
    reason:
      'Weekend badge queues grow past the two-hour target every Saturday, so a separate role keeps the weekday reviewers out of it.',
    requested_at: '2026-12-10T07:00:00.000Z',
    expires_at: hoursFromNow(67),
  }),
  approval({
    id: APPROVAL.rename,
    action: 'role.update',
    target_id: ROLE.ghana,
    payload: { before: { name: 'Ghana reviewer' }, after: { name: 'Accra reviewer' } },
    reason: 'The role only covers Accra now.',
    requested_by: THIRD_ADMIN_ID,
    approver_id: ADMIN_ID,
  }),
  approval({
    id: APPROVAL.myGrant,
    action: 'grant.create',
    target_type: 'admin_user_role',
    target_id: null,
    payload: {
      before: null,
      after: {
        admin_id: OTHER_ADMIN_ID,
        role_id: ROLE.reviewer,
        scope_kind: 'global',
        scope_value: null,
      },
    },
    reason: 'Bola covers the badge queue in December.',
    requested_by: ADMIN_ID,
    approver_id: OTHER_ADMIN_ID,
  }),
  approval({
    id: APPROVAL.retired,
    action: 'role.retire',
    payload: { before: { archived_at: null }, after: {} },
    reason: 'Nobody holds it any more.',
    requested_by: ADMIN_ID,
    requested_at: '2026-12-01T10:00:00.000Z',
    status: 'executed',
    decided_by: OTHER_ADMIN_ID,
    decided_at: '2026-12-01T12:00:00.000Z',
    executed_at: '2026-12-01T12:00:00.000Z',
    expires_at: '2026-12-04T10:00:00.000Z',
  }),
  approval({
    id: APPROVAL.failed,
    action: 'config.vendor.rotate',
    permission_key: 'config.vendors',
    target_type: 'vendor_settings',
    target_id: 'resend',
    payload: { before: { key_version: 3 }, after: { key_version: 4 } },
    reason: 'Quarterly rotation.',
    requested_at: '2026-12-08T10:00:00.000Z',
    status: 'failed',
    decided_by: THIRD_ADMIN_ID,
    decided_at: '2026-12-08T11:00:00.000Z',
    execution_error: 'The vendor did not answer.',
    expires_at: '2026-12-11T10:00:00.000Z',
  }),
  approval({
    id: APPROVAL.expired,
    action: 'report_reason.update',
    permission_key: 'config.catalogues',
    target_type: 'report_reason',
    target_id: 'scam',
    payload: { before: { label: 'Scam' }, after: { label: 'Scam or fraud' } },
    reason: 'Clearer wording.',
    requested_at: '2026-12-02T10:00:00.000Z',
    status: 'expired',
    expires_at: '2026-12-05T10:00:00.000Z',
  }),
];

const page = <T>(items: T[]) => ({ items, next_cursor: null, prev_cursor: null, has_more: false });

/** Is this request waiting for the signed-in admin (the API's own rule, simplified)? */
const waiting = (item: ApprovalFixture) =>
  item.status === 'pending' &&
  item.requested_by !== ADMIN_ID &&
  (item.approver_id === null || item.approver_id === ADMIN_ID);

type Refusal = { reason: string; permission: string | null };

/** What approve would refuse the signed-in admin, in the API's order (GAP-MOD01-44). */
const refusalFor = (item: ApprovalFixture, held: readonly string[]): Refusal | null => {
  if (item.requested_by === ADMIN_ID) return { reason: 'requester', permission: null };
  for (const permission of ['approvals.decide', item.permission_key]) {
    if (!held.includes(permission)) return { reason: 'permission', permission };
  }
  if (item.approver_id !== null && item.approver_id !== ADMIN_ID) {
    return { reason: 'named_approver', permission: null };
  }
  if (item.status !== 'pending' && item.status !== 'failed') {
    return { reason: 'not_pending', permission: null };
  }
  return null;
};

const SORTS: Record<string, (a: ApprovalFixture, b: ApprovalFixture) => number> = {
  'requested_at:asc': (a, b) => a.requested_at.localeCompare(b.requested_at),
  'requested_at:desc': (a, b) => b.requested_at.localeCompare(a.requested_at),
  'expires_at:asc': (a, b) => a.expires_at.localeCompare(b.expires_at),
  'expires_at:desc': (a, b) => b.expires_at.localeCompare(a.expires_at),
};

/**
 * `GET /approvals` by tab, sort and filters, and `GET /approvals/:id` with the target now
 * (`current`, here the request's own `before` unless `changed` names a request), audit rows and
 * whether the signed-in admin may decide it (`refusals` overrides that per request).
 */
export const answerApprovals = (
  console: FakeConsole,
  {
    items = approvals(),
    changed = {},
    refusals = {},
  }: {
    items?: ApprovalFixture[];
    changed?: Record<string, Record<string, unknown>>;
    refusals?: Record<string, Refusal>;
  } = {},
) => {
  console.answer('GET /admin/v1/approvals', (_body, state, _path, query) => {
    const tab = query.get('tab') ?? 'mine';
    if (tab === 'all' && !state.permissions.includes('approvals.read')) {
      return {
        status: 403,
        json: { reason: 'permission', status: 403, details: { permission: 'approvals.read' } },
      };
    }
    const shown = items.filter(
      (item) =>
        (tab === 'all' || (tab === 'mine' ? item.requested_by === ADMIN_ID : waiting(item))) &&
        (!query.get('status') || item.status === query.get('status')) &&
        (!query.get('permission_key') || item.permission_key === query.get('permission_key')) &&
        (!query.get('requester_id') || item.requested_by === query.get('requester_id')) &&
        (!query.get('target_type') || item.target_type === query.get('target_type')) &&
        (!query.get('from') || item.requested_at >= new Date(query.get('from')!).toISOString()) &&
        (!query.get('to') || item.requested_at < new Date(query.get('to')!).toISOString()),
    );
    const sort = SORTS[query.get('sort') ?? 'requested_at:desc'];
    return { status: 200, json: page(sort ? [...shown].sort(sort) : shown) };
  });
  console.answer('GET /admin/v1/approvals/{approval_id}', (_body, state, path) => {
    const found = items.find((item) => path.endsWith(item.id));
    if (!found) return { status: 404, json: { reason: 'not_found', status: 404 } };
    const refusal = refusals[found.id] ?? refusalFor(found, state.permissions);
    return {
      status: 200,
      json: {
        ...found,
        can_decide: refusal === null,
        refusal,
        current: changed[found.id] ?? found.payload.before,
        audit: [
          {
            id: '44812',
            action: 'approval.request',
            admin_id: found.requested_by,
            created_at: found.requested_at,
          },
          ...(found.decided_at
            ? [
                {
                  id: '44813',
                  action: found.status === 'failed' ? 'approval.execute_fail' : 'approval.approve',
                  admin_id: found.decided_by,
                  created_at: found.decided_at,
                },
              ]
            : []),
        ],
      },
    };
  });
};

const NOTE = { min: 5, max: 2000 };
const noteOf = (body: unknown) =>
  typeof (body as { note?: unknown } | null)?.note === 'string'
    ? (body as { note: string }).note.trim()
    : undefined;

/**
 * The decisions (MOD-01-ADM-04b), as the API makes them: approve and reject need
 * `approvals.decide` and a fresh check, never by the requester; cancel only by the requester
 * while pending. Each changes the request in `items`, so the page reads the new state.
 */
export const answerDecisions = (console: FakeConsole, items: ApprovalFixture[]) => {
  const find = (path: string) => items.find((item) => path.includes(item.id));
  const decide = (verb: 'approve' | 'reject') =>
    console.answer(`POST /admin/v1/approvals/{approval_id}/${verb}`, (body, state, path) => {
      const refused = permitted(state, 'approvals.decide');
      if (refused) return refused;
      const item = find(path);
      if (!item) return problem(404, 'not_found');
      if (item.requested_by === ADMIN_ID) return problem(403, 'approval_self');
      const open = verb === 'approve' ? ['pending', 'failed'] : ['pending'];
      if (!open.includes(item.status)) return problem(409, 'not_pending');
      const note = noteOf(body);
      if (
        (verb === 'reject' && note === undefined) ||
        (note !== undefined && (note.length < NOTE.min || note.length > NOTE.max))
      ) {
        return problem(422, 'validation', { errors: [{ path: 'note', code: 'too_short' }] });
      }
      const at = new Date().toISOString();
      Object.assign(item, {
        status: verb === 'approve' ? 'executed' : 'rejected',
        decided_by: ADMIN_ID,
        decided_at: at,
        decision_note: note ?? null,
        ...(verb === 'approve' ? { executed_at: at, execution_error: null } : {}),
      });
      return { status: 200, json: item };
    });
  decide('approve');
  decide('reject');
  console.answer('POST /admin/v1/approvals/{approval_id}/cancel', (_body, _state, path) => {
    const item = find(path);
    if (!item || item.requested_by !== ADMIN_ID) return problem(404, 'not_found');
    if (item.status !== 'pending') return problem(409, 'not_pending');
    Object.assign(item, { status: 'cancelled' });
    return { status: 200, json: item };
  });
};
