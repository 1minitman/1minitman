import { describe, expect, test } from 'vitest';
import { createDeviceId, DEVICE_ID_KEY, type StorageLike } from './device-id';
import { counted, t } from './i18n';
import { ApiError, call, problemMessage, problemOf, toProblem } from './problem';
import {
  channelLabel,
  cleanCode,
  clock,
  codeMessage,
  codeSentText,
  isCompleteCode,
  minutesUntil,
  needsAccountStatusNote,
  signInMessage,
} from './sign-in';

const NOW = Date.parse('2026-12-10T12:00:00.000Z');
const at = (ms: number) => new Date(NOW + ms).toISOString();

describe('copy from the boards (GAP-MOD03-82)', () => {
  test('L1·E: a wrong password has the board words; other refusals use the catalogue', () => {
    expect(signInMessage({ status: 401, reason: 'invalid_credentials' })).toBe(
      'That email and password don’t match. Check for typos or reset your password.',
    );
    expect(signInMessage({ status: 0, reason: 'no_connection' })).toBe(t('error.no_connection'));
  });

  test('L3: the text-message line, and the general line for the other channels', () => {
    expect(codeSentText('sms', '+234 ••• 4521', at(10 * 60_000), NOW)).toBe(
      'We texted a 6-digit code to +234 ••• 4521. It expires in 10 minutes.',
    );
    expect(codeSentText('email', 'a•••r@example.test', at(30_000), NOW)).toBe(
      'We sent a 6-digit code to a•••r@example.test. It expires in 1 minute.',
    );
  });

  test('L3: a wrong code by text shows the tries left; otherwise the catalogue', () => {
    const wrong = (triesLeft?: number) => ({ status: 422, reason: 'code_wrong', triesLeft });
    expect(codeMessage(wrong(2), 'sms')).toBe(
      'That code isn’t right. Check the latest text and try again. 2 tries left.',
    );
    expect(codeMessage(wrong(1), 'sms')).toMatch(/1 try left\.$/);
    expect(codeMessage(wrong(2), 'email')).toBe(t('error.code_wrong'));
    expect(codeMessage(wrong(), 'sms')).toBe(t('error.code_wrong'));
    expect(codeMessage({ status: 410, reason: 'code_expired' }, 'sms')).toBe(
      t('error.code_expired'),
    );
  });

  test('L2: every channel the API names has a label', () => {
    expect(['email', 'sms', 'whatsapp', 'voice'].map((c) => channelLabel(c as 'sms'))).toEqual([
      'Email',
      'Text message',
      'WhatsApp',
      'Voice call',
    ]);
  });

  test('X1 counted title, and a value that is not given stays as written', () => {
    expect(counted('auth.locked.title', 15, { minutes: 15 })).toBe('Let’s pause for 15 minutes');
    expect(counted('auth.locked.title', 1, { minutes: 1 })).toBe('Let’s pause for 1 minute');
    expect(t('auth.enterCode.resendIn', {})).toBe('Resend code in {time}');
  });
});

describe('times', () => {
  test('minutes left round up and never show 0', () => {
    expect(minutesUntil(at(15 * 60_000), NOW)).toBe(15);
    expect(minutesUntil(at(14 * 60_000 + 1), NOW)).toBe(15);
    expect(minutesUntil(at(-5_000), NOW)).toBe(1);
  });

  test('the countdown clock', () => {
    expect(clock(15 * 60_000)).toBe('15:00');
    expect(clock(61_000)).toBe('1:01');
    expect(clock(400)).toBe('0:01');
    expect(clock(-1)).toBe('0:00');
  });
});

describe('codes', () => {
  test('spaces and dashes go; six digits make a complete code', () => {
    expect(cleanCode(' 123-456 ')).toBe('123456');
    expect(cleanCode('12345678')).toBe('123456');
    expect(isCompleteCode('123456')).toBe(true);
    expect(isCompleteCode('12345')).toBe(false);
    expect(isCompleteCode('12a456')).toBe(false);
  });
});

