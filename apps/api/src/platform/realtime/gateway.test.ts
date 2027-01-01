import { WS_CLOSE_CODES } from '@1minitman/contracts';
import type { ServerWebSocket } from 'bun';
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import type { AccessTokenVerifier, SessionDenyList } from '../auth/member';
import type { MemberPrincipal } from '../auth/principals';
import { ProblemError } from '../errors';
import { requestContext } from '../http/middleware';
import { errorHandler } from '../http/problem';
import { createRouter } from '../http/router';
import { createLogger } from '../logger';
import { createMemoryRateLimiter, createPolicyStore, staticPolicySource } from '../rate-limit';
import { conversationChannel, userChannel } from './channels';
import { createMemoryConnectionRegistry, type ConnectionRegistry } from './connection-registry';
import { echoEvent } from './echo';
import {
  createWebSocketGateway,
  newSocketState,
  type SocketState,
  type WebSocketGatewayDeps,
} from './gateway';
import { createMemoryRelay, type Relay } from './relay';

const logger = createLogger('error');
const MEMBER_A = '01900000-0000-7000-8000-00000000000a';
const MEMBER_B = '01900000-0000-7000-8000-00000000000b';
const inMinutes = (minutes: number) => new Date(Date.now() + minutes * 60_000);

/** Tokens are `tok:<member>:<session>`; `expires` overrides the 15-minute expiry. */
const tokens = (expires?: () => Date | undefined): AccessTokenVerifier => ({
  verify: (token) => {
    const [kind, memberId, sessionId] = token.split(':');
    if (kind !== 'tok' || !memberId || !sessionId) return Promise.resolve(null);
    const expiresAt = expires ? expires() : inMinutes(15);
    return Promise.resolve({
      memberId,
      sessionId,
      clientKind: 'app' as const,
      ...(expiresAt ? { expiresAt } : {}),
    });
  },
});
const revoked = new Set<string>();
const denyList: SessionDenyList = { isDenied: (id) => Promise.resolve(revoked.has(id)) };

const setup = (overrides: Partial<WebSocketGatewayDeps> = {}) => {
  const relay = overrides.relay ?? createMemoryRelay(logger);
  const memory = createMemoryConnectionRegistry();
  const gateway = createWebSocketGateway({
    tokens: tokens(),
    denyList,
    relay,
    registry: memory.registry,
    logger,
    ...overrides,
  });

  const connect = () => {
    const sent: { type: string; id?: string; data: Record<string, unknown> }[] = [];
    let closed: { code: number; reason: string } | undefined;
    let buffered = 0;
    let sendStatus: number | undefined;
    const ws = {
      data: newSocketState(),
      readyState: 1,
      send(text: string) {
        sent.push(JSON.parse(text) as (typeof sent)[number]);
        return sendStatus ?? text.length;
      },
      close(code: number, reason: string) {
        if (closed) return;
        closed = { code, reason };
        ws.readyState = 3;
        void gateway.websocket.close?.(asBun(ws), code, reason);
      },
      getBufferedAmount: () => buffered,
    };
    void gateway.websocket.open?.(asBun(ws));
    const client = {
      ws,
      sent,
      closed: () => closed,
      raw(text: string | Buffer) {
        void gateway.websocket.message?.(asBun(ws), text as string);
      },
      frame(frame: Record<string, unknown>) {
        client.raw(JSON.stringify(frame));
      },
      async settle() {
        await ws.data.queue;
        await Bun.sleep(1);
        await ws.data.queue;
      },
      async auth(member = MEMBER_A, session = `sess-${member}`) {
        client.frame({ type: 'auth', id: 'a1', data: { token: `tok:${member}:${session}` } });
        await client.settle();
      },
      setBuffered(bytes: number) {
        buffered = bytes;
      },
      setSendStatus(status: number) {
        sendStatus = status;
      },
    };
    return client;
  };
  return { gateway, relay, memory, connect };
};
const asBun = (ws: unknown) => ws as ServerWebSocket<SocketState>;

