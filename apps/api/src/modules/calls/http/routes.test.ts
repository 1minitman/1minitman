import { describe, expect, test } from 'bun:test';
import { createMemberGuards, type MemberAuthPorts } from '../../../platform/auth';
import { requestContext } from '../../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../../platform/http/problem';
import { createRouter, type Router } from '../../../platform/http/router';
import { createLogger } from '../../../platform/logger';
import {
  createMemoryRateLimiter,
  createPolicyStore,
  staticPolicySource,
  type RateLimits,
} from '../../../platform/rate-limit';
import type { FlagCaller } from '../../platform-config';
import type { Call, CallService } from '../application/ports';
import { CALLS_FLAG, CALLS_USER_POLICY, mountCallRoutes } from './routes';

// MOD-08-API-11 (P-0475, TRX-270): the calls contract stub.

const MEMBER = '01936f8e-0000-7000-8000-000000000001';
const SESSION = '01936f8e-0000-7000-8000-000000000002';
const CONVERSATION = '01936f8e-0000-7000-8000-000000000003';
const CALL = '01936f8e-0000-7000-8000-000000000004';
const OTHER = '01936f8e-0000-7000-8000-000000000005';

const ports: MemberAuthPorts = {
  tokens: {
    verify: (token) =>
      Promise.resolve(
        token === 'good'
          ? { memberId: MEMBER, sessionId: SESSION, clientKind: 'app' as const }
          : null,
      ),
  },
  denyList: { isDenied: () => Promise.resolve(false) },
  recentAuth: { isRecent: () => Promise.resolve(false) },
  accountStatus: { statusOf: () => Promise.resolve('active') },
};

const flagsAt = (on: boolean) => {
  const asked: { key: string; caller: FlagCaller }[] = [];
  return {
    asked,
    isOn: (key: string, caller: FlagCaller) => {
      asked.push({ key, caller });
      return Promise.resolve(on);
    },
  };
};

const CALL_ROW: Call = {
  id: CALL,
  conversation_id: CONVERSATION,
  caller_id: MEMBER,
  callee_id: OTHER,
  kind: 'audio',
  status: 'ringing',
  started_at: '2026-12-13T10:00:00.000Z',
  answered_at: null,
  ended_at: null,
  duration_s: null,
};

const recordingService = () => {
  const calls: string[] = [];
  const service: CallService = {
    start: (member, conversationId, body) => {
      calls.push(`start ${member.memberId} ${conversationId} ${body.kind}`);
      return Promise.resolve({ call: CALL_ROW, room_token: 'room' });
    },
    answer: (member, callId) => {
      calls.push(`answer ${member.memberId} ${callId}`);
      return Promise.resolve({ call: { ...CALL_ROW, status: 'active' }, room_token: 'room' });
    },
    decline: (member, callId) => {
      calls.push(`decline ${member.memberId} ${callId}`);
      return Promise.resolve({ ...CALL_ROW, status: 'declined' });
    },
    end: (member, callId) => {
      calls.push(`end ${member.memberId} ${callId}`);
      return Promise.resolve({ ...CALL_ROW, status: 'ended' });
    },
    feedback: (member, callId, body) => {
      calls.push(`feedback ${member.memberId} ${callId} ${body.feeling}`);
      return Promise.resolve();
    },
  };
  return { calls, service };
};

const appWith = (
  flags: ReturnType<typeof flagsAt>,
  calls?: CallService,
  rateLimits?: RateLimits,
) => {
  const app = createRouter();
  app.use('*', requestContext(createLogger('error')));
  app.onError(errorHandler);
  app.notFound(notFoundHandler);
  const v1 = createRouter().basePath('/v1') as Router;
  mountCallRoutes(v1, {
    guards: createMemberGuards(ports),
    flags,
    ...(calls ? { calls } : {}),
    ...(rateLimits ? { rateLimits } : {}),
  });
  app.route('/', v1);
  return app;
};

