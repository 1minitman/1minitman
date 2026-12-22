import { problem, type FakeConsole } from './console-api';

// A17's risk views (P-0795) on the fake API. Cross-border and blocks answer for any window and
// echo it; the related accounts are one member's three links, one of them reviewed; devices and
// IP addresses are short lists, filtered and sorted as asked. A link's review is 200 under
// If-Match as its review time quoted (or "unreviewed"), else 412. A device ban or its lifting is
// 202 with an approval request, or 409 `illegal_state` when the device is already in that state.
// `options.scoped` makes the network views refuse a grant that is not global (403 `permission`).

export const MEMBER = '0d9e6c1a-4b7f-4a52-9a43-0c7d2c1f9e10';
export const LINKED = '7a1f0c2e-5d3b-4c8a-9e21-3b4c5d6e7f80';
export const OUTSIDE = '9b2e1d3f-6e4c-4d9b-8f32-4c5d6e7f8091';
export const BAN_APPROVAL = '0191a2b3-c4d5-7e6f-8a9b-b30000000001';
export const PENDING_APPROVAL = '0191a2b3-c4d5-7e6f-8a9b-b30000000002';
export const HASH_RISKY = 'a1'.repeat(32);
export const HASH_BANNED = 'b2'.repeat(32);
export const HASH_WAITING = 'c3'.repeat(32);
export const REVIEWED_AT = '2026-12-20T09:30:00.123456Z';

const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
const day = (back: number) => new Date(Date.now() - back * 86_400_000).toISOString().slice(0, 10);
const member = (user_id: string | null, nickname: string | null, country: string | null) => ({
  user_id,
  nickname,
  country,
  erased: false,
});

interface FakeLink {
  id: string;
  review_status: string;
  reviewed_at: string | null;
  [field: string]: unknown;
}

const link = (over: Record<string, unknown>): FakeLink => ({
  id: '00000000-0000-4000-8000-000000000001',
  member: member(MEMBER, 'Ada', 'NG'),
  linked: member(LINKED, 'Ade', 'NG'),
  linked_banned: false,
  link_type: 'device',
  confidence: 0.92,
  review_status: 'unreviewed',
  reviewed_by: null,
  reviewed_at: null,
  created_at: '2026-12-18T08:00:00Z',
  ...over,
});

interface FakeDevice {
  fingerprint_hash: string;
  risk_score: number;
  banned_at: string | null;
  last_seen_at: string;
  [field: string]: unknown;
}

const device = (over: Record<string, unknown>): FakeDevice => ({
  fingerprint_hash: HASH_RISKY,
  risk_score: 0.87,
  risk_reasons: ['farm', 'emulator'],
  linked_users: 6,
  banned_at: null,
  ban_reason: null,
  banned_by: null,
  pending_approval_id: null,
  first_seen_at: '2026-11-01T10:00:00Z',
  last_seen_at: '2026-12-21T10:00:00Z',
  ...over,
});

interface FakeIp {
  ip: string;
  is_vpn: boolean | null;
  is_hosting: boolean | null;
  risk_score: number;
  updated_at: string;
  [field: string]: unknown;
}

const ip = (over: Record<string, unknown>): FakeIp => ({
  ip: '203.0.113.7',
  asn: 64500,
  as_org: 'Example Hosting',
  country: 'NL',
  is_vpn: true,
  is_hosting: true,
  risk_score: 0.91,
  updated_at: '2026-12-21T12:00:00Z',
  ...over,
});

