import { describe, expect, test } from 'bun:test';
import { createExpoPushSender, EXPO_BATCH_MAX, EXPO_RECEIPTS_MAX } from './expo';
import { SenderError, type PushMessage } from './ports';

// The Expo push sender against a stand-in `fetch`: what leaves the adapter, how each answer maps
// to tickets or a `SenderError`. Tokens and texts are synthetic.

interface Call {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>[];
}

const stand = (answer: (body: Record<string, unknown>[]) => Response) => {
  const calls: Call[] = [];
  const fake = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>[];
    calls.push({ url, headers: init.headers as Record<string, string>, body });
    return answer(body);
  }) as unknown as typeof fetch;
  return { calls, fetch: fake };
};
const ok = (body: Record<string, unknown>[]) =>
  Response.json({ data: body.map((_, i) => ({ status: 'ok', id: `tk_${i}` })) });
const token = (n: number) => `ExponentPushToken[synthetic${n}]`;
const message = (n: number): PushMessage => ({ to: token(n), title: 'T', body: 'B' });

const failure = async (work: Promise<unknown>) => {
  const error = await work.then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(SenderError);
  return error as SenderError;
};

describe('createExpoPushSender', () => {
  test('sends the documented shape; no access token, no authorization header', async () => {
    const vendor = stand(ok);
    const sender = createExpoPushSender({ fetch: vendor.fetch });
    const tickets = await sender.send([
      {
        to: token(1),
        title: 'Hello',
        body: 'There',
        data: { deep_link: 'D9-Chat', notification_id: 'n1' },
        priority: 'high',
        sound: 'default',
        badge: 3,
      },
      { to: token(2), contentAvailable: true },
      { to: token(3), badge: 0 },
    ]);
    expect(tickets).toEqual([
      { status: 'ok', id: 'tk_0' },
      { status: 'ok', id: 'tk_1' },
      { status: 'ok', id: 'tk_2' },
    ]);
    const [call] = vendor.calls;
    expect(call!.url).toBe('https://exp.host/--/api/v2/push/send');
    expect(call!.headers.authorization).toBeUndefined();
    expect(call!.body).toEqual([
      {
        to: token(1),
        title: 'Hello',
        body: 'There',
        data: { deep_link: 'D9-Chat', notification_id: 'n1' },
        priority: 'high',
        sound: 'default',
        badge: 3,
      },
      { to: token(2), _contentAvailable: true },
      // A badge of 0 is sent: it clears the icon (GAP-STD18-03).
      { to: token(3), badge: 0 },
    ]);
  });

  test("channel and interruption level: Expo's wire names; nested data passes as is (GAP-STD18-01)", async () => {
    const vendor = stand(ok);
    const data = { v: 1, deep_link: 'D9-Chat', target: { conversation_id: 'c1' }, silent: false };
    await createExpoPushSender({ fetch: vendor.fetch }).send([
      { to: token(1), data, channelId: 'msgs', interruptionLevel: 'timeSensitive' },
      { to: token(2), interruptionLevel: 'passive' },
      { to: token(3), interruptionLevel: 'active' },
    ]);
    expect(vendor.calls[0]!.body).toEqual([
      { to: token(1), data, channelId: 'msgs', interruptionLevel: 'time-sensitive' },
      { to: token(2), interruptionLevel: 'passive' },
      { to: token(3), interruptionLevel: 'active' },
    ]);
  });

  test('the access token, when set, goes as a bearer token; a base URL loses its slash', async () => {
    const vendor = stand(ok);
    await createExpoPushSender({
      fetch: vendor.fetch,
      accessToken: 'synthetic-access',
      baseUrl: 'http://stand.test/',
    }).send([message(1)]);
    expect(vendor.calls[0]!.headers.authorization).toBe('Bearer synthetic-access');
    expect(vendor.calls[0]!.url).toBe('http://stand.test/--/api/v2/push/send');
  });

  test('one call of up to 100, tickets kept in order; more is refused before any call', async () => {
    const vendor = stand((body) =>
      Response.json({
        data: body.map((m) => ({ status: 'ok', id: `id_${String(m.to)}` })),
      }),
    );
    const sender = createExpoPushSender({ fetch: vendor.fetch });
    const messages = Array.from({ length: EXPO_BATCH_MAX }, (_, i) => message(i));
    const tickets = await sender.send(messages);
    expect(vendor.calls.map((call) => call.body.length)).toEqual([100]);
    expect(tickets.map((t) => (t.status === 'ok' ? t.id : null))).toEqual(
      messages.map((m) => `id_${m.to}`),
    );
    await expect(sender.send([...messages, message(100)])).rejects.toThrow(
      'an Expo send takes at most 100 messages, got 101',
    );
    expect(await sender.send([])).toEqual([]);
    expect(vendor.calls).toHaveLength(1);
  });

  test("a ticket's error is read by its code only (rule 12)", async () => {
    const codes = [
      'DeviceNotRegistered',
      'MessageTooBig',
      'MessageRateExceeded',
      'InvalidCredentials',
      'Something',
    ];
    const vendor = stand(() =>
      Response.json({
        data: [
          ...codes.map((code) => ({
            status: 'error',
            message: `"${token(9)}" is not a registered push notification recipient`,
            details: { error: code },
          })),
          { status: 'error', message: 'no details' },
        ],
      }),
    );
    const tickets = await createExpoPushSender({ fetch: vendor.fetch }).send(
      Array.from({ length: codes.length + 1 }, (_, i) => message(i)),
    );
    expect(tickets).toEqual([
      { status: 'error', error: 'device_not_registered' },
      { status: 'error', error: 'message_too_big' },
      { status: 'error', error: 'message_rate_exceeded' },
      { status: 'error', error: 'invalid_credentials' },
      { status: 'error', error: 'other' },
      { status: 'error', error: 'other' },
    ]);
    expect(JSON.stringify(tickets)).not.toContain('synthetic');
  });

  test('a whole-call failure is a SenderError naming no token', async () => {
    const refused = stand(() =>
      Response.json({ errors: [{ code: 'X', message: token(5) }] }, { status: 400 }),
    );
    const error = await failure(createExpoPushSender({ fetch: refused.fetch }).send([message(5)]));
    expect([error.failure, error.details.status]).toEqual(['rejected', 400]);
    expect(error.message).not.toContain('synthetic');

    const limited = stand(
      () => new Response('{}', { status: 429, headers: { 'retry-after': '7' } }),
    );
    const limit = await failure(createExpoPushSender({ fetch: limited.fetch }).send([message(1)]));
    expect([limit.failure, limit.details.retryAfterSeconds]).toEqual(['rate_limited', 7]);

    const down = stand(() => new Response('{}', { status: 503 }));
    expect(
      (await failure(createExpoPushSender({ fetch: down.fetch }).send([message(1)]))).failure,
    ).toBe('unavailable');
  });

  test('an answer that is not one readable ticket per message proves nothing: unavailable', async () => {
    const answers = [
      () => Response.json({ data: [] }),
      () => Response.json({ nothing: true }),
      () => Response.json({ data: [{ status: 'ok' }] }),
      () => Response.json({ data: [{ status: 'pending' }] }),
    ];
    for (const answer of answers) {
      const vendor = stand(answer);
      const error = await failure(createExpoPushSender({ fetch: vendor.fetch }).send([message(1)]));
      expect(error.failure).toBe('unavailable');
    }
  });
});