const post = (
  app: ReturnType<typeof appWith>,
  path: string,
  body?: unknown,
  headers: Record<string, string> = { Authorization: 'Bearer good' },
) =>
  app.request(`/v1${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

/** Each route with a valid request. */
const VALID: [string, unknown][] = [
  [`/conversations/${CONVERSATION}/calls`, { kind: 'audio' }],
  [`/calls/${CALL}/answer`, undefined],
  [`/calls/${CALL}/decline`, undefined],
  [`/calls/${CALL}/end`, undefined],
  [`/calls/${CALL}/feedback`, { feeling: 'great' }],
];

/** Each route with an id that is not a uuid and, where it takes one, a body it would refuse. */
const MALFORMED: [string, unknown][] = [
  ['/conversations/nope/calls', { kind: 'hologram' }],
  ['/calls/nope/answer', undefined],
  ['/calls/nope/decline', undefined],
  ['/calls/nope/end', undefined],
  ['/calls/nope/feedback', { feeling: 'meh', extra: true }],
];

describe('calls routes (MOD-08-API-11)', () => {
  test('a signed-out caller gets 401 on every route, before the flag is read', async () => {
    const flags = flagsAt(true);
    const app = appWith(flags, recordingService().service);
    for (const [path, body] of VALID) {
      const res = await post(app, path, body, {});
      expect(res.status).toBe(401);
    }
    expect(flags.asked).toEqual([]);
  });

  test('with calls.enabled off every route answers 404 feature_disabled, the service untouched', async () => {
    const flags = flagsAt(false);
    const { calls, service } = recordingService();
    const app = appWith(flags, service);
    for (const [path, body] of [...VALID, ...MALFORMED]) {
      const res = await post(app, path, body);
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ reason: 'feature_disabled', status: 404 });
    }
    expect(calls).toEqual([]);
  });

  test('the flag is read for the member and the X-Client-Platform header', async () => {
    const flags = flagsAt(false);
    const app = appWith(flags);
    await post(app, `/calls/${CALL}/end`, undefined, {
      Authorization: 'Bearer good',
      'X-Client-Platform': 'ios',
    });
    await post(app, `/calls/${CALL}/end`, undefined, {
      Authorization: 'Bearer good',
      'X-Client-Platform': 'toaster',
    });
    expect(flags.asked).toEqual([
      { key: CALLS_FLAG, caller: { userId: MEMBER, platform: 'ios' } },
      { key: CALLS_FLAG, caller: { userId: MEMBER, platform: undefined } },
    ]);
    expect(CALLS_FLAG).toBe('calls.enabled');
  });

  test('with the flag on and no call service wired, every route still answers 404 feature_disabled', async () => {
    const app = appWith(flagsAt(true));
    for (const [path, body] of VALID) {
      const res = await post(app, path, body);
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ reason: 'feature_disabled' });
    }
  });

  test('with the flag on and a service wired, each route validates and reaches it', async () => {
    const { calls, service } = recordingService();
    const app = appWith(flagsAt(true), service);
    const start = await post(app, `/conversations/${CONVERSATION}/calls`, { kind: 'video' });
    expect(start.status).toBe(200);
    expect(await start.json()).toEqual({ call: CALL_ROW, room_token: 'room' });
    const answer = await post(app, `/calls/${CALL}/answer`);
    expect(answer.status).toBe(200);
    expect(((await answer.json()) as { call: Call }).call.status).toBe('active');
    const decline = await post(app, `/calls/${CALL}/decline`);
    expect(decline.status).toBe(200);
    expect(((await decline.json()) as Call).status).toBe('declined');
    const end = await post(app, `/calls/${CALL}/end`);
    expect(end.status).toBe(200);
    expect(((await end.json()) as Call).status).toBe('ended');
    const feedback = await post(app, `/calls/${CALL}/feedback`, { feeling: 'ok' });
    expect(feedback.status).toBe(204);
    expect(calls).toEqual([
      `start ${MEMBER} ${CONVERSATION} video`,
      `answer ${MEMBER} ${CALL}`,
      `decline ${MEMBER} ${CALL}`,
      `end ${MEMBER} ${CALL}`,
      `feedback ${MEMBER} ${CALL} ok`,
    ]);
    for (const [path, body] of MALFORMED) {
      expect((await post(app, path, body)).status).toBe(422);
    }
    expect(calls).toHaveLength(5);
  });

  test('calls.user (P-1051): starts up to the limit reach the service, one over is 429; other routes are not counted', async () => {
    const policies = createPolicyStore(
      staticPolicySource([
        {
          key: CALLS_USER_POLICY,
          scope: 'account',
          maxRequests: 2,
          windowSeconds: 3600,
          lockoutSeconds: null,
          algorithm: 'sliding_window',
          isActive: true,
          failClosed: true,
        },
      ]),
    );
    await policies.reload();
    const { calls, service } = recordingService();
    const app = appWith(flagsAt(true), service, {
      policies,
      limiter: createMemoryRateLimiter(),
    });
    const starts = [];
    for (let i = 0; i < 3; i += 1) {
      starts.push(
        (await post(app, `/conversations/${CONVERSATION}/calls`, { kind: 'audio' })).status,
      );
    }
    expect(starts).toEqual([200, 200, 429]);
    expect((await post(app, `/calls/${CALL}/end`)).status).toBe(200);
    expect(calls).toEqual([
      `start ${MEMBER} ${CONVERSATION} audio`,
      `start ${MEMBER} ${CONVERSATION} audio`,
      `end ${MEMBER} ${CALL}`,
    ]);
  });
});
