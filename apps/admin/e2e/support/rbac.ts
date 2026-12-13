import { ADMIN_ID, OTHER_ADMIN_ID, permitted, type FakeConsole } from './console-api';

// Made-up A05 data for the fake API (MOD-01-ADM-03): a few roles, permissions, grants and
// requests in the shapes `/admin/v1` serves. Names are invented for the tests.

export const ROLE = {
  superAdmin: '00000000-0000-4000-8000-0000000005a1',
  reviewer: '00000000-0000-4000-8000-0000000005a2',
  lagos: '00000000-0000-4000-8000-0000000005a3',
  ghana: '00000000-0000-4000-8000-0000000005a4',
} as const;
export const THIRD_ADMIN_ID = '00000000-0000-4000-8000-0000000000a2';
export const PENDING_ID = '00000000-0000-4000-8000-00000000c41e';
export const REJECTED_ID = '00000000-0000-4000-8000-00000000d7a3';
/** Approved requests named only by the history rows (TRX-195). */
const GRANT_APPROVAL_ID = '00000000-0000-4000-8000-00000000e1a1';
const EDIT_APPROVAL_ID = '00000000-0000-4000-8000-00000000e1a2';
const CLONE_APPROVAL_ID = '00000000-0000-4000-8000-00000000e1a3';

const perm = (
  key: string,
  domain: string,
  description: string,
  flags: Partial<{
    is_sensitive: boolean;
    requires_reason: boolean;
    requires_approval: boolean;
    requires_reauth: boolean;
  }> = {},
  allowed_scopes: string[] = ['global'],
  depends_on: string[] = [],
) => ({
  key,
  domain,
  description,
  is_sensitive: false,
  requires_reason: false,
  requires_approval: false,
  requires_reauth: false,
  allowed_scopes,
  depends_on,
  ...flags,
});

export const permissions = () => [
  perm('admins.read', 'access', 'View admins'),
  perm('roles.manage', 'access', 'Manage roles and grants', {
    is_sensitive: true,
    requires_reason: true,
    requires_approval: true,
    requires_reauth: true,
  }),
  perm('users.read', 'members', 'View member accounts (PII masked)', {}, [
    'global',
    'country',
    'city',
  ]),
  perm(
    'users.ban',
    'members',
    'Ban or unban',
    { is_sensitive: true, requires_reason: true, requires_approval: true, requires_reauth: true },
    ['global', 'country', 'city'],
    ['users.read'],
  ),
  perm(
    'badges.review',
    'verification',
    'Review Black Badge applications',
    { requires_reason: true },
    ['global', 'country', 'city', 'queue'],
  ),
  perm('cases.read', 'safety', 'View cases', {}, ['global', 'country', 'city', 'queue']),
  perm(
    'cases.assign',
    'safety',
    'Assign cases',
    { requires_reason: true },
    ['global', 'country', 'queue'],
    ['cases.read'],
  ),
];

const at = '2026-11-02T08:00:00.000Z';
const role = (
  id: string,
  key: string,
  name: string,
  keys: string[],
  change: Partial<{
    description: string;
    is_system: boolean;
    max_holders: number | null;
    holders: number;
    archived_at: string | null;
    updated_at: string;
  }> = {},
) => ({
  id,
  key,
  name,
  description: `${name}: made-up description for the tests.`,
  is_system: true,
  max_holders: null,
  permission_count: keys.length,
  holders: 0,
  created_by: null,
  created_at: at,
  updated_at: at,
  archived_at: null,
  ...change,
  keys,
});

export const roles = () => [
  role(
    ROLE.superAdmin,
    'super_admin',
    'Super admin',
    permissions().map((item) => item.key),
    {
      max_holders: 2,
      holders: 2,
    },
  ),
  role(
    ROLE.reviewer,
    'reviewer',
    'Badge and media reviewer',
    ['users.read', 'badges.review', 'cases.read'],
    {
      holders: 1,
    },
  ),
  role(
    ROLE.lagos,
    'lagos_night_reviewer',
    'Lagos night reviewer',
    ['users.read', 'users.ban', 'badges.review', 'cases.read'],
    {
      is_system: false,
      max_holders: 5,
      holders: 1,
      updated_at: '2026-11-14T10:00:00.000Z',
    },
  ),
  role(
    ROLE.ghana,
    'ghana_reviewer',
    'Ghana reviewer',
    ['users.read', 'badges.review', 'cases.read'],
    {
      is_system: false,
      archived_at: '2026-11-20T10:00:00.000Z',
    },
  ),
];

