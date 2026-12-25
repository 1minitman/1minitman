import { ADMIN_ID, OTHER_ADMIN_ID, permitted, problem, type FakeConsole } from './console-api';

// Made-up A31c remote-config keys and A31d app-version rules for the fake API
// (MOD-02-ADM-01b), in the shapes `/admin/v1/config/remote` and `/admin/v1/config/app-versions`
// serve. Keys, versions, links and reasons are invented for the tests.

export const REMOTE_REQUEST_ID = '00000000-0000-4000-8000-00000000c0a1';
export const REMOTE_ACCEPTED = '00000000-0000-4000-8000-00000000c0a2';
const at = '2026-07-01T00:00:00.000Z';

const key = (
  name: string,
  value: unknown,
  change: Partial<{
    value_type: 'int' | 'number' | 'bool' | 'string' | 'json';
    min_value: number | null;
    max_value: number | null;
    unit: string | null;
    is_public: boolean;
    permission_key: string;
    version: number;
    description: string;
  }> = {},
) => ({
  key: name,
  value,
  value_type: 'int' as const,
  description: `Test setting ${name}.`,
  is_public: true,
  source_ref: null,
  version: 1,
  permission_key: 'config.remote',
  min_value: null,
  max_value: null,
  unit: null,
  group_key: null,
  updated_by: null,
  updated_at: at,
  ...change,
});

export const remoteKeys = () => [
  key('app.recommended_update_snooze_days', 3, { min_value: 1, max_value: 30, unit: 'days' }),
  key('checkin.response_minutes', 15, {
    min_value: 5,
    max_value: 60,
    unit: 'minutes',
    description: 'Minutes a member has to answer a date check-in.',
  }),
  key('discovery.scarcity_threshold', 5, { min_value: 1, max_value: 50 }),
  key('notifications.quiet_start', '23:00', { value_type: 'string' }),
  key('admin.session_idle_minutes', 30, {
    is_public: false,
    permission_key: 'admin.security.manage',
  }),
];

/** A key's version, as the API gives it in `ETag`. */
export const remoteEtag = (name: string) => `"${name.length}"`;

const page = <T>(items: T[], next: string | null = null, prev: string | null = null) => ({
  items,
  next_cursor: next,
  prev_cursor: prev,
  has_more: next !== null,
});

export const remoteRequest = (change: Record<string, unknown> = {}) => ({
  id: REMOTE_REQUEST_ID,
  permission_key: 'config.remote',
  action: 'config.remote.update',
  target_type: 'remote_config',
  target_id: 'discovery.scarcity_threshold',
  payload: { before: { value: 5 }, after: { value: 8 } },
  reason: 'More matches in smaller cities.',
  requested_by: OTHER_ADMIN_ID,
  requested_at: '2026-11-18T16:20:00.000Z',
  status: 'pending',
  decided_by: null,
  decided_at: null,
  decision_note: null,
  executed_at: null,
  execution_error: null,
  expires_at: new Date(Date.now() + 67 * 3_600_000 + 60_000).toISOString(),
  approver_id: null,
  ...change,
});

/**
 * Remote config as the API answers it: the list in two pages (cursor `p2`), one key with its
 * `ETag`, and a change as a request (202), refused (412) when `If-Match` is not the version.
 */