describe('handshake: the token comes in the first frame (TRX-034)', () => {
  test('a valid token is answered with ready and the connection joins the registry', async () => {
    const { connect, memory, relay } = setup();
    const client = connect();
    await client.auth();
    expect(client.closed()).toBeUndefined();
    expect(client.sent).toEqual([
      {
        type: 'ready',
        id: 'a1',
        data: { connection_id: client.ws.data.connectionId, heartbeat_seconds: 30 },
      },
    ]);
    expect(memory.connections(MEMBER_A)).toEqual([client.ws.data.connectionId]);
    expect(relay.channels()).toEqual([userChannel(MEMBER_A)]);
  });

  test('no auth frame within the timeout closes with auth_timeout', async () => {
    const { connect } = setup({ authTimeoutMs: 10 });
    const client = connect();
    await Bun.sleep(30);
    expect(client.closed()).toEqual({ code: WS_CLOSE_CODES.auth_timeout, reason: 'auth_timeout' });
  });

  test('a first frame that is not auth, or a bad token, closes with unauthenticated', async () => {
    const { connect } = setup();
    for (const frame of [
      { type: 'echo', data: { text: 'hi' } },
      { type: 'auth', data: {} },
      { type: 'auth', data: { token: 'garbage' } },
    ]) {
      const client = connect();
      client.frame(frame);
      await client.settle();
      expect(client.closed()?.code).toBe(WS_CLOSE_CODES.unauthenticated);
    }
  });

  test('an expired token closes with token_expired', async () => {
    const client = setup({ tokens: tokens(() => new Date(Date.now() - 1000)) }).connect();
    await client.auth();
    expect(client.closed()?.code).toBe(WS_CLOSE_CODES.token_expired);
  });

  test('a principal without an expiry is refused: the socket could not be closed on time', async () => {
    const client = setup({ tokens: tokens(() => undefined) }).connect();
    await client.auth();
    expect(client.closed()?.code).toBe(WS_CLOSE_CODES.unauthenticated);
  });

  test('a revoked session closes with session_revoked', async () => {
    revoked.add('sess-revoked');
    const client = setup().connect();
    await client.auth(MEMBER_A, 'sess-revoked');
    expect(client.closed()?.code).toBe(WS_CLOSE_CODES.session_revoked);
    revoked.delete('sess-revoked');
  });

  test('P-1395: a session revoked only in the database (no deny entry) closes with session_revoked', async () => {
    const asked: string[] = [];
    const client = setup({
      revocations: { isRevoked: (id) => (asked.push(id), Promise.resolve(id === 'sess-db')) },
    }).connect();
    await client.auth(MEMBER_A, 'sess-db');
    expect(client.closed()?.code).toBe(WS_CLOSE_CODES.session_revoked);
    expect(asked).toEqual(['sess-db']);

    const down = setup({
      revocations: { isRevoked: () => Promise.reject(new Error('db down')) },
    }).connect();
    await down.auth();
    expect(down.closed()?.code).toBe(WS_CLOSE_CODES.dependency_unavailable);
  });

  test('a verifier or denylist failure closes with dependency_unavailable', async () => {
    const failing = { verify: () => Promise.reject(new Error('keys unavailable')) };
    const one = setup({ tokens: failing }).connect();
    await one.auth();
    expect(one.closed()?.code).toBe(WS_CLOSE_CODES.dependency_unavailable);

    const down = { isDenied: () => Promise.reject(new Error('redis down')) };
    const two = setup({ denyList: down }).connect();
    await two.auth();
    expect(two.closed()?.code).toBe(WS_CLOSE_CODES.dependency_unavailable);
  });

  test('a registry or relay failure closes with dependency_unavailable', async () => {
    const registry: ConnectionRegistry = {
      add: () => Promise.reject(new Error('redis down')),
      refresh: () => Promise.resolve(),
      remove: () => Promise.resolve(),
    };
    const client = setup({ registry }).connect();
    await client.auth();
    expect(client.closed()?.code).toBe(WS_CLOSE_CODES.dependency_unavailable);

    const relay: Relay = {
      ...createMemoryRelay(logger),
      join: () => Promise.reject(new Error('redis down')),
    };
    const other = setup({ relay }).connect();
    await other.auth();
    expect(other.closed()?.code).toBe(WS_CLOSE_CODES.dependency_unavailable);
  });

  test('a socket closed while authenticating leaves nothing behind', async () => {
    let release: () => void = () => {};
    const slow: AccessTokenVerifier = {
      verify: async (token) => {
        await new Promise<void>((resolve) => (release = resolve));
        return tokens().verify(token);
      },
    };
    const { connect, memory, relay } = setup({ tokens: slow });
    const client = connect();
    client.frame({ type: 'auth', data: { token: `tok:${MEMBER_A}:s1` } });
    await Bun.sleep(1);
    client.ws.close(1000, 'bye');
    release();
    await client.settle();
    expect(memory.connections(MEMBER_A)).toEqual([]);
    expect(relay.channels()).toEqual([]);
    expect(client.sent).toEqual([]);
  });

  test('the realtime.ws_* settings are read where they are used (P-1003)', async () => {
    let maxFrame = 1000;
    let pending = 32;
    let slow = 1_000_000;
    const { connect } = setup({
      maxFrameBytes: () => maxFrame,
      maxPendingFrames: () => pending,
      slowConsumerBytes: () => slow,
    });
    const frame = (size: number) =>
      JSON.stringify({ type: 'echo', id: 'e1', data: { text: 'a'.repeat(size) } });

    // A frame under the setting is handled; lowered below it, the next frame closes the socket.
    const sized = connect();
    await sized.auth();
    sized.raw(frame(200));
    await sized.settle();
    expect(sized.closed()).toBeUndefined();
    maxFrame = 100;
    sized.raw(frame(200));
    await sized.settle();
    expect(sized.closed()?.code).toBe(WS_CLOSE_CODES.invalid_frame);

    // Held to WS_MAX_FRAME_BYTES whatever the setting says: Bun refuses more before us anyway.
    maxFrame = 10_000_000;
    const ceiling = connect();
    await ceiling.auth();
    ceiling.raw(frame(65 * 1024));
    await ceiling.settle();
    expect(ceiling.closed()?.code).toBe(WS_CLOSE_CODES.invalid_frame);

    // No frame may wait while the pending limit is 0 frames ahead of it.
    pending = 0;
    const waiting = connect();
    waiting.raw(frame(1));
    await waiting.settle();
    expect(waiting.closed()?.code).toBe(WS_CLOSE_CODES.invalid_frame);

    // The slow-consumer threshold is read on each send.
    pending = 32;
    const behind = connect();
    behind.setBuffered(5_000);
    await behind.auth();
    expect(behind.closed()).toBeUndefined();
    slow = 1_000;
    behind.frame({ type: 'heartbeat', id: 'h1' });
    await behind.settle();
    expect(behind.closed()?.code).toBe(WS_CLOSE_CODES.slow_consumer);
  });

  test('binary or non-JSON frames close with invalid_frame', async () => {
    const { connect } = setup();
    const binary = connect();
    binary.raw(Buffer.from('{}'));
    await binary.settle();
    expect(binary.closed()?.code).toBe(WS_CLOSE_CODES.invalid_frame);

    const text = connect();
    await text.auth();
    text.raw('{not json');
    await text.settle();
    expect(text.closed()?.code).toBe(WS_CLOSE_CODES.invalid_frame);
  });
});

