import { problem, type FakeConsole } from './console-api';

// A27's member feedback (P-0744) on the fake API: a few made-up rows, the API's filters (rating,
// screen, platform, version, `from` inclusive and `to` exclusive), newest first, and each ISO
// week's count and average under the same filters, oldest week first. P-1323: a row opens one
// ticket (201), a second open is 409 `already_requested`, a gone member's row 409 `illegal_state`.

export const FEEDBACK_MEMBER = '0191a2b3-c4d5-7e6f-8a9b-8c0000000001';
/** The ticket the oldest row already has (P-1323). */
export const FEEDBACK_TICKET = '0191a2b3-c4d5-7e6f-8a9b-8e0000000001';
/** The ticket an open makes. */
export const OPENED_TICKET = '0191a2b3-c4d5-7e6f-8a9b-8e0000000002';

const rows = [
  {
    id: '0191a2b3-c4d5-7e6f-8a9b-8d0000000001',
    member_id: FEEDBACK_MEMBER,
    rating: 5,
    text: 'Love the daily picks',
    screen_code: 'D1',
    platform: 'ios',
    app_version: '1.4.0',
    created_at: '2026-12-18T10:00:00.000Z',
    ticket_id: null as string | null,
  },
  {
    id: '0191a2b3-c4d5-7e6f-8a9b-8d0000000002',
    member_id: FEEDBACK_MEMBER,
    rating: 2,
    text: 'Chat keeps logging me out',
    screen_code: 'C2',
    platform: 'android',
    app_version: '1.3.9',
    created_at: '2026-12-16T09:00:00.000Z',
    ticket_id: null,
  },
  {
    id: '0191a2b3-c4d5-7e6f-8a9b-8d0000000003',
    member_id: null,
    rating: 4,
    text: null,
    screen_code: 'D1',
    platform: 'android',
    app_version: '1.4.0',
    created_at: '2026-12-09T08:00:00.000Z',
    ticket_id: null,
  },
  {
    id: '0191a2b3-c4d5-7e6f-8a9b-8d0000000004',
    member_id: FEEDBACK_MEMBER,
    rating: 3,
    text: 'OK',
    screen_code: null,
    platform: 'web',
    app_version: null,
    created_at: '2026-12-08T12:00:00.000Z',
    ticket_id: FEEDBACK_TICKET,
  },
];

/** ISO week and its Monday, as the API reports them. */
const isoWeek = (iso: string) => {
  const date = new Date(iso);
  const day = (date.getUTCDay() + 6) % 7;
  const monday = new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - day),
  );
  const thursday = new Date(monday);
  thursday.setUTCDate(monday.getUTCDate() + 3);
  const year = thursday.getUTCFullYear();
  // Week 1 is the one holding 4 January; count whole weeks from its Monday.
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const week1 = Date.UTC(year, 0, 4 - ((jan4.getUTCDay() + 6) % 7));
  const week = 1 + Math.round((monday.getTime() - week1) / 604_800_000);
  return {
    week: `${year}-W${String(week).padStart(2, '0')}`,
    week_start: monday.toISOString().slice(0, 10),
  };
};

export const answerSupportFeedback = (console: FakeConsole) => {
  // Each page load starts from the same rows; an open changes this copy only.
  const current = rows.map((row) => ({ ...row }));
  console.answer('POST /admin/v1/feedback/{id}/ticket', (_body, _state, path) => {
    const row = current.find((item) => path.endsWith(`/${item.id}/ticket`));
    if (!row) return problem(404, 'not_found');
    if (row.ticket_id) return problem(409, 'already_requested');
    if (!row.member_id) return problem(409, 'illegal_state');
    row.ticket_id = OPENED_TICKET;
    return { status: 201, json: { ticket_id: OPENED_TICKET } };
  });
  console.answer('GET /admin/v1/feedback', (_body, _state, _path, query) => {
    let items = [...current];
    const rating = query.get('rating');
    if (rating) items = items.filter((row) => row.rating === Number(rating));
    for (const [key, column] of [
      ['screen', 'screen_code'],
      ['platform', 'platform'],
      ['version', 'app_version'],
    ] as const) {
      const value = query.get(key);
      if (value) items = items.filter((row) => row[column] === value);
    }
    const from = query.get('from');
    if (from) items = items.filter((row) => row.created_at >= new Date(from).toISOString());
    const to = query.get('to');
    if (to) items = items.filter((row) => row.created_at < new Date(to).toISOString());
    items.sort((a, b) => b.created_at.localeCompare(a.created_at));
    const weeks = new Map<
      string,
      { week: string; week_start: string; count: number; sum: number }
    >();
    for (const row of items) {
      const { week, week_start } = isoWeek(row.created_at);
      const entry = weeks.get(week) ?? { week, week_start, count: 0, sum: 0 };
      entry.count += 1;
      entry.sum += row.rating;
      weeks.set(week, entry);
    }
    const weekly = [...weeks.values()]
      .sort((a, b) => a.week_start.localeCompare(b.week_start))
      .map(({ sum, ...week }) => ({
        ...week,
        average_rating: Math.round((sum / week.count) * 100) / 100,
      }));
    return { status: 200, json: { items, next_cursor: null, weekly } };
  });
};