export const answerRemote = (
  console: FakeConsole,
  options: { requests?: unknown[]; history?: unknown[] } = {},
) => {
  const all = remoteKeys();
  const find = (path: string) => all.find((item) => path.endsWith(`/${item.key}`));
  // Versions moved on by a change behind the page ("another admin").
  const moved = new Map<string, string>();
  const versionOf = (name: string) => moved.get(name) ?? remoteEtag(name);
  console.answer('GET /admin/v1/config/remote', (_body, state, _path, query) => {
    const refused = permitted(state, 'config.remote');
    if (refused) return refused;
    return query.get('cursor') === 'p2'
      ? { status: 200, json: page(all.slice(3), null, 'p1') }
      : { status: 200, json: page(all.slice(0, 3), 'p2') };
  });
  console.answer('GET /admin/v1/config/remote/{key}', (_body, state, path) => {
    const refused = permitted(state, 'config.remote');
    if (refused) return refused;
    const found = find(path);
    return found
      ? { status: 200, json: found, headers: { etag: versionOf(found.key) } }
      : problem(404, 'not_found');
  });
  console.answer('PUT /admin/v1/config/remote/{key}', (_body, state, path) => {
    const found = find(path);
    if (!found) return problem(404, 'not_found');
    const refused = permitted(state, found.permission_key);
    if (refused) return refused;
    if (state.calls.at(-1)?.ifMatch !== versionOf(found.key)) {
      return problem(412, 'precondition_failed');
    }
    return {
      status: 202,
      json: {
        approval_id: REMOTE_ACCEPTED,
        status: 'pending',
        expires_at: new Date(Date.now() + 72 * 3_600_000).toISOString(),
      },
    };
  });
  console.answer('GET /admin/v1/approvals', () => ({
    status: 200,
    json: page(options.requests ?? [remoteRequest()]),
  }));
  console.answer('GET /admin/v1/audit', (_body, _state, _path, query) => ({
    status: 200,
    json: page(
      query.get('target_id') === 'checkin.response_minutes' ? (options.history ?? []) : [],
    ),
  }));
  return {
    /** Another admin's change to a key: a new value and version, and a newer `ETag`. */
    changeBehind: (name: string, value: unknown) => {
      const found = all.find((item) => item.key === name)!;
      Object.assign(found, { value, version: found.version + 1 });
      const etag = `"${name.length}-${found.version}"`;
      moved.set(name, etag);
      return etag;
    },
  };
};

/** One remote-config change in the audit log, for the history. */
export const remoteAudit = () => ({
  id: '52',
  created_at: '2026-11-18T15:02:00.000Z',
  actor_kind: 'admin',
  admin_id: OTHER_ADMIN_ID,
  admin_display_name: 'Femi Admin',
  session_id: null,
  permission_key: 'config.remote',
  action: 'config.remote.update',
  target_type: 'remote_config',
  target_id: 'checkin.response_minutes',
  reason: 'Safety desk asked for 20.',
  approval_id: null,
  ip: null,
  user_agent: null,
  request_id: null,
});

export const STORE_IOS = 'https://apps.example.com/app/test-app/id0000000001';
export const STORE_ANDROID = 'https://play.example.com/store/apps/details?id=com.example.test';

const rule = (
  id: string,
  platform: 'ios' | 'android',
  min: string,
  latest: string,
  effective: string,
  current: boolean,
) => ({
  id: `00000000-0000-4000-8000-0000000000${id}`,
  platform,
  min_supported: min,
  latest,
  store_url: platform === 'ios' ? STORE_IOS : STORE_ANDROID,
  release_notes_key: `release.${latest.replaceAll('.', '_')}`,
  runtime_version: latest,
  effective_at: effective,
  download_mb: 48.5,
  min_os_version: platform === 'ios' ? '16.0' : '10',
  created_by: OTHER_ADMIN_ID,
  created_at: effective,
  is_current: current,
});

export const versionRules = () => [
  rule('a1', 'ios', '1.2.0', '1.3.0', '2026-11-12T10:00:00.000Z', true),
  rule('a2', 'android', '1.2.0', '1.3.0', '2026-11-12T10:00:00.000Z', true),
  rule('a3', 'ios', '1.1.0', '1.2.1', '2026-10-20T09:00:00.000Z', false),
];

/**
 * App versions as the API answers them: the rules, the preview of a version pair, and a new
 * rule saved at once (201) with its preview.
 */
