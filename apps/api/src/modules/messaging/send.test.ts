import { describe, expect, test } from 'bun:test';
import type { RecordMessageFailureInput, SendMessageInput, SendMessageResult } from '@1minitman/db';
import type { EntitlementResolver } from '@1minitman/entitlements';
import { createMiddleware } from 'hono/factory';
import type { MemberGuards } from '../../platform/auth/member';
import type { ProblemError } from '../../platform/errors';
import type { AppEnv } from '../../platform/http/context';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler } from '../../platform/http/problem';
import { createRouter } from '../../platform/http/router';
import type { Logger } from '../../platform/logger';
import type { AbuseRuleEvaluator } from '../member-identity';
import {
  nullChatSigner,
  abuseSurfaceFor,
  bodyHash,
  ChatStoreError,
  charCount,
  createMessageSender,
  mountSendRoutes,
  positiveInt,
  type ChatReader,
  type MessageSender,
  type SendLimiter,
  type SendStore,
} from './index';

// The chat send (MOD-08-API-06, P-0450; rules 8, 9, 13–15 and 20–24; TRX-257): the rules, the
// service against fakes (the order of the checks, each refusal and its failure row, the verdict),
// and the route, with every log line watched for the body.

const ME = '0190a8a4-0000-7000-8000-000000000501';
const ADA = '0190a8a4-0000-7000-8000-000000000502';
const CONV = '0190a8a4-0000-7000-8000-000000000503';
const MSG = '0190a8a4-0000-7000-8000-000000000504';
const CLIENT = '0190a8a4-0000-7000-8000-000000000505';
const T = '2026-12-12T09:00:00.000000Z';
const SECRET = 'meet me at the usual place';

type Calls = { kind: string; value: unknown }[];

const harness = (
  over: {
    entitlements?: Record<string, unknown>;
    limit?: SendLimiter;
    abuse?: AbuseRuleEvaluator['evaluate'];
    send?: (input: SendMessageInput) => SendMessageResult;
    context?: SendStore['context'];
    publish?: () => Promise<unknown>;
    unreadable?: boolean;
    /** The stored transcript of a chat voice note (P-0804); null: none yet. */
    transcript?: string | null;
    /** P-0862: an attachment still on its way (processing, moderation pending, no transcript). */
    notReady?: boolean;
  } = {},
) => {
  const calls: Calls = [];
  const lines: string[] = [];
  const record = (...args: unknown[]) => lines.push(JSON.stringify(args));
  const logger = {
    debug: record,
    info: record,
    warn: record,
    error: record,
    child: () => logger,
  } as unknown as Logger;
  const store: SendStore = {
    context:
      over.context ??
      (() => Promise.resolve({ otherUserId: ADA, messageCount: 3, maxChars: 30, earlyCount: 20 })),
    send: (_memberId, input) => {
      calls.push({ kind: 'send', value: input });
      return Promise.resolve(
        over.send?.(input) ?? {
          ok: true,
          replayed: false,
          messageId: MSG,
          createdAt: new Date(T),
        },
      );
    },
    recordFailure: (_memberId, input: RecordMessageFailureInput) => {
      calls.push({ kind: 'failure', value: input });
      return Promise.resolve();
    },
    voiceTranscript: (_memberId, mediaId) => {
      calls.push({ kind: 'transcript', value: mediaId });
      return Promise.resolve(over.transcript === undefined ? 'hello there' : over.transcript);
    },
    mediaNotReady: (_memberId, mediaIds) => {
      calls.push({ kind: 'ready', value: mediaIds });
      return Promise.resolve(over.notReady ?? false);
    },
  };
  const reader = {
    message: () =>
      Promise.resolve(
        over.unreadable
          ? null
          : {
              id: MSG,
              conversationId: CONV,
              senderId: ME,
              kind: 'text',
              body: SECRET,
              replyToId: null,
              effectKey: null,
              meetupId: null,
              safetyVerdict: 'clean',
              safetyFlags: [],
              createdAt: T,
              cursorKey: '1',
              deletedAt: null,
              attachments: [],
              reactions: [],
            },
      ),
  } as unknown as ChatReader;
  const entitlements: EntitlementResolver = {
    resolve: () =>
      Promise.resolve({
        entitlements: over.entitlements ?? {
          'chat.full': true,
          'chat.open_conversations': 20,
        },
      } as never),
  };
  const sender = createMessageSender({
    store,
    reader,
    signer: nullChatSigner,
    entitlements,
    abuse: {
      evaluate: (check) => {
        calls.push({ kind: 'abuse', value: check });
        return over.abuse ? over.abuse(check) : Promise.resolve({ matches: [], blocked: false });
      },
    },
    limit: (policy, memberId) => {
      calls.push({ kind: 'limit', value: policy });
      return over.limit ? over.limit(policy, memberId) : Promise.resolve({ outcome: 'allowed' });
    },
    publish: (userId, frame) => {
      calls.push({ kind: 'publish', value: [userId, frame.type] });
      return over.publish ? over.publish() : Promise.resolve();
    },
    logger,
  });
  return { sender, calls, lines, logger };
};

