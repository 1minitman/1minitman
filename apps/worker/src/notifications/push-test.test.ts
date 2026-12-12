import { describe, expect, test } from 'bun:test';
import {
  SenderError,
  type PushMessage,
  type PushSender,
  type PushTicket,
} from '@1minitman/messaging';
import { runPushTestCommand, sendTestPush, TEST_PUSH } from './push-test';

// The owner's test push over a fake sender: what is sent, and how each answer reads.

const TOKEN = 'ExponentPushToken[synthetic_1]';

const senderAnswering = (answer: () => Promise<PushTicket[]>) => {
  const sent: PushMessage[][] = [];
  const sender: PushSender = {
    provider: 'expo',
    send: (messages) => {
      sent.push([...messages]);
      return answer();
    },
  };
  return { sent, sender };
};

describe('sendTestPush', () => {
  test('sends one high-priority push and answers the ticket id', async () => {
    const fake = senderAnswering(() => Promise.resolve([{ status: 'ok', id: 'tk_1' }]));
    expect(await sendTestPush(fake.sender, TOKEN)).toEqual({ ok: true, ticketId: 'tk_1' });
    expect(fake.sent).toEqual([[{ to: TOKEN, ...TEST_PUSH, priority: 'high' }]]);
  });

  test('a token that is not an Expo token is not sent', async () => {
    const fake = senderAnswering(() => Promise.resolve([]));
    const result = await sendTestPush(fake.sender, 'abc');
    expect(result.ok).toBe(false);
    expect(fake.sent).toHaveLength(0);
  });

  test('a refused ticket, a missing ticket and a vendor failure are reasons without the token', async () => {
    const refused = senderAnswering(() =>
      Promise.resolve([{ status: 'error', error: 'device_not_registered' }]),
    );
    const empty = senderAnswering(() => Promise.resolve([]));
    const down = senderAnswering(() =>
      Promise.reject(new SenderError('expo', 'unavailable', { status: 503 })),
    );
    const results = [
      await sendTestPush(refused.sender, TOKEN),
      await sendTestPush(empty.sender, TOKEN),
      await sendTestPush(down.sender, TOKEN),
    ];
    expect(results).toEqual([
      { ok: false, reason: 'refused by the vendor: device_not_registered' },
      { ok: false, reason: 'refused by the vendor: no ticket' },
      { ok: false, reason: 'expo send unavailable (503)' },
    ]);
    expect(JSON.stringify(results)).not.toContain('synthetic');
  });

  test('an unexpected error is not swallowed', async () => {
    const broken = senderAnswering(() => Promise.reject(new TypeError('bug')));
    await expect(sendTestPush(broken.sender, TOKEN)).rejects.toBeInstanceOf(TypeError);
  });
});

describe('runPushTestCommand', () => {
  test('one argument: sent is exit 0, not sent is exit 1', async () => {
    const ok = senderAnswering(() => Promise.resolve([{ status: 'ok', id: 'tk_9' }]));
    expect(await runPushTestCommand([TOKEN], {}, ok.sender)).toEqual({
      code: 0,
      line: 'sent: ticket tk_9',
    });
    const no = await runPushTestCommand(['nope'], {}, ok.sender);
    expect(no.code).toBe(1);
    expect(no.line.startsWith('not sent: ')).toBe(true);
  });

  test('no argument or two is the usage line', async () => {
    for (const args of [[], [TOKEN, TOKEN]]) {
      const result = await runPushTestCommand(args, {});
      expect(result.code).toBe(1);
      expect(result.line.startsWith('usage: ')).toBe(true);
    }
  });

  test('the access token, when set, reaches the sender', async () => {
    const seen: (string | undefined)[] = [];
    const fake = (async (_url: string, init: RequestInit) => {
      seen.push((init.headers as Record<string, string>).authorization);
      return Response.json({ data: [{ status: 'ok', id: 'tk_a' }] });
    }) as unknown as typeof fetch;
    const original = globalThis.fetch;
    globalThis.fetch = fake;
    try {
      await runPushTestCommand([TOKEN], { EXPO_PUSH_ACCESS_TOKEN: 'synthetic-access' });
      await runPushTestCommand([TOKEN], {});
    } finally {
      globalThis.fetch = original;
    }
    expect(seen).toEqual(['Bearer synthetic-access', undefined]);
  });
});
