import { ADMIN_ID, OTHER_ADMIN_ID, permitted, problem, type FakeConsole } from './console-api';

// Made-up A31 flags for the fake API (MOD-02-ADM-01a), in the shapes `/admin/v1/config/flags`
// serves. Keys, members and reasons are invented for the tests.

export const MEMBER_ID = '00000000-0000-4000-8000-00000000b7e1';
export const FLAG_REQUEST_ID = '00000000-0000-4000-8000-00000000f1a9';

const at = '2026-11-17T09:40:00.000Z';
const flag = (
  key: string,
  description: string,
  change: Partial<{
    enabled: boolean;
    rollout_percent: number;
    rules: Record<string, unknown>;
    is_kill_switch: boolean;
    overrides_count: number;
    updated_by: string | null;
  }> = {},
) => ({
  key,
  description,
  enabled: true,
  rollout_percent: 100,
  rules: {},
  is_kill_switch: false,
  overrides_count: 0,
  updated_by: OTHER_ADMIN_ID,
  updated_at: at,
  ...change,
});

export const flags = () => [
  flag('spotlight.enabled', 'Spotlight on the discovery screen.', { is_kill_switch: true }),
  flag('locale.fr', 'French app text.', {
    enabled: true,
    rollout_percent: 10,
    rules: {
      platforms: ['ios', 'android'],
      app_version: { min: '1.3.0' },
      countries: ['NG'],
    },
    overrides_count: 2,
  }),
  flag('chat.voice_notes', 'Voice notes in chat.', { enabled: false, rollout_percent: 0 }),
  flag('payments.paused', 'Stops new payments.', {
    is_kill_switch: true,
    enabled: false,
    rollout_percent: 0,
  }),
  flag('discovery.boost', 'Boost for new members.', {
    rollout_percent: 50,
    rules: { roles: ['ACTIVE', 'SUPER'], countries: ['NG'] },
    updated_by: null,
  }),
];

/** A flag's version, as the API gives it in `ETag`: `updated_at` in microseconds. */
export const etagOf = (key: string) => `"${1_763_372_400_000_000 + key.length}"`;

export const flagRequest = (change: Record<string, unknown> = {}) => ({
  id: FLAG_REQUEST_ID,
  permission_key: 'config.flags',
  action: 'config.flag.update',
  target_type: 'feature_flags',
  target_id: 'locale.fr',
  payload: { before: { rollout_percent: 10 }, after: { rollout_percent: 20 } },
  reason: 'More French.',
  requested_by: OTHER_ADMIN_ID,
  requested_at: '2026-11-18T09:00:00.000Z',
  status: 'pending',
  decided_by: null,
  decided_at: null,
  decision_note: null,
  executed_at: null,
  execution_error: null,
  expires_at: new Date(Date.now() + 68 * 3_600_000 + 60_000).toISOString(),
  approver_id: null,
  ...change,
});

const page = <T>(items: T[]) => ({ items, next_cursor: null, prev_cursor: null, has_more: false });

export const FLAG_REQUEST_ACCEPTED = '00000000-0000-4000-8000-0000000f0a01';

/**
 * Answers the flag reads and writes as the API does: a change or a new flag is a request (202);
 * `enabled: false` alone on an enabled kill switch is done at once (200). A change whose
 * `If-Match` is not the flag's version is refused (412).
 */
export const answerFlags = (
  console: FakeConsole,
  options: { requests?: unknown[]; admins?: [string, string][] } = {},
) => {
  // Changes made behind the page ("another admin"), each moving the flag's version on.
  const changed = new Map<string, { fields: Record<string, unknown>; etag: string }>();
  const find = (path: string) => {
    const found = flags().find((item) => path.endsWith(`/${item.key}`));
    const change = found && changed.get(found.key);
    return found && change ? { ...found, ...change.fields } : found;
  };
  const versionOf = (key: string) => changed.get(key)?.etag ?? etagOf(key);
  console.answer('GET /admin/v1/config/flags', (_body, state) => {
    const refused = permitted(state, 'config.flags');
    return refused ?? { status: 200, json: page(flags()) };
  });
  console.answer('GET /admin/v1/config/flags/{key}', (_body, state, path) => {
    const refused = permitted(state, 'config.flags');
    if (refused) return refused;
    const found = find(path);
    return found
      ? { status: 200, json: found, headers: { etag: versionOf(found.key) } }
      : problem(404, 'not_found');
  });
  console.answer('GET /admin/v1/config/flags/{key}/overrides', (_body, _state, path) => ({
    status: 200,
    json: page(
      path.includes('/locale.fr/')
        ? [
            {
              flag_key: 'locale.fr',
              user_id: MEMBER_ID,
              enabled: true,
              reason: 'Test account for the French review.',
              created_at: at,
            },
          ]
        : [],
    ),
  }));
  console.answer('POST /admin/v1/config/flags', (body, state) => {
    const refused = permitted(state, 'config.flags');
    if (refused) return refused;
    if ((body as { key?: string }).key === 'locale.fr') return problem(409, 'duplicate');
    return {
      status: 202,
      json: {
        approval_id: FLAG_REQUEST_ACCEPTED,
        status: 'pending',
        expires_at: new Date(Date.now() + 72 * 3_600_000).toISOString(),
      },
    };
  });
  console.answer('PATCH /admin/v1/config/flags/{key}', (body, state, path) => {
    const refused = permitted(state, 'config.flags');
    if (refused) return refused;
    const found = find(path);
    if (!found) return problem(404, 'not_found');
    const last = state.calls.at(-1);
    if (last?.ifMatch !== versionOf(found.key)) return problem(412, 'precondition_failed');
    const change = body as Record<string, unknown>;
    const fields = Object.keys(change).filter((key) => key !== 'reason');
    if (found.is_kill_switch && found.enabled && fields.length === 1 && change.enabled === false) {
      return { status: 200, json: { ...found, enabled: false } };
    }
    return {
      status: 202,
      json: {
        approval_id: FLAG_REQUEST_ACCEPTED,
        status: 'pending',
        expires_at: new Date(Date.now() + 72 * 3_600_000).toISOString(),
      },
    };
  });
  console.answer('GET /admin/v1/approvals', () => ({
    status: 200,
    json: page(options.requests ?? [flagRequest()]),
  }));
  console.answer('GET /admin/v1/admins', () => ({
    status: 200,
    json: page(
      (
        options.admins ?? [
          [ADMIN_ID, 'Kemi Admin'],
          [OTHER_ADMIN_ID, 'Femi Admin'],
        ]
      ).map(([id, display_name]) => ({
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
  console.answer('GET /admin/v1/audit', (_body, _state, _path, query) => ({
    status: 200,
    json: page(
      query.get('target_id') === 'locale.fr'
        ? [
            {
              id: '41',
              created_at: '2026-11-18T15:02:00.000Z',
              actor_kind: 'admin',
              admin_id: OTHER_ADMIN_ID,
              admin_display_name: 'Femi Admin',
              session_id: null,
              permission_key: 'config.flags',
              action: 'config.flag.update',
              target_type: 'feature_flags',
              target_id: 'locale.fr',
              reason: 'Description changed.',
              approval_id: null,
              ip: null,
              user_agent: null,
              request_id: null,
            },
          ]
        : [],
    ),
  }));
  return {
    /** Another admin's change to a flag: its fields as given, and a newer version (`ETag`). */
    changeBehind: (key: string, fields: Record<string, unknown>) => {
      const etag = `"${2_000_000_000_000_000 + changed.size + 1}"`;
      changed.set(key, { fields: { ...changed.get(key)?.fields, ...fields }, etag });
      return etag;
    },
  };
};