const request = (extra: Record<string, unknown> = {}) => ({
  client_msg_id: CLIENT,
  kind: 'text' as const,
  body: SECRET,
  ...extra,
});

const problemOf = async (run: () => Promise<unknown>) => {
  try {
    await run();
    return null;
  } catch (error) {
    return error as ProblemError;
  }
};

const failures = (calls: Calls) =>
  calls.filter((c) => c.kind === 'failure').map((c) => c.value as RecordMessageFailureInput);

describe('the send rules', () => {
  test('rule 14: below chat.early_message_count a message is an early chat', () => {
    expect(abuseSurfaceFor(19, 20)).toBe('message_early');
    expect(abuseSurfaceFor(20, 20)).toBe('message');
  });

  test('rule 15: the body is kept as a 32-byte SHA-256; length counts code points', () => {
    const hash = bodyHash('hi')!;
    expect(hash).toHaveLength(32);
    expect(Buffer.from(hash).toString('hex')).toBe(
      '8f434346648f6b96df89dda901c5176b10a6d83961dd3c1ac88b59b2dc327aa4',
    );
    expect(bodyHash(undefined)).toBeNull();
    expect(charCount('😀😀')).toBe(2);
  });

  test('a config value is used only when it is a positive whole number', () => {
    expect(positiveInt(5, 20)).toBe(5);
    expect(positiveInt(0, 20)).toBe(20);
    expect(positiveInt('5', 20)).toBe(20);
    expect(positiveInt(2.5, 20)).toBe(20);
  });
});

