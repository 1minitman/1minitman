import type { FakeConsole } from './console-api';

// Made-up members for the A09 directory (MOD-05-ADM-01, P-0688). The fake API stands in for
// `GET /admin/v1/members` and `POST /admin/v1/members/search` (P-0694, GAP-MOD05-18): rows carry
// no contact detail (rule 3), an exact email or phone (in the POST body only) finds its member
// and a partial one finds nothing (rule 4), and the list is already the admin's
// scope (rule 2), as the real API decides.

export const MEMBER_ADA = '0191a2b3-c4d5-7e6f-8a9b-0c1d2e3f4a5b';
export const MEMBER_KOFI = '0191a2b3-c4d5-7e6f-8a9b-1111aaaa2222';
export const MEMBER_ERASED = '0191a2b3-c4d5-7e6f-8a9b-3333bbbb4444';
export const ADA_EMAIL = 'ada@example.test';
export const EXPORT_APPROVAL = '0191a2b3-c4d5-7e6f-8a9b-5555cccc6666';

const row = (over: Record<string, unknown>): Record<string, unknown> => ({
  nickname: 'Member',
  age: 30,
  has_photo: true,
  tier: 'ACTIVE',
  plan: 'free',
  status: 'active',
  verified: true,
  country: 'NG',
  city: 'Lagos',
  signed_up_at: '2026-12-01T09:00:00.000Z',
  last_active_at: '2026-12-17T20:00:00.000Z',
  onboarding_step: 10,
  restrictions: [],
  open_reports: false,
  erased_at: null,
  ...over,
});

export const memberRows = () => [
  row({ id: MEMBER_ADA, nickname: 'Adaeze', age: 29, plan: 'gold', open_reports: true }),
  row({
    id: MEMBER_KOFI,
    nickname: 'Kofi',
    age: 33,
    country: 'GH',
    city: 'Accra',
    status: 'restricted',
    restrictions: ['restricted'],
    verified: false,
    has_photo: false,
    onboarding_step: 7,
  }),
  row({
    id: MEMBER_ERASED,
    nickname: null,
    age: null,
    status: 'deleted',
    has_photo: false,
    erased_at: '2026-12-10T12:00:00.000Z',
  }),
];

/** The API's `isContactShaped` (GAP-MOD05-18): searched in a POST body, refused in a URL. */
const contactShaped = (q: string) =>
  !/^[0-9a-f]{8}(-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?$/i.test(q) &&
  (q.includes('@') || q.startsWith('+') || /^\d{9,}$/.test(q.replace(/[\s\-.()[\]]/g, '')));

export const answerMembers = (console: FakeConsole, rows = memberRows()) => {
  const search = (state: { permissions: string[] }, query: URLSearchParams, q: string | null) => {
    if (!state.permissions.includes('users.read')) {
      return { status: 403, json: { reason: 'permission', status: 403, permission: 'users.read' } };
    }
    let items = rows;
    if (q) {
      const nickname = q.toLowerCase();
      items =
        q === ADA_EMAIL
          ? rows.filter((item) => item.id === MEMBER_ADA)
          : /^[0-9a-f]{8}$/i.test(q)
            ? rows.filter((item) => String(item.id).endsWith(q))
            : contactShaped(q)
              ? []
              : rows.filter((item) =>
                  String(item.nickname ?? '')
                    .toLowerCase()
                    .startsWith(nickname),
                );
    }
    const status = query.get('status')?.split(',');
    if (status) items = items.filter((item) => status.includes(String(item.status)));
    return { status: 200, json: { items, next_cursor: null, prev_cursor: null } };
  };
  console.answer('GET /admin/v1/members', (_body, state, _path, query) => {
    const q = query.get('q');
    // The API refuses a contact search in a URL (422) and never repeats it.
    if (q && contactShaped(q)) {
      return {
        status: 422,
        json: {
          reason: 'validation',
          status: 422,
          errors: [{ path: 'q', code: 'invalid_format' }],
        },
      };
    }
    return search(state, query, q);
  });
  console.answer('POST /admin/v1/members/search', (body, state, _path, query) => {
    const q = String((body as { q?: unknown } | null)?.q ?? '').trim();
    if (!contactShaped(q)) {
      return {
        status: 422,
        json: {
          reason: 'validation',
          status: 422,
          errors: [{ path: 'q', code: 'invalid_format' }],
        },
      };
    }
    return search(state, query, q);
  });
  console.answer('POST /admin/v1/members/sessions/revoke', (body) => {
    const ids = (body as { member_ids: string[] }).member_ids;
    return {
      status: 200,
      json: {
        results: ids.map((member_id) => ({ member_id, outcome: 'revoked', revoked: 2 })),
      },
    };
  });
  console.answer('POST /admin/v1/members/exports', () => ({
    status: 202,
    json: {
      approval_id: EXPORT_APPROVAL,
      status: 'pending',
      expires_at: new Date(Date.now() + 72 * 3_600_000).toISOString(),
    },
  }));
};