export const answerVersions = (console: FakeConsole) => {
  const preview = (query: URLSearchParams) => ({
    platform: query.get('platform') ?? 'ios',
    min_supported: query.get('min_supported') ?? '',
    latest: query.get('latest') ?? '',
    window_days: 30,
    devices: 15150,
    below_min_supported: 2170,
    below_latest: 5060,
    share_below_min_supported: 2170 / 15150,
    share_below_latest: 5060 / 15150,
  });
  console.answer('GET /admin/v1/config/app-versions', (_body, state) => {
    const refused = permitted(state, 'config.app_versions');
    return refused ?? { status: 200, json: page(versionRules()) };
  });
  console.answer('GET /admin/v1/config/app-versions/preview', (_body, _state, _path, query) => ({
    status: 200,
    json: preview(query),
  }));
  console.answer('POST /admin/v1/config/app-versions', (body, state) => {
    const refused = permitted(state, 'config.app_versions');
    if (refused) return refused;
    const sent = body as Record<string, string>;
    const saved = {
      ...rule('b1', sent.platform as 'ios', sent.min_supported ?? '', sent.latest ?? '', '', false),
      ...sent,
      effective_at: sent.effective_at ?? new Date().toISOString(),
    };
    const query = new URLSearchParams({
      platform: sent.platform ?? '',
      min_supported: sent.min_supported ?? '',
      latest: sent.latest ?? '',
    });
    return { status: 201, json: { version: saved, preview: preview(query) } };
  });
  console.answer('GET /admin/v1/config/remote/{key}', (_body, state, path) => {
    const refused = permitted(state, 'config.remote');
    if (refused) return refused;
    const found = remoteKeys().find((item) => path.endsWith(`/${item.key}`));
    return found
      ? { status: 200, json: found, headers: { etag: remoteEtag(found.key) } }
      : problem(404, 'not_found');
  });
};

/** The two made-up admins, so "who" shows a name to an admin with `admins.read`. */
export const answerAdmins = (console: FakeConsole) => {
  console.answer('GET /admin/v1/admins', () => ({
    status: 200,
    json: page(
      [
        [ADMIN_ID, 'Kemi Admin'],
        [OTHER_ADMIN_ID, 'Femi Admin'],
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
      })),
    ),
  }));
};

export const LIVE_WINDOW_ID = '00000000-0000-4000-8000-00000000a1e1';
export const LIVE_APPROVAL_ID = '00000000-0000-4000-8000-000000003a91';
export const MAINTENANCE_REQUEST_ID = '00000000-0000-4000-8000-000000005d20';
export const MAINTENANCE_ACCEPTED = '00000000-0000-4000-8000-000000005d21';

const hours = (from: number) => new Date(Date.now() + from * 3_600_000).toISOString();

/** A live web window, read-only, ending in half an hour; and two that ended. */
export const maintenanceWindows = (change: Record<string, unknown> = {}) => [
  {
    id: LIVE_WINDOW_ID,
    kind: 'maintenance',
    platforms: ['web'],
    starts_at: hours(-0.25),
    ends_at: hours(0.5),
    message_key: 'maint.web_reindex',
    status_page_url: null,
    read_only: true,
    approval_id: LIVE_APPROVAL_ID,
    created_by: ADMIN_ID,
    created_at: hours(-3),
    cancelled_at: null,
    is_active: true,
    ...change,
  },
  {
    id: '00000000-0000-4000-8000-00000000a1e2',
    kind: 'required_update',
    platforms: ['ios', 'android'],
    starts_at: '2026-11-12T10:00:00.000Z',
    ends_at: null,
    message_key: 'maint.update_120',
    status_page_url: null,
    read_only: false,
    approval_id: null,
    created_by: OTHER_ADMIN_ID,
    created_at: '2026-11-11T10:00:00.000Z',
    cancelled_at: '2026-11-20T10:00:00.000Z',
    is_active: false,
  },
  {
    id: '00000000-0000-4000-8000-00000000a1e3',
    kind: 'maintenance',
    platforms: ['web'],
    starts_at: '2026-11-03T02:00:00.000Z',
    ends_at: '2026-11-03T02:30:00.000Z',
    message_key: 'maint.payments_switch',
    status_page_url: null,
    read_only: true,
    approval_id: null,
    created_by: OTHER_ADMIN_ID,
    created_at: '2026-11-02T10:00:00.000Z',
    cancelled_at: null,
    is_active: false,
  },
];

