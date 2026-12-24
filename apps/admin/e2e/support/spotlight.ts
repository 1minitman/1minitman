import { problem, type FakeConsole } from './console-api';

// A24's Spotlight turns (P-0894) on the fake API: a made-up week in Lagos (city 17) across the
// three rotations, in the API's order (rotation, position, start); city 99 is outside the admin's
// scope (404). Skip and cancel move a scheduled turn; anything else is 409 `illegal_state`. One
// turn was moved on by another admin while the list was shown (409), one is outside the scope
// (404). Every list query is kept, to check the week and city sent.

export const GOLD = '0191a2b3-c4d5-7e6f-8a9b-710000000001';
export const DELETED = '0191a2b3-c4d5-7e6f-8a9b-710000000002';
export const LIVE = '0191a2b3-c4d5-7e6f-8a9b-710000000003';
export const MOVED_ON = '0191a2b3-c4d5-7e6f-8a9b-710000000004';
export const OUTSIDE = '0191a2b3-c4d5-7e6f-8a9b-710000000005';
export const DONE = '0191a2b3-c4d5-7e6f-8a9b-710000000006';

type Turn = Record<string, unknown> & { id: string; status: string; turn_no: number };

const make = (over: Partial<Turn> & Pick<Turn, 'id' | 'turn_no'>): Turn => ({
  user_id: '0191a2b3-c4d5-7e6f-8a9b-7f0000000001',
  city_id: 17,
  week_start: '2026-12-21',
  position: 1,
  is_priority: false,
  starts_at: '2026-12-21T18:00:00.000Z',
  ends_at: '2026-12-21T18:30:00.000Z',
  status: 'scheduled',
  impressions: 0,
  likes_received: 0,
  nickname: 'Ada',
  photo: { url: null, url_expires_at: null },
  ...over,
});

export const answerSpotlight = (console: FakeConsole) => {
  const turns: Turn[] = [
    make({ id: GOLD, turn_no: 1, position: 1, is_priority: true, nickname: 'Ada' }),
    make({ id: DELETED, turn_no: 1, position: 2, nickname: null }),
    make({
      id: LIVE,
      turn_no: 1,
      position: 3,
      nickname: 'Bisi',
      status: 'live',
      impressions: 120,
      likes_received: 7,
    }),
    make({ id: MOVED_ON, turn_no: 1, position: 4, nickname: 'Chidi' }),
    make({ id: OUTSIDE, turn_no: 1, position: 5, nickname: 'Dayo' }),
    make({
      id: DONE,
      turn_no: 2,
      position: 1,
      nickname: 'Efe',
      status: 'done',
      starts_at: '2026-12-23T18:00:00.000Z',
      ends_at: '2026-12-23T18:30:00.000Z',
      impressions: 340,
      likes_received: 12,
    }),
  ];
  const queries: { week: string | null; city_id: string | null }[] = [];

  console.answer('GET /admin/v1/spotlight', (_body, _state, _path, query) => {
    queries.push({ week: query.get('week'), city_id: query.get('city_id') });
    if (query.get('city_id') === '99') return problem(404, 'not_found');
    const items = query.get('city_id') === '17' ? turns : [];
    return { status: 200, json: { items } };
  });

  for (const action of ['skip', 'cancel'] as const) {
    for (const turn of turns) {
      console.answer(`POST /admin/v1/spotlight/${turn.id}/${action}`, () => {
        if (turn.id === OUTSIDE) return problem(404, 'not_found');
        if (turn.id === MOVED_ON) {
          // Another admin skipped it meanwhile.
          turn.status = 'skipped';
          return problem(409, 'illegal_state');
        }
        if (turn.status !== 'scheduled') return problem(409, 'illegal_state');
        turn.status = action === 'skip' ? 'skipped' : 'cancelled';
        return { status: 200, json: turn };
      });
    }
  }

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

  return { turns, queries };
};
