import { OTHER_ADMIN_ID, permitted, problem, type FakeConsole } from './console-api';
import { remoteEtag } from './config';

// A24's tuning screen (P-0892) on the fake API: remote-config keys with their `group_key` as
// seeded (the daily caps, an OTP key under `otp`, a nickname key under `nickname`,
// `export.link_valid_days` under `privacy`, the deferred Gold carrier key, an admin key), listed
// in two pages; one key with its `ETag`; a change answered as a request (202), refused (412) when
// `If-Match` is not the version. No change is waiting.

export const TUNING_ACCEPTED = '00000000-0000-4000-8000-00000000b0a2';
const at = '2026-12-20T09:00:00.000Z';
/** Femi Admin in `answerAdmins`. */
export const CHANGER = OTHER_ADMIN_ID;

const key = (
  name: string,
  group_key: string,
  value: unknown,
  change: Partial<{
    value_type: 'int' | 'number' | 'bool' | 'string' | 'json';
    min_value: number | null;
    max_value: number | null;
    unit: string | null;
    is_public: boolean;
    source_ref: string | null;
    version: number;
    updated_by: string | null;
  }> = {},
) => ({
  key: name,
  value,
  value_type: 'int' as const,
  description: `Test setting ${name}.`,
  is_public: false,
  source_ref: null,
  version: 1,
  permission_key: 'config.remote',
  min_value: null,
  max_value: null,
  unit: null,
  group_key,
  updated_by: null,
  updated_at: at,
  ...change,
});

export const tuningKeys = () => [
  key('admin.session_idle_minutes', 'admin', 30, { unit: 'minutes' }),
  key('discovery.daily_cap.basic', 'discovery', 25, {
    min_value: 1,
    max_value: 200,
    unit: 'specs a day',
    is_public: true,
    source_ref: 'OD-03',
    version: 3,
    updated_by: CHANGER,
  }),
  key('discovery.daily_cap.verified_free', 'discovery', 50, {
    min_value: 1,
    max_value: 500,
    unit: 'specs a day',
    is_public: true,
    source_ref: 'OD-03',
  }),
  key('export.link_valid_days', 'privacy', 7, { unit: 'days' }),
  key('gold.carrier_recheck_days', 'gold', 90, { unit: 'days' }),
  key('intro.voice_max_seconds', 'intro', 20, {
    min_value: 5,
    max_value: 20,
    unit: 'seconds',
    is_public: true,
  }),
  key('nickname.hold_days', 'nickname', 90, { unit: 'days' }),
  key('otp.ttl_minutes', 'otp', 10, { unit: 'minutes', is_public: true }),
];

const page = <T>(items: T[], next: string | null = null, prev: string | null = null) => ({
  items,
  next_cursor: next,
  prev_cursor: prev,
  has_more: next !== null,
});

export const answerTuning = (console: FakeConsole) => {
  const all = tuningKeys();
  const find = (path: string) => all.find((item) => path.endsWith(`/${item.key}`));
  console.answer('GET /admin/v1/config/remote', (_body, state, _path, query) => {
    const refused = permitted(state, 'config.remote');
    if (refused) return refused;
    return query.get('cursor') === 'p2'
      ? { status: 200, json: page(all.slice(5), null, 'p1') }
      : { status: 200, json: page(all.slice(0, 5), 'p2') };
  });
  console.answer('GET /admin/v1/config/remote/{key}', (_body, state, path) => {
    const refused = permitted(state, 'config.remote');
    if (refused) return refused;
    const found = find(path);
    return found
      ? { status: 200, json: found, headers: { etag: remoteEtag(found.key) } }
      : problem(404, 'not_found');
  });
  console.answer('PUT /admin/v1/config/remote/{key}', (_body, state, path) => {
    const found = find(path);
    if (!found) return problem(404, 'not_found');
    const refused = permitted(state, found.permission_key);
    if (refused) return refused;
    if (state.calls.at(-1)?.ifMatch !== remoteEtag(found.key)) {
      return problem(412, 'precondition_failed');
    }
    return {
      status: 202,
      json: {
        approval_id: TUNING_ACCEPTED,
        status: 'pending',
        expires_at: new Date(Date.now() + 72 * 3_600_000).toISOString(),
      },
    };
  });
  console.answer('GET /admin/v1/approvals', () => ({ status: 200, json: page([]) }));
  console.answer('GET /admin/v1/audit', () => ({ status: 200, json: page([]) }));
};