export const answerSafetyRisk = (console: FakeConsole, options: { scoped?: boolean } = {}) => {
  const links = [
    link({}),
    link({
      id: '00000000-0000-4000-8000-000000000002',
      linked: member(OUTSIDE, null, null),
      link_type: 'phone',
      confidence: 0.6,
    }),
    link({
      id: '00000000-0000-4000-8000-000000000003',
      linked: member('5c3f2e4a-7f5d-4eac-9a43-5d6e7f8091a2', 'Bisi', 'GH'),
      linked_banned: true,
      link_type: 'payment',
      confidence: 0.45,
      review_status: 'confirmed',
      reviewed_by: { admin_id: '0191a2b3-c4d5-7e6f-8a9b-c00000000001', display_name: 'Tola' },
      reviewed_at: REVIEWED_AT,
    }),
  ];
  const devices = [
    device({}),
    device({
      fingerprint_hash: HASH_BANNED,
      risk_score: 0.95,
      risk_reasons: [],
      linked_users: 2,
      banned_at: '2026-12-10T10:00:00Z',
      ban_reason: 'Account farm',
      banned_by: { admin_id: '0191a2b3-c4d5-7e6f-8a9b-c00000000001', display_name: 'Tola' },
      last_seen_at: '2026-12-11T10:00:00Z',
    }),
    device({
      fingerprint_hash: HASH_WAITING,
      risk_score: 0.4,
      risk_reasons: ['many_accounts'],
      pending_approval_id: PENDING_APPROVAL,
      last_seen_at: '2026-12-22T09:00:00Z',
    }),
  ];
  const ips = [
    ip({}),
    ip({
      ip: '198.51.100.20',
      asn: null,
      as_org: null,
      country: null,
      is_vpn: null,
      is_hosting: false,
      risk_score: 0.3,
      updated_at: '2026-12-22T08:00:00Z',
    }),
  ];
  const state = { illegal: false };
  const global = () => (options.scoped ? problem(403, 'permission') : null);

  console.answer('GET /admin/v1/risk/cross-border', (_body, _fake, _path, query) => ({
    status: 200,
    json: {
      new_gold_abroad_limit: 5,
      new_gold_abroad: [
        { member: member(MEMBER, 'Ada', 'NG'), count: 5 },
        { member: member(OUTSIDE, null, null), count: 2 },
      ],
      filtered_dm_requests_by_day: [
        { day: day(1), count: Number(query.get('days')) },
        { day: day(2), count: 4 },
      ],
      money_scam_escalations_by_day: [{ day: day(1), count: 1 }],
      money_report_members: [{ member: member(LINKED, 'Ade', 'NG'), count: 3 }],
      warned_messages: [
        { day: day(1), sender_country: 'NG', receiver_country: 'GB', count: 2 },
        { day: day(2), sender_country: 'NG', receiver_country: 'GB', count: 5 },
        { day: day(2), sender_country: 'GH', receiver_country: null, count: 3 },
      ],
    },
  }));

  console.answer('GET /admin/v1/risk/blocks', () => ({
    status: 200,
    json: {
      by_day: [
        { day: day(2), count: 9 },
        { day: day(1), count: 12 },
      ],
      by_surface: [
        { surface: 'chat_actions', count: 14 },
        { surface: 'report', count: 7 },
      ],
      blocked_by_many: [{ member: member(LINKED, 'Ade', 'NG'), count: 11 }],
      unblock_rate: 0.125,
    },
  }));

  console.answer('GET /admin/v1/risk/identity-links', (_body, _fake, _path, query) =>
    query.get('user_id') === MEMBER
      ? { status: 200, json: { items: links, next_cursor: null } }
      : { status: 200, json: { items: [], next_cursor: null } },
  );
  for (const item of links) {
    console.answer(`PATCH /admin/v1/risk/identity-links/${item.id}`, (body, fake) => {
      if (fake.calls.at(-1)?.ifMatch !== `"${item.reviewed_at ?? 'unreviewed'}"`) {
        return problem(412, 'precondition_failed');
      }
      const sent = body as { review_status: string };
      Object.assign(item, {
        review_status: sent.review_status,
        reviewed_by: { admin_id: '0191a2b3-c4d5-7e6f-8a9b-c00000000009', display_name: 'You' },
        reviewed_at: '2026-12-22T10:00:00.000001Z',
      });
      return { status: 200, json: item, headers: { etag: `"${item.reviewed_at}"` } };
    });
  }

  console.answer('GET /admin/v1/risk/devices', (_body, _fake, _path, query) => {
    const refused = global();
    if (refused) return refused;
    const banned = query.get('banned');
    const items = devices
      .filter((item) => banned === null || (item.banned_at !== null) === (banned === 'true'))
      .sort((a, b) =>
        query.get('sort') === 'last_seen_at:desc'
          ? b.last_seen_at.localeCompare(a.last_seen_at)
          : b.risk_score - a.risk_score,
      );
    return { status: 200, json: { items, next_cursor: null } };
  });
  for (const verb of ['ban', 'unban'] as const) {
    for (const item of devices) {
      console.answer(`POST /admin/v1/risk/devices/${item.fingerprint_hash}/${verb}`, () => {
        if (state.illegal) return problem(409, 'illegal_state');
        return {
          status: 202,
          json: { approval_id: BAN_APPROVAL, status: 'pending', expires_at: at(48 * 60) },
        };
      });
    }
  }

  console.answer('GET /admin/v1/risk/ips', (_body, _fake, _path, query) => {
    const refused = global();
    if (refused) return refused;
    const flag = (value: boolean | null, wanted: string | null) =>
      wanted === null || value === (wanted === 'true');
    const items = ips
      .filter(
        (item) =>
          flag(item.is_vpn, query.get('is_vpn')) && flag(item.is_hosting, query.get('is_hosting')),
      )
      .sort((a, b) =>
        query.get('sort') === 'updated_at:desc'
          ? b.updated_at.localeCompare(a.updated_at)
          : b.risk_score - a.risk_score,
      );
    return { status: 200, json: { items, next_cursor: null } };
  });

  return { links, devices, ips, state };
};
