import { ADMIN_ID, OTHER_ADMIN_ID, permitted, type Answer, type FakeConsole } from './console-api';
import { THIRD_ADMIN_ID } from './rbac';

// Made-up admins for the A08 reads (MOD-01-ADM-06a). E-mails are masked placeholders on a
// reserved domain; no real person. Invite expiries are relative to now, so they stay open or
// past whenever the tests run.

export const INVITED_ID = '00000000-0000-4000-8000-0000000000a3';
export const EXPIRED_ID = '00000000-0000-4000-8000-0000000000a4';
export const MISSING_ID = '00000000-0000-4000-8000-0000000000ff';

const at = '2026-11-02T09:00:00.000Z';
const day = 86_400_000;

type Chip = {
  key: string;
  name: string;
  scope_kind: string;
  scope_value: string | null;
  expires_at: string | null;
  is_break_glass: boolean;
};
const chip = (key: string, name: string, over: Partial<Chip> = {}): Chip => ({
  key,
  name,
  scope_kind: 'global',
  scope_value: null,
  expires_at: null,
  is_break_glass: false,
  ...over,
});

const admin = (
  id: string,
  display_name: string,
  over: Record<string, unknown> = {},
): Record<string, unknown> & { id: string; display_name: string; status: string } => ({
  id,
  display_name,
  full_name: `${display_name} Example`,
  email: `${display_name.toLowerCase().split(' ')[0]}@console.test`,
  status: 'active',
  roles: [],
  mfa: { factors: 1, kinds: ['totp'], gap: false },
  last_login_at: '2026-11-19T08:00:00.000Z',
  last_activity_at: '2026-11-19T09:30:00.000Z',
  live_sessions: 1,
  invited_by: { id: ADMIN_ID, display_name: 'Ada' },
  invite_expires_at: null,
  created_at: at,
  ...over,
});

export const adminRows = () => [
  admin(ADMIN_ID, 'Ada', {
    roles: [chip('super_admin', 'Super admin')],
    mfa: { factors: 2, kinds: ['webauthn', 'totp'], gap: false },
    invited_by: null,
  }),
  admin(OTHER_ADMIN_ID, 'Bola Admin', {
    roles: [
      chip('reviewer', 'Badge and media reviewer', { scope_kind: 'country', scope_value: 'NG' }),
      chip('super_admin', 'Super admin', {
        is_break_glass: true,
        expires_at: '2026-11-20T09:00:00.000Z',
      }),
    ],
    live_sessions: 2,
  }),
  admin(THIRD_ADMIN_ID, 'Tobi Admin', {
    status: 'suspended',
    mfa: { factors: 0, kinds: [], gap: true },
    live_sessions: 0,
  }),
  admin(INVITED_ID, 'Kemi Invitee', {
    status: 'invited',
    mfa: { factors: 0, kinds: [], gap: false },
    last_login_at: null,
    last_activity_at: null,
    live_sessions: 0,
    invite_expires_at: new Date(Date.now() + 2 * day).toISOString(),
  }),
  admin(EXPIRED_ID, 'Femi Invitee', {
    status: 'invited',
    mfa: { factors: 0, kinds: [], gap: false },
    last_login_at: null,
    last_activity_at: null,
    live_sessions: 0,
    invite_expires_at: new Date(Date.now() - day).toISOString(),
  }),
];

export const adminDetail = (row: ReturnType<typeof adminRows>[number]) => ({
  ...row,
  deactivated_at: null,
  recovery_codes_left: row.id === OTHER_ADMIN_ID ? 6 : 10,
  lock:
    row.id === OTHER_ADMIN_ID
      ? {
          locked: true,
          locked_until: null,
          failed_logins: 5,
          lock_reason: 'too_many_failed_logins',
          lock_incident_id: '00000000-0000-4000-8000-00000005e042',
          incident_open: true,
        }
      : {
          locked: false,
          locked_until: null,
          failed_logins: 0,
          lock_reason: null,
          lock_incident_id: null,
          incident_open: false,
        },
  factors:
    row.id === OTHER_ADMIN_ID
      ? [
          {
            id: '00000000-0000-4000-8000-0000000f0001',
            kind: 'webauthn',
            label: 'Work laptop',
            created_at: '2026-11-03T09:00:00.000Z',
            last_used_at: '2026-11-19T08:00:00.000Z',
            revoked_at: null,
          },
          {
            id: '00000000-0000-4000-8000-0000000f0002',
            kind: 'totp',
            label: 'Old phone',
            created_at: '2026-11-02T09:00:00.000Z',
            last_used_at: null,
            revoked_at: '2026-11-10T09:00:00.000Z',
          },
        ]
      : [],
});