const grant = (
  id: string,
  admin_id: string,
  roleId: string,
  roleKey: string,
  change: Partial<{
    scope_kind: string;
    scope_value: string | null;
    granted_by: string | null;
    expires_at: string | null;
    revoked_at: string | null;
    status: 'live' | 'expired' | 'revoked';
  }> = {},
) => ({
  id,
  admin_id,
  role_id: roleId,
  role_key: roleKey,
  scope_kind: 'global',
  scope_value: null,
  granted_by: OTHER_ADMIN_ID,
  granted_at: at,
  expires_at: null,
  revoked_at: null,
  revoked_by: null,
  is_break_glass: false,
  status: 'live' as const,
  ...change,
});

export const grants = () => [
  grant('00000000-0000-4000-8000-0000000006a1', ADMIN_ID, ROLE.superAdmin, 'super_admin', {
    granted_by: null,
  }),
  grant('00000000-0000-4000-8000-0000000006a2', OTHER_ADMIN_ID, ROLE.superAdmin, 'super_admin', {
    granted_by: ADMIN_ID,
    expires_at: '2027-02-14T00:00:00.000Z',
  }),
  grant('00000000-0000-4000-8000-0000000006a3', THIRD_ADMIN_ID, ROLE.reviewer, 'reviewer', {
    granted_by: ADMIN_ID,
  }),
  grant(
    '00000000-0000-4000-8000-0000000006a4',
    THIRD_ADMIN_ID,
    ROLE.lagos,
    'lagos_night_reviewer',
    {
      scope_kind: 'city',
      scope_value: '17',
      expires_at: '2026-12-31T00:00:00.000Z',
    },
  ),
  grant('00000000-0000-4000-8000-0000000006a5', OTHER_ADMIN_ID, ROLE.reviewer, 'reviewer', {
    scope_kind: 'queue',
    scope_value: 'badge_review',
    expires_at: '2026-11-12T00:00:00.000Z',
    status: 'expired',
  }),
];

const request = (change: Record<string, unknown>) => ({
  id: PENDING_ID,
  permission_key: 'roles.manage',
  action: 'role.permissions.set',
  target_type: 'admin_role',
  target_id: ROLE.lagos,
  payload: {
    before: { permissions: ['users.read', 'users.ban', 'badges.review', 'cases.read'] },
    after: {
      permissions: ['users.read', 'users.ban', 'badges.review', 'cases.read', 'cases.assign'],
    },
  },
  reason: 'Night shift cover',
  requested_by: OTHER_ADMIN_ID,
  requested_at: '2026-11-14T09:00:00.000Z',
  status: 'pending',
  decided_by: null,
  decided_at: null,
  decision_note: null,
  executed_at: null,
  execution_error: null,
  // Far enough ahead that the hours left stay large whenever the tests run.
  expires_at: new Date(Date.now() + 68 * 3_600_000 + 60_000).toISOString(),
  approver_id: null,
  ...change,
});

export const requests = () => [
  request({}),
  request({
    id: REJECTED_ID,
    action: 'role.update',
    target_id: ROLE.ghana,
    payload: { before: { name: 'Ghana reviewer' }, after: { name: 'Accra reviewer' } },
    status: 'rejected',
    decided_by: ADMIN_ID,
    decided_at: '2026-11-21T09:00:00.000Z',
    decision_note: 'Keep the country in the name.',
  }),
];

export const admins = () =>
  [
    [ADMIN_ID, 'Kemi Admin'],
    [OTHER_ADMIN_ID, 'Bola Admin'],
    [THIRD_ADMIN_ID, 'Tobi Admin'],
  ].map(([id, display_name]) => ({
    id,
    display_name,
    full_name: display_name,
    email: 'a***@example.com',
    status: 'active',
    roles: [],
    mfa: { factors: 1, kinds: ['totp'], gap: false },
    last_login_at: null,
    last_activity_at: null,
    live_sessions: 0,
    invited_by: null,
    invite_expires_at: null,
    created_at: at,
  }));

const page = <T>(items: T[]) => ({ items, next_cursor: null, prev_cursor: null, has_more: false });

/** The history cursor of the second page of the Lagos role's rows. */
export const HISTORY_CURSOR = 'history-page-2';