describe('createExpoPushSender: receipts (MOD-11-WRK-02c)', () => {
  const asked = (call: Call) => (call.body as unknown as { ids: string[] }).ids;

  test('asks for the given ids at the documented path, with the access token when set', async () => {
    const vendor = stand(() =>
      Response.json({
        data: {
          r1: { status: 'ok' },
          r2: { status: 'error', message: token(2), details: { error: 'DeviceNotRegistered' } },
          r3: { status: 'error', details: { error: 'MessageRateExceeded' } },
          r4: { status: 'error', details: { error: 'Unheard' } },
          r5: { status: 'pending' },
          other: { status: 'ok' },
        },
      }),
    );
    const sender = createExpoPushSender({ fetch: vendor.fetch, accessToken: 'synthetic-access' });
    const found = await sender.receipts!(['r1', 'r2', 'r3', 'r4', 'r5', 'r6']);
    expect(vendor.calls[0]!.url).toBe('https://exp.host/--/api/v2/push/getReceipts');
    expect(vendor.calls[0]!.headers.authorization).toBe('Bearer synthetic-access');
    expect(asked(vendor.calls[0]!)).toEqual(['r1', 'r2', 'r3', 'r4', 'r5', 'r6']);
    // Not ready (r6), unreadable (r5) and not asked for (other): absent.
    expect([...found]).toEqual([
      ['r1', { status: 'ok' }],
      ['r2', { status: 'error', error: 'device_not_registered' }],
      ['r3', { status: 'error', error: 'message_rate_exceeded' }],
      ['r4', { status: 'error', error: 'other' }],
    ]);
    expect(JSON.stringify([...found])).not.toContain('synthetic');
  });

  test('no ids: no call; more than the batch: refused before any call', async () => {
    const vendor = stand(() => Response.json({ data: {} }));
    const sender = createExpoPushSender({ fetch: vendor.fetch });
    expect((await sender.receipts!([])).size).toBe(0);
    const many = Array.from({ length: EXPO_RECEIPTS_MAX + 1 }, (_, i) => `r${i}`);
    await expect(sender.receipts!(many)).rejects.toThrow(`at most ${EXPO_RECEIPTS_MAX}`);
    expect(vendor.calls).toHaveLength(0);
    expect((await sender.receipts!(many.slice(1))).size).toBe(0);
    expect(asked(vendor.calls[0]!)).toHaveLength(EXPO_RECEIPTS_MAX);
  });

  test('an unreadable answer or a refused call is a SenderError', async () => {
    for (const answer of [() => Response.json({ data: [] }), () => Response.json({})]) {
      const vendor = stand(answer);
      const error = await failure(createExpoPushSender({ fetch: vendor.fetch }).receipts!(['r1']));
      expect(error.failure).toBe('unavailable');
    }
    const down = stand(() => new Response('{}', { status: 503 }));
    expect(
      (await failure(createExpoPushSender({ fetch: down.fetch }).receipts!(['r1']))).failure,
    ).toBe('unavailable');
  });
});