/**
 * P-0628: the gateway's clock (`now`), frozen and moved by the test, as P-0602 does for the
 * cross-instance tests. The gateway arms its timers from `now()` and checks again each time one
 * fires, so a frozen clock keeps a socket open however slow the runner is, and moving it decides
 * when the socket closes.
 */
const testClock = () => {
  // Starts at the real time: the default token expires 15 minutes from the real clock.
  let at = Date.now();
  return { now: () => at, advance: (ms: number) => (at += ms), at: () => at };
};

/** Waits for the socket to close, on the gateway's next timer; `ms` is only a ceiling. */
const closedWithin = async (client: { closed: () => unknown }, ms = 2_000) => {
  const until = Date.now() + ms;
  while (!client.closed() && Date.now() < until) await Bun.sleep(5);
  return client.closed();
};

describe('after ready', () => {
  test('the socket closes with token_expired when the token expires', async () => {
    const clock = testClock();
    const client = setup({
      now: clock.now,
      tokens: tokens(() => new Date(clock.at() + 40)),
    }).connect();
    await client.auth();
    // The handshake's wall time does not count: the gateway's clock has not moved.
    expect(client.closed()).toBeUndefined();
    clock.advance(41);
    expect(await closedWithin(client)).toEqual({
      code: WS_CLOSE_CODES.token_expired,
      reason: 'token_expired',
    });
  });

  test('a heartbeat refreshes the registry, checks the denylist and calls onHeartbeat', async () => {
    const beats: MemberPrincipal[] = [];
    let refreshed = 0;
    const memory = createMemoryConnectionRegistry();
    const registry: ConnectionRegistry = {
      ...memory.registry,
      refresh: (...args) => {
        refreshed += 1;
        return memory.registry.refresh(...args);
      },
    };
    const client = setup({
      registry,
      onHeartbeat: (principal) => {
        beats.push(principal);
        return Promise.resolve();
      },
    }).connect();
    await client.auth(MEMBER_A, 'sess-beat');
    client.frame({ type: 'presence.heartbeat' });
    client.frame({ type: 'presence.heartbeat', data: {} });
    await client.settle();
    expect(refreshed).toBe(2);
    expect(beats.map((b) => b.sessionId)).toEqual(['sess-beat', 'sess-beat']);
    expect(client.sent).toHaveLength(1); // ready only: a heartbeat with no id has no reply

    // P-1170: one with an id is answered with that id, after the refresh.
    client.frame({ type: 'presence.heartbeat', id: 'h7' });
    await client.settle();
    expect(refreshed).toBe(3);
    expect(client.sent).toHaveLength(2);
    expect(client.sent.at(-1)).toEqual({ type: 'presence.heartbeat', id: 'h7', data: {} });

    revoked.add('sess-beat');
    // A revoked session closes; its heartbeat is not answered.
    client.frame({ type: 'presence.heartbeat', id: 'h8' });
    await client.settle();
    expect(client.sent.filter((f) => f.id === 'h8')).toEqual([]);
    expect(client.closed()?.code).toBe(WS_CLOSE_CODES.session_revoked);
    revoked.delete('sess-beat');
  });

  test('P-1170: the store failing on a heartbeat closes the socket without answering it', async () => {
    const memory = createMemoryConnectionRegistry();
    const registry: ConnectionRegistry = {
      ...memory.registry,
      refresh: () => Promise.reject(new Error('store down')),
    };
    const client = setup({ registry }).connect();
    await client.auth(MEMBER_A, 'sess-down');
    client.frame({ type: 'presence.heartbeat', id: 'h1' });
    await client.settle();
    expect(client.sent.filter((f) => f.id === 'h1')).toEqual([]);
    expect(client.closed()?.code).toBe(WS_CLOSE_CODES.dependency_unavailable);
  });

  test('a revoked session closes on its next heartbeat', async () => {
    const memory = createMemoryConnectionRegistry();
    const client = setup({ registry: memory.registry }).connect();
    await client.auth(MEMBER_A, 'sess-beat');
    revoked.add('sess-beat');
    client.frame({ type: 'presence.heartbeat' });
    await client.settle();
    expect(client.closed()?.code).toBe(WS_CLOSE_CODES.session_revoked);
    expect(memory.connections(MEMBER_A)).toEqual([]);
    revoked.delete('sess-beat');
  });

  test('other frames without a heartbeat do not keep the socket: it closes at the TTL', async () => {
    const { gateway, connect } = setup({ heartbeatTimeoutMs: 40 });
    gateway.register(echoEvent);
    const client = connect();
    await client.auth();
    for (let i = 0; i < 6 && !client.closed(); i += 1) {
      client.frame({ type: 'echo', data: { text: 'still here' } });
      await Bun.sleep(15);
    }
    expect(client.closed()).toEqual({ code: WS_CLOSE_CODES.auth_timeout, reason: 'auth_timeout' });
  });

  test('regular heartbeats keep the socket open past the TTL', async () => {
    const clock = testClock();
    const client = setup({ heartbeatTimeoutMs: 40, now: clock.now }).connect();
    await client.auth();
    // Six heartbeats 15 ms apart on the gateway's clock: 90 ms, past the 40 ms TTL.
    for (let i = 0; i < 6; i += 1) {
      clock.advance(15);
      client.frame({ type: 'presence.heartbeat' });
      await client.settle();
    }
    // Let the gateway's watch fire (its period is the 40 ms TTL in real time): on the frozen
    // clock the last heartbeat is 0 ms old, so it re-arms and the socket stays open. This wait
    // lets the check run; it decides nothing, since the clock does not move during it.
    await Bun.sleep(100);
    expect(client.closed()).toBeUndefined();
    clock.advance(41);
    expect((await closedWithin(client)) as { code: number } | undefined).toMatchObject({
      code: WS_CLOSE_CODES.auth_timeout,
    });
  });

  test('a heartbeat with a payload is refused; a registry failure on heartbeat closes', async () => {
    const memory = createMemoryConnectionRegistry();
    const registry: ConnectionRegistry = {
      ...memory.registry,
      refresh: () => Promise.reject(new Error('redis down')),
    };
    const client = setup({ registry }).connect();
    await client.auth();
    client.frame({ type: 'presence.heartbeat', id: 'h1', data: { state: 'away' } });
    await client.settle();
    expect(client.sent.at(-1)).toEqual({ type: 'error', id: 'h1', data: { code: 'validation' } });
    client.frame({ type: 'presence.heartbeat' });
    await client.settle();
    expect(client.closed()?.code).toBe(WS_CLOSE_CODES.dependency_unavailable);
  });

  test('an unknown event or a malformed envelope is answered with bad_request', async () => {
    const client = setup().connect();
    await client.auth();
    client.frame({ type: 'nothing.here', id: 'x1' });
    client.frame({ type: 'Bad Name' });
    await client.settle();
    expect(client.sent.slice(1)).toEqual([
      { type: 'error', id: 'x1', data: { code: 'bad_request' } },
      { type: 'error', data: { code: 'bad_request' } },
    ]);
    expect(client.closed()).toBeUndefined();
  });

  test('data is validated with the event schema; failures name the fields', async () => {
    const { gateway, connect } = setup();
    gateway.register(echoEvent);
    const client = connect();
    await client.auth();
    client.frame({ type: 'echo', id: 'e1', data: { text: 'x'.repeat(300) } });
    await client.settle();
    expect(client.sent.at(-1)).toEqual({
      type: 'error',
      id: 'e1',
      data: {
        code: 'validation',
        errors: [expect.objectContaining({ path: 'text', code: 'too_long' })],
      },
    });
  });

  test('echo reaches every socket of the sender and no one else', async () => {
    const { gateway, connect } = setup();
    gateway.register(echoEvent);
    const [first, second, other] = [connect(), connect(), connect()];
    await first.auth();
    await second.auth();
    await other.auth(MEMBER_B);
    first.frame({ type: 'echo', id: 'e1', data: { text: 'hello' } });
    await first.settle();
    await Bun.sleep(1);
    const echo = { type: 'echo', data: { text: 'hello' } };
    expect(first.sent.at(-1)).toEqual(echo);
    expect(second.sent.at(-1)).toEqual(echo);
    expect(other.sent.map((f) => f.type)).toEqual(['ready']);
  });

  test('handlers can reply, join and leave a conversation channel and publish to it', async () => {
    const conversation = '01900000-0000-7000-8000-0000000000c1';
    const { gateway, connect } = setup();
    gateway.register({
      type: 'test.join',
      schema: z.strictObject({ leave: z.boolean().optional() }),
      async handle(context, data) {
        if (data.leave) await context.leave(conversationChannel(conversation));
        else await context.join(conversationChannel(conversation));
        context.reply('test.joined', { left: Boolean(data.leave) });
      },
    });
    const [a, b] = [connect(), connect()];
    await a.auth();
    await b.auth(MEMBER_B);
    a.frame({ type: 'test.join', id: 'j1', data: {} });
    b.frame({ type: 'test.join', id: 'j2', data: {} });
    await a.settle();
    await b.settle();
    expect(a.sent.at(-1)).toEqual({ type: 'test.joined', id: 'j1', data: { left: false } });

    await gateway.publish(conversationChannel(conversation), {
      type: 'message.new',
      data: { n: 1 },
    });
    await Bun.sleep(1);
    expect(a.sent.at(-1)?.type).toBe('message.new');
    expect(b.sent.at(-1)?.type).toBe('message.new');

    b.frame({ type: 'test.join', data: { leave: true } });
    await b.settle();
    await gateway.publish(conversationChannel(conversation), {
      type: 'message.new',
      data: { n: 2 },
    });
    await Bun.sleep(1);
    expect(a.sent.at(-1)?.data).toEqual({ n: 2 });
    expect(b.sent.at(-1)?.data).toEqual({ left: true });
  });

  test('a ProblemError becomes its code; any other failure is internal', async () => {
    const { gateway, connect } = setup();
    gateway.register({
      type: 'test.fail',
      schema: z.strictObject({ problem: z.boolean() }),
      handle: (_context, data) => {
        if (data.problem) throw new ProblemError('rate_limited', { retry_after_seconds: 9 });
        throw new Error('boom');
      },
    });
    gateway.register({
      type: 'test.invalid',
      schema: z.unknown(),
      handle: () => {
        throw new ProblemError('validation', {
          errors: [{ path: 'x', code: 'required', message: 'Required' }],
        });
      },
    });
    const client = connect();
    await client.auth();
    client.frame({ type: 'test.fail', id: 'p', data: { problem: true } });
    client.frame({ type: 'test.fail', id: 'q', data: { problem: false } });
    client.frame({ type: 'test.invalid', id: 'r' });
    await client.settle();
    expect(client.sent.slice(1)).toEqual([
      { type: 'error', id: 'p', data: { code: 'rate_limited', retry_after_seconds: 9 } },
      { type: 'error', id: 'q', data: { code: 'internal' } },
      {
        type: 'error',
        id: 'r',
        data: {
          code: 'validation',
          errors: [{ path: 'x', code: 'required', message: 'Required' }],
        },
      },
    ]);
  });

  test('an event with a policy is limited by rate_limit_policies, per member', async () => {
    const policies = createPolicyStore(
      staticPolicySource([
        {
          key: 'test.ws',
          scope: 'account',
          maxRequests: 1,
          windowSeconds: 60,
          lockoutSeconds: null,
          algorithm: 'fixed_window',
          isActive: true,
        },
      ]),
    );
    await policies.reload();
    const { gateway, connect } = setup({
      rateLimits: { policies, limiter: createMemoryRateLimiter() },
    });
    gateway.register({ ...echoEvent, type: 'test.limited', rateLimitPolicy: 'test.ws' });
    const [a, b] = [connect(), connect()];
    await a.auth();
    await b.auth(MEMBER_B);
    a.frame({ type: 'test.limited', id: '1', data: { text: 'a' } });
    a.frame({ type: 'test.limited', id: '2', data: { text: 'b' } });
    b.frame({ type: 'test.limited', id: '3', data: { text: 'c' } });
    await a.settle();
    await b.settle();
    const errors = [...a.sent, ...b.sent].filter((f) => f.type === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ id: '2', data: { code: 'rate_limited' } });
    expect(errors[0]!.data.retry_after_seconds).toBeGreaterThan(0);
  });

  test('a policy that fails closed while the limiter is down refuses the frame', async () => {
    const policies = createPolicyStore(
      staticPolicySource([
        {
          key: 'test.locking',
          scope: 'account',
          maxRequests: 5,
          windowSeconds: 60,
          lockoutSeconds: 60,
          algorithm: 'fixed_window',
          isActive: true,
        },
      ]),
    );
    await policies.reload();
    const limiter = {
      consume: () => Promise.reject(new Error('redis down')),
      lockRemaining: () => Promise.reject(new Error('redis down')),
    };
    const { gateway, connect } = setup({ rateLimits: { policies, limiter } });
    gateway.register({ ...echoEvent, type: 'test.locking', rateLimitPolicy: 'test.locking' });
    const client = connect();
    await client.auth();
    client.frame({ type: 'test.locking', id: 'l', data: { text: 'x' } });
    await client.settle();
    expect(client.sent.at(-1)).toEqual({
      type: 'error',
      id: 'l',
      data: { code: 'dependency_unavailable' },
    });
  });

  test('a policy without a rate limiter is a wiring error, and closes the socket', async () => {
    const { gateway, connect } = setup();
    gateway.register({ ...echoEvent, type: 'test.unwired', rateLimitPolicy: 'test.ws' });
    const client = connect();
    await client.auth();
    client.frame({ type: 'test.unwired', data: { text: 'x' } });
    await client.settle();
    expect(client.closed()?.code).toBe(WS_CLOSE_CODES.dependency_unavailable);
  });
});