describe('the send service', () => {
  test('a clean send: checks in order, the slot limit passed, both members told, nothing replayed', async () => {
    const { sender, calls } = harness();
    const result = await sender.send(ME, CONV, request(), 'en');
    expect(result).toMatchObject({ replayed: false, message: { id: MSG, body: SECRET } });
    expect(calls.map((c) => c.kind)).toEqual([
      'limit',
      'limit',
      'abuse',
      'send',
      'publish',
      'publish',
    ]);
    expect(calls.filter((c) => c.kind === 'limit').map((c) => c.value)).toEqual([
      'messages.user',
      'messages.daily',
    ]);
    expect(calls.find((c) => c.kind === 'abuse')!.value).toMatchObject({
      surface: 'message_early',
      locale: 'en',
      subjectRef: CONV,
    });
    expect(calls.find((c) => c.kind === 'send')!.value).toMatchObject({
      safetyVerdict: 'clean',
      safetyFlags: [],
      slotLimit: 20,
      body: SECRET,
      replyTo: null,
      effectKey: null,
      mediaIds: [],
    });
    expect(calls.filter((c) => c.kind === 'publish').map((c) => c.value)).toEqual([
      [ADA, 'message.new'],
      [ME, 'message.new'],
    ]);
  });

  test('rule 8: Gold (unlimited) passes no slot limit; attachments go in position order', async () => {
    const { sender, calls } = harness({
      entitlements: { 'chat.full': true, 'chat.open_conversations': null },
    });
    await sender.send(
      ME,
      CONV,
      request({
        kind: 'image',
        body: undefined,
        attachments: [
          { media_id: 'b', position: 1 },
          { media_id: 'a', position: 0 },
        ],
      }),
      'en',
    );
    const sent = calls.find((c) => c.kind === 'send')!.value as SendMessageInput;
    expect(sent).toMatchObject({ slotLimit: null, mediaIds: ['a', 'b'], body: null });
    // No body: no abuse check.
    expect(calls.some((c) => c.kind === 'abuse')).toBe(false);
  });

  test('rule 22: a replay returns the original and announces nothing', async () => {
    const { sender, calls } = harness({
      send: () => ({ ok: true, replayed: true, messageId: MSG, createdAt: new Date(T) }),
    });
    expect((await sender.send(ME, CONV, request(), 'en')).replayed).toBe(true);
    expect(calls.some((c) => c.kind === 'publish')).toBe(false);
  });

  test('not in the conversation is 404; a body over chat.message_max_chars is 422', async () => {
    const outside = harness({ context: () => Promise.resolve(null) });
    expect((await problemOf(() => outside.sender.send(ME, CONV, request(), 'en')))?.code).toBe(
      'not_found',
    );
    const long = harness();
    const problem = await problemOf(() =>
      long.sender.send(ME, CONV, request({ body: 'x'.repeat(31) }), 'en'),
    );
    expect(problem?.code).toBe('validation');
    expect(long.calls).toEqual([]);
  });

  test('rules 8 and 11: no chat.full, or an effect without chat.message_effects, is 403 entitlement', async () => {
    const free = harness({ entitlements: { 'chat.full': false } });
    const p1 = await problemOf(() => free.sender.send(ME, CONV, request(), 'en'));
    expect(p1?.code).toBe('entitlement');
    expect(p1?.details).toMatchObject({ entitlement: 'chat.full', upsell: 'D15' });
    const premium = harness();
    const p2 = await problemOf(() =>
      premium.sender.send(ME, CONV, request({ effect_key: 'confetti' }), 'en'),
    );
    expect(p2?.details).toMatchObject({ entitlement: 'chat.message_effects' });
    expect([...free.calls, ...premium.calls]).toEqual([]);
  });

  test('rule 21: a limited send is 429 with a failure row; a refusing outage is 503 without one', async () => {
    const limited = harness({
      limit: (policy) =>
        Promise.resolve(
          policy === 'messages.daily'
            ? { outcome: 'limited', retryAfterSeconds: 7 }
            : { outcome: 'allowed' },
        ),
    });
    const problem = await problemOf(() => limited.sender.send(ME, CONV, request(), 'en'));
    expect(problem?.code).toBe('rate_limited');
    expect(problem?.details).toMatchObject({ retry_after_seconds: 7 });
    expect(failures(limited.calls)).toEqual([
      {
        senderId: ME,
        conversationId: CONV,
        clientMsgId: CLIENT,
        reason: 'rate_limited',
        ruleIds: [],
        bodyHash: bodyHash(SECRET),
      },
    ]);
    const down = harness({
      limit: () => Promise.resolve({ outcome: 'unavailable', refuse: true }),
    });
    expect((await problemOf(() => down.sender.send(ME, CONV, request(), 'en')))?.code).toBe(
      'dependency_unavailable',
    );
    expect(failures(down.calls)).toEqual([]);
    const open = harness({
      limit: () => Promise.resolve({ outcome: 'unavailable', refuse: false }),
    });
    await open.sender.send(ME, CONV, request(), 'en');
    const locked = harness({
      limit: () => Promise.resolve({ outcome: 'locked', retryAfterSeconds: 60 }),
    });
    expect((await problemOf(() => locked.sender.send(ME, CONV, request(), 'en')))?.code).toBe(
      'rate_limited',
    );
  });

  test('rule 14: block_inline is 422 safety_filter, never sent, with the blocking rules and a hash', async () => {
    const { sender, calls } = harness({
      context: () =>
        Promise.resolve({ otherUserId: ADA, messageCount: 25, maxChars: 2000, earlyCount: 20 }),
      abuse: () =>
        Promise.resolve({
          blocked: true,
          matches: [
            { ruleId: 'r-block', key: 'money.early_chat', action: 'block_inline' },
            { ruleId: 'r-warn', key: 'move_app', action: 'warn_receiver' },
          ],
        }),
    });
    expect((await problemOf(() => sender.send(ME, CONV, request(), 'en')))?.code).toBe(
      'safety_filter',
    );
    expect(calls.find((c) => c.kind === 'abuse')!.value).toMatchObject({ surface: 'message' });
    expect(calls.some((c) => c.kind === 'send')).toBe(false);
    expect(failures(calls)).toEqual([
      expect.objectContaining({ reason: 'safety_filter', ruleIds: ['r-block'] }),
    ]);
  });

  test('P-0804 (rule 14): a chat voice note is checked by its stored transcript, on the surface its text would get, at every send; with no transcript it is refused', async () => {
    const VOICE = '0190a8a4-0000-7000-8000-000000000506';
    const voice = (client: string) =>
      request({
        client_msg_id: client,
        kind: 'voice',
        body: undefined,
        attachments: [{ media_id: VOICE, position: 0 }],
      });
    const blockMoney = (check: { text: string }) =>
      Promise.resolve(
        check.text.includes('money')
          ? {
              blocked: true,
              matches: [
                { ruleId: 'r-block', key: 'money.early_chat', action: 'block_inline' as const },
              ],
            }
          : { blocked: false, matches: [] },
      );
    // An early chat: the transcript is read as message_early and blocked, never sent; a second
    // send of the same note is checked again (nothing is cached on the asset) and refused again.
    const early = harness({ transcript: 'send me money first', abuse: blockMoney });
    for (const client of [crypto.randomUUID(), crypto.randomUUID()]) {
      expect((await problemOf(() => early.sender.send(ME, CONV, voice(client), 'en')))?.code).toBe(
        'safety_filter',
      );
    }
    const checks = early.calls.filter((c) => c.kind === 'abuse').map((c) => c.value);
    expect(checks).toHaveLength(2);
    for (const check of checks) {
      expect(check).toMatchObject({ surface: 'message_early', text: 'send me money first' });
    }
    expect(early.calls.filter((c) => c.kind === 'transcript')).toHaveLength(2);
    expect(early.calls.some((c) => c.kind === 'send')).toBe(false);
    // Past the early count the surface is message, as for text.
    const late = harness({
      transcript: 'see you soon',
      context: () =>
        Promise.resolve({ otherUserId: ADA, messageCount: 25, maxChars: 2000, earlyCount: 20 }),
    });
    await late.sender.send(ME, CONV, voice(crypto.randomUUID()), 'en');
    expect(late.calls.find((c) => c.kind === 'abuse')!.value).toMatchObject({
      surface: 'message',
      text: 'see you soon',
    });
    expect(late.calls.some((c) => c.kind === 'send')).toBe(true);
    // Past the readiness check (P-0862), no transcript means the note is not the sender's chat
    // voice note: 422, nothing checked or sent.
    const none = harness({ transcript: null });
    expect(
      (await problemOf(() => none.sender.send(ME, CONV, voice(crypto.randomUUID()), 'en')))?.code,
    ).toBe('validation');
    expect(none.calls.some((c) => c.kind === 'abuse' || c.kind === 'send')).toBe(false);
  });

  test('GAP-MOD08-67 (P-0862): an attachment still on its way is 409 media_not_ready, before any rule check or send; the ids asked are the request’s', async () => {
    const IMAGE = '0190a8a4-0000-7000-8000-000000000507';
    const VOICE = '0190a8a4-0000-7000-8000-000000000508';
    for (const [kind, media] of [
      ['image', IMAGE],
      ['voice', VOICE],
    ] as const) {
      const waiting = harness({ notReady: true });
      const problem = await problemOf(() =>
        waiting.sender.send(
          ME,
          CONV,
          request({
            client_msg_id: crypto.randomUUID(),
            kind,
            body: undefined,
            attachments: [{ media_id: media, position: 0 }],
          }),
          'en',
        ),
      );
      expect({ kind, code: problem?.code, status: problem?.status }).toEqual({
        kind,
        code: 'media_not_ready',
        status: 409,
      });
      expect(waiting.calls.find((c) => c.kind === 'ready')!.value).toEqual([media]);
      expect(waiting.calls.some((c) => ['abuse', 'send', 'transcript'].includes(c.kind))).toBe(
        false,
      );
    }
    // A text message asks nothing.
    const text = harness({ notReady: true });
    await text.sender.send(ME, CONV, request(), 'en');
    expect(text.calls.some((c) => c.kind === 'ready')).toBe(false);
  });

  test('rule 14: warn_receiver sends the message warned, flagged with the matched rules', async () => {
    const { sender, calls } = harness({
      abuse: () =>
        Promise.resolve({
          blocked: false,
          matches: [{ ruleId: 'r-warn', key: 'move_app', action: 'warn_receiver' }],
        }),
    });
    await sender.send(ME, CONV, request(), 'en');
    expect(calls.find((c) => c.kind === 'send')!.value).toMatchObject({
      safetyVerdict: 'warned',
      safetyFlags: ['move_app'],
    });
  });

  test('refusals of send_message(): each answer, and a failure row only where ES6 shows one', async () => {
    const answers: [string, string, boolean][] = [
      ['not_participant', 'not_found', false],
      ['not_live', 'conversation_not_live', false],
      ['conversation_limit', 'conversation_limit', true],
      ['restricted', 'restricted', true],
      ['client_id_reused', 'validation', false],
      ['reply_not_found', 'validation', false],
      ['effect_not_allowed', 'validation', false],
      ['media_not_usable', 'validation', false],
      ['too_many_images', 'validation', false],
      ['voice_too_long', 'validation', false],
    ];
    for (const [refusal, code, row] of answers) {
      const { sender, calls } = harness({
        send: () => ({ ok: false, refusal: refusal as never }),
      });
      const problem = await problemOf(() => sender.send(ME, CONV, request(), 'en'));
      expect([refusal, problem?.code]).toEqual([refusal, code]);
      expect([refusal, failures(calls).map((f): string => f.reason)]).toEqual([
        refusal,
        row ? [refusal] : [],
      ]);
      expect(calls.some((c) => c.kind === 'publish')).toBe(false);
    }
  });

  test('a message that cannot be read back after the send is an error, and nothing is announced', async () => {
    const { sender, calls } = harness({ unreadable: true });
    await expect(sender.send(ME, CONV, request(), 'en')).rejects.toThrow(
      'sent message not readable',
    );
    expect(calls.some((c) => c.kind === 'publish')).toBe(false);
  });

  test('rule 24: a store failure is rethrown naming the driver code, never the parameters', async () => {
    const coded = harness({
      send: () => {
        throw Object.assign(new Error(`Failed query: params: ${SECRET}`), {
          cause: { code: '40001' },
        });
      },
    });
    const error = await problemOf(() => coded.sender.send(ME, CONV, request(), 'en'));
    expect(error).toBeInstanceOf(ChatStoreError);
    expect((error as unknown as Error).message).toBe('chat send failed (40001)');
    const plain = harness({
      send: () => {
        throw new TypeError(SECRET);
      },
    });
    const other = (await problemOf(() =>
      plain.sender.send(ME, CONV, request(), 'en'),
    )) as unknown as Error;
    expect(other.message).toBe('chat send failed (TypeError)');
    expect(other.message).not.toContain(SECRET);
  });

  test('a frame that cannot be published is logged without the body; the send still succeeds', async () => {
    const { sender, lines } = harness({ publish: () => Promise.reject(new Error(SECRET)) });
    expect((await sender.send(ME, CONV, request(), 'en')).replayed).toBe(false);
    expect(lines.join('\n')).toContain('message frame not published');
    expect(lines.join('\n')).not.toContain(SECRET);
  });
});

