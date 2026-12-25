import { AppError } from './errors';
import {
  EVERY_CONVERSATION_MAX_PAGES,
  createChatsCalls,
  everyConversation,
  hoursLeft,
  rowTime,
} from './chats';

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

describe('everyConversation (P-1011, M19)', () => {
  const page = (n: number, next: string | null) =>
    ({
      items: [{ conversation_id: `c${n}` }],
      next_cursor: next,
      has_more: next !== null,
    }) as never;

  it('follows the cursor to the last page', async () => {
    const read = jest
      .fn()
      .mockResolvedValueOnce(page(1, 'p2'))
      .mockResolvedValueOnce(page(2, null));
    await expect(everyConversation(read)).resolves.toHaveLength(2);
    expect(read).toHaveBeenNthCalledWith(2, 'p2');
  });

  it('past the cap it fails rather than answer a partial list', async () => {
    const read = jest.fn(async () => page(1, 'more'));
    await expect(everyConversation(read)).rejects.toThrow(/pages of conversations/);
    expect(read).toHaveBeenCalledTimes(EVERY_CONVERSATION_MAX_PAGES);
  });
});