const historyRow = (
  id: string,
  created_at: string,
  action: string,
  change: Partial<{
    actor_kind: 'admin' | 'system' | 'member';
    admin_id: string | null;
    admin_display_name: string | null;
    target_type: 'admin_role' | 'admin_user_role' | 'admin_user';
    target_id: string | null;
    grantee_id: string | null;
    grantee_display_name: string | null;
    reason: string | null;
    approval_id: string | null;
    requester_display_name: string | null;
    approver_display_name: string | null;
    source_role_name: string | null;
    before: Record<string, unknown> | null;
    after: Record<string, unknown> | null;
  }> = {},
) => ({
  id,
  created_at,
  actor_kind: 'admin' as const,
  admin_id: ADMIN_ID,
  admin_display_name: 'Kemi Admin',
  action,
  target_type: 'admin_role' as const,
  target_id: ROLE.lagos,
  grantee_id: null,
  grantee_display_name: null,
  reason: null,
  approval_id: null,
  requester_display_name: null,
  approver_display_name: null,
  source_role_name: null,
  before: null,
  after: null,
  ...change,
});

/**
 * The Lagos role's audit rows, newest first, in two pages (TRX-183). The pending request has a
 * requester and no approver; each executed row is written by its approver and names who asked
 * (TRX-195); the role was cloned from the reviewer role.
 */
export const roleHistory = () => [
  [
    historyRow('105', '2026-11-21T12:00:00.000Z', 'role.permissions.set.request', {
      admin_id: OTHER_ADMIN_ID,
      admin_display_name: 'Bola Admin',
      reason: 'Night shift cover',
      approval_id: PENDING_ID,
      requester_display_name: 'Bola Admin',
      after: { status: 'pending', expires_at: '2026-11-24T12:00:00.000Z' },
    }),
    historyRow('104', '2026-11-18T12:00:00.000Z', 'grant.create', {
      target_type: 'admin_user',
      target_id: THIRD_ADMIN_ID,
      grantee_id: THIRD_ADMIN_ID,
      grantee_display_name: 'Tobi Admin',
      approval_id: GRANT_APPROVAL_ID,
      requester_display_name: 'Femi Ojo',
      approver_display_name: 'Kemi Admin',
      after: {
        id: '00000000-0000-4000-8000-0000000006a4',
        role_id: ROLE.lagos,
        scope_kind: 'city',
        scope_value: '17',
        expires_at: '2026-12-31T00:00:00.000Z',
      },
    }),
    historyRow('103', '2026-11-16T12:00:00.000Z', 'grant.revoke', {
      target_type: 'admin_user_role',
      target_id: '00000000-0000-4000-8000-0000000006a9',
      grantee_id: OTHER_ADMIN_ID,
      grantee_display_name: 'Bola Admin',
      after: { revoked_at: '2026-11-16T12:00:00.000Z', revoked_by: ADMIN_ID },
    }),
  ],
  [
    // A grant that reached its time limit (TRX-198): the system's row.
    historyRow('1025', '2026-11-15T12:00:00.000Z', 'grant.expire', {
      actor_kind: 'system',
      admin_id: null,
      admin_display_name: null,
      target_type: 'admin_user_role',
      target_id: '00000000-0000-4000-8000-0000000006aa',
      grantee_id: OTHER_ADMIN_ID,
      grantee_display_name: 'Bola Admin',
      before: { expires_at: '2026-11-15T12:00:00.000Z', revoked_at: null },
      after: { expires_at: '2026-11-15T12:00:00.000Z', ended: 'time_limit' },
    }),
    historyRow('102', '2026-11-14T12:00:00.000Z', 'role.update', {
      admin_id: OTHER_ADMIN_ID,
      admin_display_name: 'Kemi Admin',
      approval_id: EDIT_APPROVAL_ID,
      requester_display_name: 'Bola Admin',
      approver_display_name: 'Kemi Admin',
      before: { name: 'Lagos reviewer' },
      after: { name: 'Lagos night reviewer' },
    }),
    historyRow('101', '2026-11-02T12:00:00.000Z', 'role.clone', {
      approval_id: CLONE_APPROVAL_ID,
      requester_display_name: 'Bola Admin',
      approver_display_name: 'Kemi Admin',
      source_role_name: 'Badge and media reviewer',
      after: {
        id: ROLE.lagos,
        key: 'lagos_night_reviewer',
        name: 'Lagos reviewer',
        source_role_id: ROLE.reviewer,
      },
    }),
  ],
];
const strip = ({ keys: _keys, ...rest }: ReturnType<typeof roles>[number]) => rest;