describe('the send route', () => {
  const guards: MemberGuards = {
    requireMember: () =>
      createMiddleware<AppEnv>(async (c, next) => {
        c.set('member', { memberId: ME, sessionId: 's', clientKind: 'app' });
        await next();
      }),
    requireRecentAuth: () => createMiddleware<AppEnv>(async (_c, next) => next()),
  };
  const appWith = (sender: MessageSender | undefined, logger: Logger) => {
    const app = createRouter().basePath('/v1');
    app.use('*', requestContext(logger));
    app.onError(errorHandler);
    mountSendRoutes(app, { guards, ...(sender ? { sender } : {}) });
    return app;
  };
  const post = (app: ReturnType<typeof appWith>, body: unknown, language?: string) =>
    app.request(`/v1/conversations/${CONV}/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(language ? { 'accept-language': language } : {}),
      },
      body: JSON.stringify(body),
    });

  test('rule 24: no body reaches a log, on success, a refusal or a failure', async () => {
    const ok = harness();
    expect((await post(appWith(ok.sender, ok.logger), request(), 'yo-NG,en;q=0.5')).status).toBe(
      200,
    );
    expect(ok.calls.find((c) => c.kind === 'abuse')!.value).toMatchObject({ locale: 'yo' });
    const refused = harness({
      abuse: () =>
        Promise.resolve({
          blocked: true,
          matches: [{ ruleId: 'r', key: 'k', action: 'block_inline' }],
        }),
    });
    expect((await post(appWith(refused.sender, refused.logger), request())).status).toBe(422);
    const broken = harness({
      send: () => {
        // A failed query names its parameters, the body among them.
        throw Object.assign(new Error(`Failed query: select send_message params: ${SECRET}`), {
          cause: { code: '40001' },
        });
      },
    });
    expect((await post(appWith(broken.sender, broken.logger), request())).status).toBe(500);
    const all = [...ok.lines, ...refused.lines, ...broken.lines].join('\n');
    expect(all).not.toContain(SECRET);
  });

  test('a malformed send is 422 before the service; without a service the route answers 503', async () => {
    const { sender, logger, calls } = harness();
    expect((await post(appWith(sender, logger), { kind: 'text', body: 'x' })).status).toBe(422);
    expect(calls).toEqual([]);
    expect((await post(appWith(undefined, logger), request())).status).toBe(503);
  });
});