/** A window waiting for approval: it lives only in its request (TRX-028). */
export const maintenanceRequest = (change: Record<string, unknown> = {}) => ({
  ...remoteRequest(),
  id: MAINTENANCE_REQUEST_ID,
  permission_key: 'config.maintenance',
  action: 'config.maintenance.start',
  target_type: 'maintenance_windows',
  target_id: null,
  payload: {
    before: {},
    after: {
      kind: 'maintenance',
      platforms: ['ios', 'android', 'web'],
      starts_at: hours(26),
      ends_at: hours(27.5),
      message_key: 'maint.db_upgrade',
      read_only: true,
    },
  },
  reason: 'Database upgrade before launch.',
  requested_by: ADMIN_ID,
  ...change,
});

/**
 * Maintenance as the API answers it: the windows; a new window as a request (202); ending one
 * at once (200), or 409 when it is over; the banner key's catalogue rows; one approval.
 */
export const answerMaintenance = (
  console: FakeConsole,
  options: { windows?: unknown[]; requests?: unknown[] } = {},
) => {
  console.answer('GET /admin/v1/config/maintenance', (_body, state) => {
    const refused = permitted(state, 'config.maintenance');
    return refused ?? { status: 200, json: page(options.windows ?? maintenanceWindows()) };
  });
  // P-1015: the banner's read needs the session only, and answers four fields per window in force.
  console.answer('GET /admin/v1/config/maintenance/live', (_body, state) => {
    if (state.session !== 'signed_in') return problem(401, 'unauthenticated');
    const windows = (options.windows ?? maintenanceWindows()) as {
      id: string;
      platforms: string[];
      ends_at: string | null;
      read_only: boolean;
      is_active: boolean;
      cancelled_at: string | null;
    }[];
    return {
      status: 200,
      json: {
        items: windows
          .filter((window) => window.is_active && !window.cancelled_at)
          .map(({ id, platforms, ends_at, read_only }) => ({ id, platforms, ends_at, read_only })),
      },
    };
  });
  console.answer('POST /admin/v1/config/maintenance', (_body, state) => {
    const refused = permitted(state, 'config.maintenance');
    if (refused) return refused;
    return {
      status: 202,
      json: { approval_id: MAINTENANCE_ACCEPTED, status: 'pending', expires_at: hours(72) },
    };
  });
  console.answer('POST /admin/v1/config/maintenance/{id}/cancel', (_body, state, path) => {
    const refused = permitted(state, 'config.maintenance');
    if (refused) return refused;
    if (!path.includes(LIVE_WINDOW_ID)) return problem(409, 'illegal_state');
    return {
      status: 200,
      json: {
        ...maintenanceWindows()[0],
        is_active: false,
        cancelled_at: new Date().toISOString(),
      },
    };
  });
  console.answer('GET /admin/v1/approvals', () => ({
    status: 200,
    json: page(options.requests ?? [maintenanceRequest()]),
  }));
  console.answer('GET /admin/v1/approvals/{approval_id}', () => ({
    status: 200,
    json: {
      ...remoteRequest(),
      id: LIVE_APPROVAL_ID,
      status: 'executed',
      decided_by: OTHER_ADMIN_ID,
      decided_at: hours(-1),
    },
  }));
  console.answer('POST /admin/v1/approvals/{approval_id}/cancel', () => ({
    status: 200,
    json: { ...maintenanceRequest(), status: 'cancelled' },
  }));
  console.answer('GET /admin/v1/i18n', (_body, _state, _path, query) => ({
    status: 200,
    json: page(
      query.get('key') === 'maint.db_upgrade'
        ? [
            ['en', 'We are upgrading. Back by 00:30.', 'published'],
            ['pcm', 'We dey upgrade. We go back by 00:30.', 'published'],
            ['fr', 'Mise à jour en cours. Retour à 00:30.', 'reviewed'],
          ].map(([locale, value, status]) => ({
            key: 'maint.db_upgrade',
            locale,
            value,
            description: null,
            is_icu: false,
            status,
            max_length: null,
            updated_by: null,
            updated_at: at,
            reviewed_by: null,
            reviewed_at: null,
          }))
        : [],
    ),
  }));
};