/** Answers the A05 reads, and the admin, city and request lists the pages name things with. */
export const answerRbac = (console: FakeConsole) => {
  console.answer('GET /admin/v1/permissions', () => ({
    status: 200,
    json: { items: permissions() },
  }));
  console.answer('GET /admin/v1/roles', () => ({
    status: 200,
    json: { items: roles().map(strip) },
  }));
  console.answer('GET /admin/v1/roles/{role_id}', (_body, _state, path) => {
    const found = roles().find((item) => path.endsWith(item.id));
    if (!found) return { status: 404, json: { reason: 'not_found', status: 404 } };
    const catalogue = new Map(permissions().map((item) => [item.key, item]));
    return {
      status: 200,
      json: {
        ...strip(found),
        permissions: found.keys.map((key) => ({
          key,
          allowed_scopes: catalogue.get(key)?.allowed_scopes ?? ['global'],
          scopable: (catalogue.get(key)?.allowed_scopes.length ?? 1) > 1,
        })),
      },
    };
  });
  // Only the Lagos role has rows; the others have none (no audit row is written for a seed).
  console.answer('GET /admin/v1/roles/{role_id}/history', (_body, state, path, query) => {
    const refused = permitted({ ...state, recentlyVerified: true }, 'roles.read');
    if (refused) return refused;
    if (!roles().some((item) => path.endsWith(`${item.id}/history`))) {
      return { status: 404, json: { reason: 'not_found', status: 404 } };
    }
    const [first, second] = roleHistory();
    if (!path.endsWith(`${ROLE.lagos}/history`)) return { status: 200, json: page([]) };
    return query.get('cursor') === HISTORY_CURSOR
      ? { status: 200, json: { ...page(second ?? []), prev_cursor: 'history-page-1' } }
      : {
          status: 200,
          json: { ...page(first ?? []), next_cursor: HISTORY_CURSOR, has_more: true },
        };
  });
  console.answer('GET /admin/v1/matrix', () => ({
    status: 200,
    json: {
      permissions: permissions().map((item) => item.key),
      roles: roles().map(({ id, key, name, is_system, archived_at, keys }) => ({
        id,
        key,
        name,
        is_system,
        archived_at,
        permissions: keys,
      })),
    },
  }));
  console.answer('GET /admin/v1/grants', (_body, _state, _path, query) => {
    const items = grants().filter(
      (item) =>
        (!query.get('role_id') || item.role_id === query.get('role_id')) &&
        (!query.get('admin_id') || item.admin_id === query.get('admin_id')) &&
        (!query.get('status') || item.status === query.get('status')),
    );
    return { status: 200, json: page(items) };
  });
  console.answer('GET /admin/v1/admins', () => ({ status: 200, json: page(admins()) }));
  console.answer('GET /admin/v1/config/markets/cities', () => ({
    status: 200,
    json: page([{ id: 17, country: 'NG', name: 'Lagos', ascii_name: 'Lagos' }]),
  }));
  console.answer('GET /admin/v1/approvals', () => ({ status: 200, json: page(requests()) }));
};

/** The ids the fake gives the requests it accepts, in order: …0a01, …0a02 and so on. */
export const requestId = (n: number) =>
  `00000000-0000-4000-8000-${(0xa00 + n).toString(16).padStart(12, '0')}`;

export const WRITES = [
  'POST /admin/v1/roles',
  'POST /admin/v1/roles/{role_id}/clone',
  'PATCH /admin/v1/roles/{role_id}',
  'PUT /admin/v1/roles/{role_id}/permissions',
  'POST /admin/v1/roles/{role_id}/retire',
  'POST /admin/v1/roles/{role_id}/restore',
  'POST /admin/v1/grants',
  'POST /admin/v1/grants/{grant_id}/revoke',
  'POST /admin/v1/grants/{grant_id}/extend',
] as const;

/**
 * Answers every A05 write as the API does when it becomes a request: 202 with the request's
 * id, after `roles.manage` and a fresh check. Nothing changes in the fake data.
 */
export const answerRbacWrites = (console: FakeConsole) => {
  let accepted = 0;
  for (const operation of WRITES) {
    console.answer(operation, (_body, state) => {
      const refused = permitted(state, 'roles.manage');
      if (refused) return refused;
      accepted += 1;
      return {
        status: 202,
        json: {
          approval_id: requestId(accepted),
          status: 'pending',
          expires_at: new Date(Date.now() + 72 * 3_600_000).toISOString(),
        },
      };
    });
  }
};