describe('back-pressure and limits', () => {
  test('a slow consumer is closed instead of buffered without bound', async () => {
    const { gateway, connect } = setup({ slowConsumerBytes: 1000 });
    const client = connect();
    await client.auth();
    client.setBuffered(5000);
    await gateway.publishToUser(MEMBER_A, { type: 'message.new', data: {} });
    await Bun.sleep(1);
    expect(client.closed()?.code).toBe(WS_CLOSE_CODES.slow_consumer);
  });

  test('a dropped send (Bun returns 0) also closes as a slow consumer', async () => {
    const { gateway, connect } = setup();
    const client = connect();
    await client.auth();
    client.setSendStatus(0);
    await gateway.publishToUser(MEMBER_A, { type: 'message.new', data: {} });
    await Bun.sleep(1);
    expect(client.closed()?.code).toBe(WS_CLOSE_CODES.slow_consumer);
  });

  test('more frames waiting than allowed closes with invalid_frame', async () => {
    const client = setup({ maxPendingFrames: 2 }).connect();
    for (let i = 0; i < 3; i += 1) client.frame({ type: 'presence.heartbeat' });
    expect(client.closed()?.code).toBe(WS_CLOSE_CODES.invalid_frame);
  });

  test('frames and payload size are bounded; the idle timeout is the 120 s TTL', () => {
    const { gateway } = setup();
    expect(gateway.websocket.maxPayloadLength).toBe(64 * 1024);
    expect(gateway.websocket.idleTimeout).toBe(120);
    expect(gateway.websocket.sendPings).toBe(false);
  });

  test('publishing a frame that is not a server frame throws', async () => {
    const { gateway } = setup();
    await expect(gateway.publishToUser(MEMBER_A, { type: 'Bad', data: {} })).rejects.toThrow();
  });
});