/** `GET /admins` with the contract's filters, simplified; `GET /admins/{id}` from the same rows. */
export const answerAdmins = (
  console: FakeConsole,
  { rows = adminRows() }: { rows?: ReturnType<typeof adminRows> } = {},
) => {
  console.answer('GET /admin/v1/admins', (_body, state, _path, query) => {
    if (!state.permissions.includes('admins.read')) {
      return {
        status: 403,
        json: { status: 403, reason: 'permission', request_id: 'req_admins_1' },
      };
    }
    const q = query.get('q')?.toLowerCase();
    const items = rows.filter(
      (row) =>
        (!query.get('status') || row.status === query.get('status')) &&
        (!query.get('mfa_gap') ||
          (row.mfa as { gap: boolean }).gap === (query.get('mfa_gap') === 'true')) &&
        (!query.get('role') ||
          (row.roles as Chip[]).some((role) => role.key === query.get('role'))) &&
        (!q || row.display_name.toLowerCase().startsWith(q)),
    );
    if (query.get('sort') === 'display_name:asc') {
      items.sort((a, b) => a.display_name.localeCompare(b.display_name));
    }
    return {
      status: 200,
      json: { items, next_cursor: null, prev_cursor: null, has_more: false },
    };
  });
  console.answer('GET /admin/v1/admins/{admin_id}', (_body, _state, path) => {
    const found = rows.find((row) => path.endsWith(row.id));
    if (!found) return { status: 404, json: { reason: 'not_found', status: 404 } };
    return { status: 200, json: adminDetail(found) };
  });
};

/** The search parameters of every admins list read. */
export const adminQueries = (console: FakeConsole) =>
  console.state.calls
    .filter((call) => call.path === '/admin/v1/admins')
    .map((call) => new URLSearchParams(call.query))
    // The name lists other pages read ask for 100 at a time; the list page asks for 50.
    .filter((query) => query.get('limit') === '50');

export const SENT_APPROVAL_ID = '00000000-0000-4000-8000-0000000a9901';

/** The A08 writes (MOD-01-ADM-06b) the pages send, as `fake.sent`/`fake.keys` name them. */
export const ADMIN_WRITES = {
  invite: 'POST /admin/v1/admins/invite',
  update: 'PATCH /admin/v1/admins/{admin_id}',
  resend: 'POST /admin/v1/admins/{admin_id}/resend-invite',
  suspend: 'POST /admin/v1/admins/{admin_id}/suspend',
  reactivate: 'POST /admin/v1/admins/{admin_id}/reactivate',
  deactivate: 'POST /admin/v1/admins/{admin_id}/deactivate',
  reset_mfa: 'POST /admin/v1/admins/{admin_id}/reset-mfa',
  unlock: 'POST /admin/v1/admins/{admin_id}/unlock',
} as const;
export type AdminWriteOp = keyof typeof ADMIN_WRITES;

const accepted = (): Answer => ({
  status: 202,
  json: {
    approval_id: SENT_APPROVAL_ID,
    status: 'pending',
    expires_at: new Date(Date.now() + 24 * 3_600_000).toISOString(),
  },
});

/**
 * Answers every A08 write: the permission and the fresh check first (the pipeline's order), then
 * `refuse[op]` when given, else 202 (a request). A plain unlock answers 200 unless `unlockAsks`.
 */
export const answerAdminWrites = (
  console: FakeConsole,
  {
    refuse = {},
    unlockAsks = false,
  }: { refuse?: Partial<Record<AdminWriteOp, Answer>>; unlockAsks?: boolean } = {},
) => {
  for (const [op, operation] of Object.entries(ADMIN_WRITES) as [AdminWriteOp, string][]) {
    console.answer(operation, (_body, state) => {
      const refused = permitted(state, op === 'unlock' ? 'admins.unlock' : 'admins.manage');
      if (refused) return refused;
      const refusal = refuse[op];
      if (refusal) return refusal;
      if (op === 'unlock' && !unlockAsks) return { status: 200, json: { unlocked: true } };
      return accepted();
    });
  }
};
