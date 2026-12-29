import {
  APPEAL_MAX,
  appealSendable,
  as1Seen,
  AS1_SEEN_KEY,
  canAppealNow,
  codePoints,
  createStandingCalls,
  dataContactOf,
  endDateOf,
  markAs1Seen,
} from './standing';
import { RESTRICTION_ID, STANDING } from './standing.test-support';
import { kv } from './storage/kv';

jest.mock('./auth/session', () => ({ unsignedApi: { GET: jest.fn() } }));
jest.mock('./sentry', () => ({ reportError: jest.fn() }));

afterEach(() => kv.remove(AS1_SEEN_KEY));

describe('calls (P-0715)', () => {
  test('reads the standing and sends an appeal for the restriction', async () => {
    const client = {
      GET: jest.fn(async () => ({ data: STANDING() })),
      POST: jest.fn(async () => ({ data: { public_ref: 'A-12', status: 'submitted' } })),
      PUT: jest.fn(),
      DELETE: jest.fn(),
    };
    const calls = createStandingCalls(client);
    expect((await calls.read()).status).toBe('suspended');
    expect(client.GET).toHaveBeenCalledWith('/v1/me/account-status');
    expect(await calls.appeal(RESTRICTION_ID, 'My side')).toEqual({
      public_ref: 'A-12',
      status: 'submitted',
    });
    expect(client.POST).toHaveBeenCalledWith('/v1/appeals', {
      body: { restriction_id: RESTRICTION_ID, text: 'My side' },
    });
    // P-1168: with the appeal's key, it goes as the Idempotency-Key header.
    await calls.appeal(RESTRICTION_ID, 'My side', 'k-appeal');
    expect(client.POST).toHaveBeenLastCalledWith('/v1/appeals', {
      params: { header: { 'idempotency-key': 'k-appeal' } },
      body: { restriction_id: RESTRICTION_ID, text: 'My side' },
    });
  });
});

describe('the appeal text (P-0715, GAP-MOD05-05)', () => {
  test('1 to 1500 code points, as the contract counts them; blank is nothing', () => {
    expect(appealSendable('')).toBe(false);
    expect(appealSendable('   \n ')).toBe(false);
    expect(appealSendable('x')).toBe(true);
    expect(appealSendable('x'.repeat(APPEAL_MAX))).toBe(true);
    expect(appealSendable('x'.repeat(APPEAL_MAX + 1))).toBe(false);
    // One emoji is one code point, though two UTF-16 units.
    expect(codePoints('🙂')).toBe(1);
    expect(appealSendable('🙂'.repeat(APPEAL_MAX))).toBe(true);
  });

  test('may be sent while the server allows it and the deadline has not passed', () => {
    const now = Date.parse('2026-12-20T12:00:00.000Z');
    expect(canAppealNow(STANDING(), now)).toBe(true);
    expect(canAppealNow(STANDING({ can_appeal: false }), now)).toBe(false);
    expect(canAppealNow(STANDING({ appeal_until: '2026-12-20T11:59:59.000Z' }), now)).toBe(false);
    expect(canAppealNow(STANDING({ appeal_until: null }), now)).toBe(true);
    expect(canAppealNow(STANDING({ restriction: null }), now)).toBe(false);
  });
});

describe('small rules (P-0715)', () => {
  test('AS1 opens once per restriction', () => {
    expect(as1Seen(RESTRICTION_ID)).toBe(false);
    markAs1Seen(RESTRICTION_ID);
    expect(as1Seen(RESTRICTION_ID)).toBe(true);
    expect(as1Seen('another')).toBe(false);
  });

  test('the data contact is the privacy mailbox, else help, else none', () => {
    expect(dataContactOf({ privacy: 'privacy@example.test', help: 'help@example.test' })).toBe(
      'privacy@example.test',
    );
    expect(dataContactOf({ help: 'help@example.test' })).toBe('help@example.test');
    expect(dataContactOf({})).toBeNull();
    expect(dataContactOf(null)).toBeNull();
  });

  test('an end date reads in full', () => {
    expect(endDateOf('2026-12-28T12:00:00.000Z', 'en')).toBe('28 December 2026');
  });
});