describe('registry of events', () => {
  test('reserved, malformed and duplicate names are refused', () => {
    const { gateway } = setup();
    for (const type of ['auth', 'ready', 'error', 'presence.heartbeat', 'Not.Valid']) {
      expect(() => gateway.register({ ...echoEvent, type })).toThrow(/not allowed/);
    }
    gateway.register(echoEvent);
    expect(() => gateway.register(echoEvent)).toThrow(/twice/);
  });
});

describe('upgrade route and drain', () => {
  const appWith = (server: unknown) => {
    const { gateway } = setup();
    const app = createRouter();
    app.use('*', requestContext(logger));
    app.onError(errorHandler);
    app.get('/v1/ws', (c) => gateway.upgrade(c));
    return {
      app,
      request: (headers: Record<string, string>) => app.request('/v1/ws', { headers }, server),
    };
  };

  test('a request without Upgrade: websocket is a 400 problem', async () => {
    const res = await appWith(undefined).request({});
    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toContain('application/problem+json');
  });

  test('the upgrade hands Bun a fresh socket state; a refused upgrade is a 400', async () => {
    const seen: SocketState[] = [];
    const ok = appWith({
      upgrade: (_req: Request, options: { data: SocketState }) => (seen.push(options.data), true),
    });
    expect((await ok.request({ upgrade: 'websocket' })).status).toBe(200);
    expect(seen[0]?.phase).toBe('awaiting_auth');

    const refused = appWith({ upgrade: () => false });
    expect((await refused.request({ upgrade: 'websocket' })).status).toBe(400);
  });

  test('without the Bun server the route fails loudly', async () => {
    const res = await appWith({}).request({ upgrade: 'websocket' });
    expect(res.status).toBe(500);
  });

  test('close() drains every socket with 1001', async () => {
    const { gateway, connect, relay } = setup();
    const [a, b] = [connect(), connect()];
    await a.auth();
    expect(gateway.connectionCount()).toBe(2);
    await gateway.close();
    expect(a.closed()?.code).toBe(1001);
    expect(b.closed()?.code).toBe(1001);
    expect(gateway.connectionCount()).toBe(0);
    expect(relay.channels()).toEqual([]);
  });
});