describe('landing', () => {
  test.each([
    ['active', false],
    ['restricted', false],
    ['onboarding', true],
    ['suspended', true],
    ['banned', true],
    ['deletion_pending', true],
    ['deleted', true],
  ] as const)('%s: account status note %s', (status, note) => {
    expect(needsAccountStatusNote(status)).toBe(note);
  });
});

describe('problems', () => {
  test('a problem body is read; anything else is bad_response', () => {
    expect(
      toProblem(423, {
        reason: 'locked',
        until: '2026-12-10T12:15:00.000Z',
        tries_left: 0,
        retry_after_seconds: 30,
        request_id: 'req_12345678',
      }),
    ).toEqual({
      status: 423,
      reason: 'locked',
      until: '2026-12-10T12:15:00.000Z',
      triesLeft: 0,
      retryAfterSeconds: 30,
      requestId: 'req_12345678',
    });
    expect(toProblem(502, 'Bad gateway').reason).toBe('bad_response');
    expect(toProblem(422, { reason: 'code_wrong', tries_left: -1 }).triesLeft).toBeUndefined();
  });

  test('call: data on success, an ApiError on a refusal or on no answer', async () => {
    const response = (status: number) => new Response(null, { status });
    expect(await call(Promise.resolve({ data: 1, response: response(200) }))).toBe(1);
    await expect(
      call(Promise.resolve({ error: { reason: 'locked' }, response: response(423) })),
    ).rejects.toEqual(new ApiError({ status: 423, reason: 'locked' }));
    const offline = await call(Promise.reject(new TypeError('Failed to fetch'))).catch(problemOf);
    expect(offline).toEqual({ status: 0, reason: 'no_connection' });
    expect(problemOf(new Error('other'))).toEqual({ status: 0, reason: 'bad_response' });
  });

  test('messages: rate limits, known codes, and unknown codes as internal', () => {
    expect(problemMessage({ status: 429, reason: 'rate_limited', retryAfterSeconds: 9 })).toBe(
      t('error.rate_limited', { seconds: 9 }),
    );
    expect(problemMessage({ status: 429, reason: 'rate_limited' })).toBe(
      t('error.rate_limited', { seconds: 1 }),
    );
    expect(problemMessage({ status: 403, reason: 'csrf_failed' })).toBe(t('error.csrf_failed'));
    expect(problemMessage({ status: 500, reason: 'made_up', requestId: 'req_1' })).toBe(
      t('error.internal', { request_id: 'req_1' }),
    );
    expect(problemMessage({ status: 500, reason: 'internal' })).toBe(
      t('error.internal', { request_id: '' }),
    );
  });
});

describe('device id', () => {
  const memory = (): StorageLike & { items: Map<string, string> } => {
    const items = new Map<string, string>();
    return {
      items,
      getItem: (key) => items.get(key) ?? null,
      setItem: (key, value) => void items.set(key, value),
    };
  };
  const ids = () => {
    let n = 0;
    return () => `00000000-0000-4000-8000-00000000000${(n += 1)}`;
  };

  test('made once and kept in storage', () => {
    const store = memory();
    const deviceId = createDeviceId(() => store, ids());
    expect(deviceId()).toBe('00000000-0000-4000-8000-000000000001');
    expect(deviceId()).toBe('00000000-0000-4000-8000-000000000001');
    expect(store.items.get(DEVICE_ID_KEY)).toBe('00000000-0000-4000-8000-000000000001');
  });

  test('a stored value that is not a UUID is replaced', () => {
    const store = memory();
    store.items.set(DEVICE_ID_KEY, 'not-an-id');
    expect(createDeviceId(() => store, ids())()).toBe('00000000-0000-4000-8000-000000000001');
  });

  test('blocked or missing storage: one id for the life of the page', () => {
    const blocked = createDeviceId(() => {
      throw new DOMException('denied', 'SecurityError');
    }, ids());
    expect(blocked()).toBe(blocked());
    const none = createDeviceId(() => undefined, ids());
    expect(none()).toBe('00000000-0000-4000-8000-000000000001');
    expect(none()).toBe('00000000-0000-4000-8000-000000000001');
  });
});
