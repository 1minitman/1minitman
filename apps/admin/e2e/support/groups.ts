import { problem, type FakeConsole } from './console-api';

// A18's group list (P-0887) on the fake API: a few made-up groups across the statuses; the list's
// filters (status by default `pending_review`, city, join rule, has reports, name) oldest first;
// the five list actions with their 409s (approve only from review; pause only an active group;
// resume only a paused one; remove anything not removed; dismiss reports only with one open);
// and the markets' cities for an admin holding config.markets. Never a message.

export const WAITING = '0191a2b3-c4d5-7e6f-8a9b-610000000001';
export const ACTIVE = '0191a2b3-c4d5-7e6f-8a9b-610000000002';
export const PAUSED = '0191a2b3-c4d5-7e6f-8a9b-610000000003';
export const REMOVED = '0191a2b3-c4d5-7e6f-8a9b-610000000004';
export const REPORTED = '0191a2b3-c4d5-7e6f-8a9b-610000000005';
export const MOVED_ON = '0191a2b3-c4d5-7e6f-8a9b-610000000006';

type Group = Record<string, unknown> & {
  id: string;
  name: string;
  status: string;
  city_id: number | null;
  join_rule: string;
  created_at: string;
  reports: number;
};

const make = (over: Partial<Group> & Pick<Group, 'id' | 'name'>): Group => ({
  description: 'Readers who meet once a month.',
  owner_id: '0191a2b3-c4d5-7e6f-8a9b-6f0000000001',
  owner_nickname: 'Tolu',
  owner_role: 'CLASSIC',
  city_id: 17,
  city_name: 'Lagos',
  join_rule: 'public',
  post_rule: 'premium_plus',
  status: 'pending_review',
  member_count: 1,
  max_members: 500,
  created_at: '2026-12-20T09:00:00.000Z',
  reports: 0,
  ...over,
});

const ROW_KEYS = [
  'id',
  'name',
  'description',
  'owner_id',
  'owner_nickname',
  'owner_role',
  'city_id',
  'city_name',
  'join_rule',
  'post_rule',
  'status',
  'member_count',
  'max_members',
  'created_at',
] as const;
const row = (group: Group) => Object.fromEntries(ROW_KEYS.map((key) => [key, group[key]]));

export const answerGroups = (console: FakeConsole) => {
  const groups: Group[] = [
    make({ id: WAITING, name: 'Lagos Book Club', created_at: '2026-12-19T09:00:00.000Z' }),
    make({
      id: MOVED_ON,
      name: 'Sunday Runners',
      created_at: '2026-12-21T09:00:00.000Z',
      city_id: null,
      city_name: null,
      owner_nickname: null,
      owner_role: 'SUPER',
      join_rule: 'ask',
    }),
    make({
      id: ACTIVE,
      name: 'Abuja Hikers',
      status: 'active',
      city_id: 18,
      city_name: 'Abuja',
      member_count: 42,
    }),
    make({
      id: PAUSED,
      name: 'Film Nights',
      status: 'paused',
      created_at: '2026-12-18T09:00:00.000Z',
    }),
    make({ id: REMOVED, name: 'Gone Group', status: 'removed' }),
    make({ id: REPORTED, name: 'Loud Debates', status: 'active', reports: 2, join_rule: 'invite' }),
  ];
  const find = (path: string) => groups.find((item) => path.includes(item.id));

  console.answer('GET /admin/v1/groups', (_body, _state, _path, query) => {
    let items = groups.filter((item) => item.status === (query.get('status') ?? 'pending_review'));
    const city = query.get('city_id');
    if (city) items = items.filter((item) => String(item.city_id) === city);
    const join = query.get('join_rule');
    if (join) items = items.filter((item) => item.join_rule === join);
    if (query.get('has_reports') === 'true') items = items.filter((item) => item.reports > 0);
    const q = query.get('q');
    if (q) items = items.filter((item) => item.name.toLowerCase().includes(q.toLowerCase()));
    items.sort((a, b) => a.created_at.localeCompare(b.created_at));
    return {
      status: 200,
      json: { items: items.map(row), next_cursor: null, has_more: false },
    };
  });

  console.answer('GET /admin/v1/config/markets/cities', () => ({
    status: 200,
    json: {
      items: [
        { id: 17, name: 'Lagos', country: 'NG' },
        { id: 18, name: 'Abuja', country: 'NG' },
      ],
      next_cursor: null,
      has_more: false,
    },
  }));

  const transitions: Record<string, { from: string[]; to: string | null; refusal: string }> = {
    approve: { from: ['pending_review'], to: 'active', refusal: 'not_pending' },
    pause: { from: ['active'], to: 'paused', refusal: 'illegal_state' },
    resume: { from: ['paused'], to: 'active', refusal: 'illegal_state' },
    remove: {
      from: ['pending_review', 'active', 'paused'],
      to: 'removed',
      refusal: 'illegal_state',
    },
    'dismiss-reports': {
      from: ['pending_review', 'active', 'paused'],
      to: null,
      refusal: 'illegal_state',
    },
  };
  for (const group of groups) {
    for (const [action, rule] of Object.entries(transitions)) {
      console.answer(`POST /admin/v1/groups/${group.id}/${action}`, (_body, _fake, path) => {
        const item = find(path);
        if (!item) return problem(404, 'not_found');
        // "Sunday Runners" was approved by another admin while the list was shown.
        if (item.id === MOVED_ON && action === 'approve') return problem(409, 'not_pending');
        if (!rule.from.includes(item.status)) return problem(409, rule.refusal);
        if (action === 'dismiss-reports') {
          if (item.reports === 0) return problem(409, 'illegal_state');
          item.reports = 0;
        } else if (rule.to) {
          item.status = rule.to;
        }
        return { status: 200, json: { ...row(item), rules: [], counts: {} } };
      });
    }
  }
  return { groups };
};