describe('the per-socket frame cap (TRX-267, P-0472)', () => {
  const capped = (cap: () => Promise<number | null>) => {
    let clock = 1_000_000;
    const ctx = setup({ frameCap: cap, now: () => clock });
    ctx.gateway.register(echoEvent);
    return { ...ctx, tick: (ms: number) => (clock += ms) };
  };
  const echo = (client: ReturnType<ReturnType<typeof setup>['connect']>, id: string) =>
    client.frame({ type: 'echo', id, data: { text: id } });

  test('frames up to the cap pass; the next gets rate_limited with the seconds left; one more closes 4008', async () => {
    let reads = 0;
    const { connect, tick } = capped(() => {
      reads += 1;
      return Promise.resolve(3);
    });
    const client = connect();
    await client.auth();
    for (const id of ['1', '2', '3']) echo(client, id);
    await client.settle();
    expect(client.sent.filter((f) => f.type === 'echo').map((f) => f.data.text)).toEqual([
      '1',
      '2',
      '3',
    ]);
    tick(20_000);
    echo(client, '4');
    await client.settle();
    expect(client.sent.at(-1)).toMatchObject({
      type: 'error',
      data: { code: 'rate_limited', retry_after_seconds: 40 },
    });
    expect(client.closed()).toBeUndefined();
    echo(client, '5');
    await client.settle();
    expect(client.closed()).toEqual({ code: WS_CLOSE_CODES.rate_limited, reason: 'rate_limited' });
    // The cap was read once for the minute; the auth frame did not count.
    expect(reads).toBe(1);
  });

  test('a new minute starts a new count, a new warning and a fresh read of the cap', async () => {
    let cap = 1;
    const { connect, tick } = capped(() => Promise.resolve(cap));
    const client = connect();
    await client.auth();
    echo(client, 'a');
    echo(client, 'b');
    await client.settle();
    expect(client.sent.at(-1)).toMatchObject({ type: 'error', data: { code: 'rate_limited' } });
    tick(60_000);
    cap = 2;
    echo(client, 'c');
    echo(client, 'd');
    await client.settle();
    expect(client.sent.filter((f) => f.type === 'echo').map((f) => f.data.text)).toEqual([
      'a',
      'c',
      'd',
    ]);
    echo(client, 'e');
    await client.settle();
    expect(client.closed()).toBeUndefined();
  });

  test('no cap set, a failed read, or no cap configured at all: nothing is limited', async () => {
    for (const cap of [
      () => Promise.resolve(null),
      () => Promise.reject(new Error('config down')),
    ]) {
      const { connect } = capped(cap);
      const client = connect();
      await client.auth();
      for (let i = 0; i < 10; i += 1) echo(client, String(i));
      await client.settle();
      expect(client.sent.filter((f) => f.type === 'echo')).toHaveLength(10);
    }
    const { gateway, connect } = setup();
    gateway.register(echoEvent);
    const client = connect();
    await client.auth();
    for (let i = 0; i < 10; i += 1) echo(client, String(i));
    await client.settle();
    expect(client.sent.filter((f) => f.type === 'echo')).toHaveLength(10);
  });
});
