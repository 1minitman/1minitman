import { OTHER_ADMIN_ID, permitted, problem, type FakeConsole } from './console-api';

// Made-up sign-in attempts for the A03e sign-in log (P-0373), `GET /admin-login-attempts`.
// Times are fixed instants; the spec runs in Africa/Lagos (UTC+1). Two pages, as the API's
// keyset gives them: the cursor is the page's number here.

export interface LoginAttemptFixture {
  id: string;
  created_at: string;
  admin_id: string | null;
  step: 'password' | 'mfa' | 'invite';
  success: boolean;
  failure_reason: string | null;
  ip: string | null;
  ip_country: string | null;
  ip_city: string | null;
  user_agent: string | null;
}

export const UA = {
  safariIphone:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
  chromeMac:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
};

const attempt = (
  over: Partial<LoginAttemptFixture> & Pick<LoginAttemptFixture, 'id' | 'created_at'>,
): LoginAttemptFixture => ({
  admin_id: OTHER_ADMIN_ID,
  step: 'password',
  success: true,
  failure_reason: null,
  ip: '102.89.34.17',
  ip_country: 'NG',
  ip_city: 'Lagos',
  user_agent: UA.safariIphone,
  ...over,
});

/** The first page, newest first. */
export const firstPage = () => [
  attempt({ id: '9105', created_at: '2026-12-12T09:14:05.000Z', step: 'mfa' }),
  attempt({ id: '9104', created_at: '2026-12-12T09:13:41.000Z' }),
  attempt({
    id: '9103',
    created_at: '2026-12-12T08:02:10.000Z',
    admin_id: null,
    success: false,
    failure_reason: 'unknown_email',
    ip: '2001:db8:abcd:12::1',
    ip_country: null,
    ip_city: null,
    user_agent: 'curl/8.4.0',
  }),
  attempt({
    id: '9102',
    created_at: '2026-12-12T07:40:00.000Z',
    admin_id: '00000000-0000-4000-8000-0000000000ff',
    step: 'mfa',
    success: false,
    failure_reason: 'wrong_totp',
    user_agent: UA.chromeMac,
  }),
];

/** The second, older page. */
export const secondPage = () => [
  attempt({
    id: '9050',
    created_at: '2026-12-11T18:00:00.000Z',
    step: 'invite',
    success: false,
    failure_reason: 'brand_new_reason',
    ip: null,
    ip_country: null,
    ip_city: null,
    user_agent: null,
  }),
];

export const answerSignInLog = (
  console: FakeConsole,
  {
    pages = [firstPage(), secondPage()],
    fail = false,
    prefix,
  }: {
    pages?: LoginAttemptFixture[][];
    /** Answer the list with a 500 carrying a request id. */
    fail?: boolean;
    /** `admin.alerts.prefix` as remote config holds it; unset, the key is not found. */
    prefix?: unknown;
  } = {},
) => {
  console.answer('GET /admin/v1/admin-login-attempts', (_body, state, _path, query) => {
    const refused = permitted(state, 'audit.read');
    if (refused) return refused;
    if (fail) return problem(500, 'internal');
    const index = Number(query.get('cursor') ?? '0');
    const items = pages[index] ?? [];
    return {
      status: 200,
      json: {
        items,
        next_cursor: index + 1 < pages.length ? String(index + 1) : null,
        prev_cursor: index > 0 ? String(index - 1) : null,
        has_more: index + 1 < pages.length,
      },
    };
  });
  console.answer('GET /admin/v1/config/remote/{key}', (_body, state, path) => {
    const refused = permitted(state, 'config.remote');
    if (refused) return refused;
    if (!path.endsWith('/admin.alerts.prefix') || prefix === undefined) {
      return problem(404, 'not_found');
    }
    return {
      status: 200,
      headers: { etag: '"1"' },
      json: {
        key: 'admin.alerts.prefix',
        value: prefix,
        value_type: 'json',
        description: 'Prefix lengths that make one network for the alerts',
        is_public: false,
        source_ref: 'ADMIN A03',
        version: 1,
        permission_key: 'config.remote',
        min_value: null,
        max_value: null,
        unit: null,
        group_key: 'admin',
        updated_by: null,
        updated_at: '2026-11-01T00:00:00.000Z',
      },
    };
  });
};

/** The search parameters of every list read. */
export const signInLogQueries = (console: FakeConsole) =>
  console.state.calls
    .filter((call) => call.path === '/admin/v1/admin-login-attempts')
    .map((call) => new URLSearchParams(call.query));
