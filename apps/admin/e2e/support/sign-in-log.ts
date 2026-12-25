import { OTHER_ADMIN_ID, permitted, problem, type FakeConsole } from './console-api';

// Made-up sign-in attempts for the A03e sign-in log (P-0373), `GET /admin-login-attempts`.
// Times are fixed instants; the spec runs in Africa/Lagos (UTC+1). Two pages, as the API's
// keyset gives them: the cursor is the page's number here. The filters (TRX-201) are honoured
// on each page as the API applies them, so a spec sees what the console asked for.

export interface LoginAttemptFixture {
  id: string;
  created_at: string;
  admin_id: string | null;
  admin_display_name: string | null;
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
  admin_display_name: null,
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
  attempt({
    id: '9105',
    created_at: '2026-12-12T09:14:05.000Z',
    step: 'mfa',
    admin_display_name: 'Bola Admin',
  }),
  // No name from the API: the console's own lookup, or "An admin".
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

/** An address as a number and its width in bits (32 or 128); null when it is not one. */
const addressBits = (text: string): { value: bigint; width: number } | null => {
  const v4 = text.split('.');
  if (v4.length === 4 && v4.every((part) => /^\d{1,3}$/.test(part) && Number(part) < 256)) {
    return { value: v4.reduce((sum, part) => sum * 256n + BigInt(part), 0n), width: 32 };
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const groups =
    halves.length === 2
      ? [...head, ...Array<string>(8 - head.length - tail.length).fill('0'), ...tail]
      : head;
  if (groups.length !== 8 || !groups.every((group) => /^[0-9a-f]{1,4}$/i.test(group))) return null;
  return {
    value: groups.reduce((sum, group) => sum * 65536n + BigInt(`0x${group}`), 0n),
    width: 128,
  };
};

/** Whether an address lies in a network: one address, or a CIDR block of either family. */
const inNetwork = (ip: string | null, network: string) => {
  const [address = '', bits] = network.split('/');
  const a = ip ? addressBits(ip) : null;
  const n = addressBits(address);
  if (!a || !n || a.width !== n.width) return false;
  const shift = BigInt(n.width - (bits === undefined ? n.width : Number(bits)));
  return a.value >> shift === n.value >> shift;
};

/** The API's filters, joined with "and": `from` inclusive, `to` exclusive. */
const matches = (item: LoginAttemptFixture, query: URLSearchParams) => {
  const success = query.get('success');
  const step = query.get('step');
  const admin = query.get('admin_id');
  const from = query.get('from');
  const to = query.get('to');
  const network = query.get('network');
  return (
    (success === null || String(item.success) === success) &&
    (step === null || item.step === step) &&
    (admin === null || item.admin_id === admin) &&
    (from === null || Date.parse(item.created_at) >= Date.parse(from)) &&
    (to === null || Date.parse(item.created_at) < Date.parse(to)) &&
    (network === null || inNetwork(item.ip, network))
  );
};

export const answerSignInLog = (
  console: FakeConsole,
  {
    pages = [firstPage(), secondPage()],
    fail = false,
    prefix,
    prefixNeedsStepUp = false,
  }: {
    pages?: LoginAttemptFixture[][];
    /** Answer the list with a 500 carrying a request id. */
    fail?: boolean;
    /** `admin.alerts.prefix` as remote config holds it; unset, the key is not found. */
    prefix?: unknown;
    /** P-1015: the prefix read alone answers `reauth_required` until a step-up is posted. */
    prefixNeedsStepUp?: boolean;
  } = {},
) => {
  console.answer('GET /admin/v1/admin-login-attempts', (_body, state, _path, query) => {
    const refused = permitted(state, 'audit.read');
    if (refused) return refused;
    if (fail) return problem(500, 'internal');
    const index = Number(query.get('cursor') ?? '0');
    const items = (pages[index] ?? []).filter((item) => matches(item, query));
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
    const steppedUp = state.calls.some((call) => call.path === '/admin/v1/auth/step-up');
    if (prefixNeedsStepUp && !steppedUp) {
      return problem(403, 'reauth_required', { permission: 'config.remote' });
    }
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
