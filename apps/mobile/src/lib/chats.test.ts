import { AppError } from './errors';
import { createChatsCalls, hoursLeft, rowTime } from './chats';

// P-0811: the list's calls and its clock.
const NOW = Date.parse('2026-12-21T12:00:00.000Z');
const refused = (reason: string, status: number) =>
  new AppError({
    reason,
    status,
    requestId: null,
    retry: 'never',
    fields: [],
    upsell: null,
    until: null,
    retryAfterSeconds: null,
  });

test('conversations pass the cursor; a plan without intros has no fresh row, other errors throw', async () => {
  const GET = jest.fn(async () => ({ data: { items: [], next_cursor: null, has_more: false } }));
  const calls = createChatsCalls({ GET });
  await calls.conversations();
  await calls.conversations('k1');
  expect(GET.mock.calls).toEqual([
    ['/v1/conversations', {}],
    ['/v1/conversations', { params: { query: { cursor: 'k1' } } }],
  ]);
  const plan = createChatsCalls({ GET: jest.fn().mockRejectedValue(refused('entitlement', 403)) });
  await expect(plan.freshMatches()).resolves.toBeNull();
  const down = createChatsCalls({ GET: jest.fn().mockRejectedValue(refused('internal', 500)) });
  await expect(down.freshMatches()).rejects.toMatchObject({ reason: 'internal' });
});

test('hours left: whole hours, never below 0, null without an expiry', () => {
  expect(hoursLeft(new Date(NOW + 5.9 * 3_600_000).toISOString(), NOW)).toBe(5);
  expect(hoursLeft(new Date(NOW - 60_000).toISOString(), NOW)).toBe(0);
  expect(hoursLeft(null, NOW)).toBeNull();
});

test('row time: the time today, the weekday this week, else the date', () => {
  const local = (days: number, h = 9) => {
    const at = new Date(NOW);
    at.setDate(at.getDate() - days);
    at.setHours(h, 5, 0, 0);
    return at.toISOString();
  };
  expect(rowTime(local(0), NOW, 'en')).toMatch(/^09:05$/);
  expect(rowTime(local(2), NOW, 'en')).toMatch(/^[A-Z][a-z]{2}$/);
  expect(rowTime(local(30), NOW, 'en')).toMatch(/^\d{1,2} [A-Z][a-z]{2}$/);
});
