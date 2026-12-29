import {
  BACKOFF_CAP_MS,
  BACKOFF_RESET_MS,
  backoffMs,
  createSocketClient,
  HEARTBEAT_ACK_TIMEOUT_MS,
  RATE_LIMITED_WAIT_MS,
  SEND_TIMEOUT_MS,
  SocketSendError,
  socketUrl,
  type SocketLike,
  type SocketPorts,
} from './socket-client';

// P-0810's socket over a fake socket and a hand-driven clock: no network, no jest timers.

class FakeSocket implements SocketLike {
  sent: Record<string, unknown>[] = [];
  closedWith: number | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {}
  send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close(code?: number) {
    this.closedWith = code ?? 1000;
  }
  open() {
    this.onopen?.();
  }
  frame(frame: unknown) {
    this.onmessage?.({ data: typeof frame === 'string' ? frame : JSON.stringify(frame) });
  }
  ready() {
    this.frame({
      type: 'ready',
      data: { connection_id: '0190f0f0-0000-7000-8000-000000000001', heartbeat_seconds: 30 },
    });
  }
  serverClose(code: number) {
    this.onclose?.({ code });
  }
}

const flush = async () => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};

const harness = (over: Partial<SocketPorts> = {}) => {
  let now = 1_000_000;
  let nextId = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  const sockets: FakeSocket[] = [];
  const states: string[] = [];
  let token: string | null = 'access-1';
  let expiresAt: number | null = now + 15 * 60_000;
  let online = true;
  const ports: SocketPorts = {
    url: 'wss://api.example.test/v1/ws',
    connect: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
    accessToken: () => token,
    accessTokenExpiresAt: () => expiresAt,
    refresh: jest.fn(async () => {
      token = 'access-2';
      expiresAt = now + 15 * 60_000;
      return token;
    }),
    signOut: jest.fn(),
    online: () => online,
    now: () => now,
    setTimeout: (run, ms) => {
      nextId += 1;
      timers.set(nextId, { at: now + ms, run });
      return nextId as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout: (timer) => {
      if (timer !== undefined) timers.delete(timer as unknown as number);
    },
    random: () => 0.5,
    report: jest.fn(),
    onState: (state) => states.push(state),
    ...over,
  };
  const advance = async (ms: number) => {
    const end = now + ms;
    for (;;) {
      const due = [...timers.entries()]
        .filter(([, t]) => t.at <= end)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      now = due[1].at;
      due[1].run();
      await flush();
    }
    now = end;
    await flush();
  };
  const client = createSocketClient(ports);
  return {
    client,
    ports,
    sockets,
    states,
    advance,
    last: () => sockets[sockets.length - 1]!,
    setOnline: (value: boolean) => {
      online = value;
    },
    setToken: (value: string | null, expires: number | null = null) => {
      token = value;
      expiresAt = expires;
    },
    now: () => now,
  };
};

/** Starts, opens and readies a socket. */
const opened = async (h: ReturnType<typeof harness>) => {
  h.client.start();
  await flush();
  h.last().open();
  h.last().ready();
  await flush();
  return h.last();
};

test('the URL carries no token; the first frame is auth with the access token', async () => {
  const h = harness();
  h.client.start();
  await flush();
  const socket = h.last();
  expect(socket.url).toBe('wss://api.example.test/v1/ws');
  expect(socket.url).not.toContain('access-1');
  expect(h.client.state()).toBe('connecting');
  socket.open();
  expect(socket.sent).toEqual([{ type: 'auth', data: { token: 'access-1' } }]);
  expect(h.client.state()).toBe('authenticating');
  socket.ready();
  expect(h.client.state()).toBe('open');
  expect(socketUrl('https://api.example.test/', '/v1/ws')).toBe('wss://api.example.test/v1/ws');
  expect(socketUrl('http://localhost:3000', '/v1/ws')).toBe('ws://localhost:3000/v1/ws');
});

test('ready starts a heartbeat every 30 s', async () => {
  const h = harness();
  const socket = await opened(h);
  await h.advance(29_999);
  expect(socket.sent.filter((f) => f.type === 'presence.heartbeat')).toHaveLength(0);
  await h.advance(1);
  await h.advance(30_000);
  expect(socket.sent.filter((f) => f.type === 'presence.heartbeat')).toHaveLength(2);
});

test('4001 and 4002 renew the token and reconnect at once, with the new token', async () => {
  for (const code of [4001, 4002]) {
    const h = harness();
    await opened(h);
    h.last().serverClose(code);
    await flush();
    expect(h.ports.refresh).toHaveBeenCalledTimes(1);
    expect(h.sockets).toHaveLength(2);
    h.last().open();
    expect(h.last().sent[0]).toEqual({ type: 'auth', data: { token: 'access-2' } });
  }
});

test('4003 signs out and does not reconnect', async () => {
  const h = harness();
  await opened(h);
  h.last().serverClose(4003);
  await h.advance(BACKOFF_CAP_MS * 2);
  expect(h.ports.signOut).toHaveBeenCalledTimes(1);
  expect(h.client.state()).toBe('signed_out');
  expect(h.sockets).toHaveLength(1);
});

test('other closes back off with full jitter, doubling to the cap', async () => {
  expect([0, 1, 2, 5, 9].map((n) => backoffMs(n, () => 0.999))).toEqual([
    999, 1998, 3996, 29970, 29970,
  ]);
  expect(backoffMs(3, () => 0)).toBe(0);
  const h = harness();
  await opened(h);
  h.last().serverClose(4007);
  expect(h.client.state()).toBe('backoff');
  await h.advance(499); // 0.5 × 1 s
  expect(h.sockets).toHaveLength(1);
  await h.advance(1);
  expect(h.sockets).toHaveLength(2);
  h.last().serverClose(1006);
  await h.advance(999); // 0.5 × 2 s
  expect(h.sockets).toHaveLength(2);
  await h.advance(1);
  expect(h.sockets).toHaveLength(3);
});

test('a socket open for 60 s resets the backoff', async () => {
  const h = harness();
  await opened(h);
  for (let i = 0; i < 4; i += 1) {
    h.last().serverClose(1006);
    await h.advance(BACKOFF_CAP_MS);
  }
  h.last().open();
  h.last().ready();
  await h.advance(BACKOFF_RESET_MS);
  const before = h.sockets.length;
  h.last().serverClose(1006);
  await h.advance(500); // back to 0.5 × 1 s
  expect(h.sockets).toHaveLength(before + 1);
});

test('1001 reconnects at once, once; 4008 waits out retry_after_seconds', async () => {
  const h = harness();
  await opened(h);
  h.last().serverClose(1001);
  await flush();
  expect(h.sockets).toHaveLength(2);
  h.last().serverClose(1001);
  await flush();
  expect(h.sockets).toHaveLength(2); // the second goes through backoff
  await h.advance(BACKOFF_CAP_MS);
  h.last().open();
  h.last().ready();
  h.last().frame({ type: 'error', data: { code: 'rate_limited', retry_after_seconds: 90 } });
  h.last().serverClose(4008);
  await h.advance(89_999);
  const before = h.sockets.length;
  expect(h.client.state()).toBe('backoff');
  await h.advance(1);
  expect(h.sockets).toHaveLength(before + 1);
  // With no retry_after_seconds: 60 s.
  h.last().open();
  h.last().ready();
  h.last().serverClose(4008);
  await h.advance(RATE_LIMITED_WAIT_MS - 1);
  expect(h.sockets).toHaveLength(before + 1);
  await h.advance(1);
  expect(h.sockets).toHaveLength(before + 2);
});

test('a token about to expire is renewed and the socket reopened before the server closes it', async () => {
  const h = harness();
  h.setToken('access-1', 1_000_000 + 5 * 60_000);
  const first = await opened(h);
  await h.advance(5 * 60_000 - 30_000 - 1);
  expect(h.ports.refresh).not.toHaveBeenCalled();
  await h.advance(1);
  expect(h.ports.refresh).toHaveBeenCalledTimes(1);
  expect(first.closedWith).toBe(1000);
  h.last().open();
  expect(h.last().sent[0]).toEqual({ type: 'auth', data: { token: 'access-2' } });
});

test('background closes it with no reconnect; resume reopens it, then resync', async () => {
  const h = harness();
  const first = await opened(h);
  const events: string[] = [];
  h.client.bus.on('disconnected', () => events.push('disconnected'));
  h.client.bus.on('connected', () => events.push('connected'));
  h.client.bus.on('resync', () => events.push('resync'));
  h.client.pause();
  expect(first.closedWith).toBe(1000);
  expect(h.client.state()).toBe('paused');
  await h.advance(BACKOFF_CAP_MS * 3);
  expect(h.sockets).toHaveLength(1);
  h.client.resume();
  await flush();
  h.last().open();
  h.last().ready();
  expect(events).toEqual(['disconnected', 'connected', 'resync']);
});

test('a drop then reconnect fires resync; the first open does not', async () => {
  const h = harness();
  const resync = jest.fn();
  h.client.bus.on('resync', resync);
  await opened(h);
  expect(resync).not.toHaveBeenCalled();
  h.last().serverClose(1006);
  await h.advance(BACKOFF_CAP_MS);
  h.last().open();
  h.last().ready();
  expect(resync).toHaveBeenCalledTimes(1);
});

test('offline holds every attempt; back online tries at once', async () => {
  const h = harness();
  await opened(h);
  h.setOnline(false);
  h.last().serverClose(1006);
  await h.advance(BACKOFF_CAP_MS * 4);
  expect(h.sockets).toHaveLength(1);
  expect(h.client.state()).toBe('backoff');
  h.setOnline(true);
  h.client.networkChanged(true);
  await flush();
  expect(h.sockets).toHaveLength(2);
});

test('send: the echoed reply resolves, an error frame or 10 s rejects, a closed socket rejects', async () => {
  const h = harness();
  await expect(h.client.send('read.mark', {})).rejects.toBeInstanceOf(SocketSendError);
  const socket = await opened(h);
  const ok = h.client.send('message.send', { conversation_id: 'c', body: 'hi' });
  const sent = socket.sent.at(-1)!;
  expect(sent).toMatchObject({ type: 'message.send', data: { conversation_id: 'c' } });
  socket.frame({ type: 'message.new', id: sent.id, data: { message: { id: 'm1' } } });
  await expect(ok).resolves.toMatchObject({ type: 'message.new', id: sent.id });

  const refused = h.client.send('read.mark', { conversation_id: 'c' });
  socket.frame({
    type: 'error',
    id: socket.sent.at(-1)!.id,
    data: { code: 'rate_limited', retry_after_seconds: 5 },
  });
  await expect(refused).rejects.toMatchObject({ code: 'rate_limited', retryAfterSeconds: 5 });

  const silent = h.client.send('typing.start', { conversation_id: 'c' });
  void h.advance(SEND_TIMEOUT_MS);
  await expect(silent).rejects.toMatchObject({ code: 'timeout' });

  const cut = h.client.send('typing.stop', { conversation_id: 'c' });
  socket.serverClose(1006);
  await expect(cut).rejects.toMatchObject({ code: 'socket_closed' });
});

test('events reach the bus with their frame id; a bad frame is dropped and reported without its text', async () => {
  const h = harness();
  const socket = await opened(h);
  const seen = jest.fn();
  h.client.bus.on('message.new', seen);
  socket.frame({ type: 'message.new', id: 'c9', data: { message: { id: 'm2' } } });
  expect(seen).toHaveBeenCalledWith({ message: { id: 'm2' } }, 'c9');
  socket.frame('{"secret member text');
  socket.frame({ type: 'Not A Type', data: { body: 'private words' } });
  expect(h.ports.report).toHaveBeenCalledTimes(2);
  for (const [error] of jest.mocked(h.ports.report).mock.calls) {
    expect(String((error as Error).message)).not.toMatch(/secret|private/);
  }
  expect(h.client.state()).toBe('open');
});

test('stop: closed, forgotten, no reconnect; with no token nothing connects', async () => {
  const h = harness();
  const socket = await opened(h);
  h.client.stop();
  expect(socket.closedWith).toBe(1000);
  await h.advance(BACKOFF_CAP_MS * 2);
  expect(h.sockets).toHaveLength(1);
  expect(h.client.state()).toBe('idle');
  const empty = harness({ refresh: jest.fn(async () => null) });
  empty.setToken(null);
  empty.client.start();
  await flush();
  expect(empty.sockets).toHaveLength(0);
  expect(empty.client.state()).toBe('idle');
});

// #784 review: nothing is written before `ready`, not even with a socket attached.
test('send while connecting or authenticating rejects and writes nothing', async () => {
  const h = harness();
  h.client.start();
  await flush();
  const socket = h.last();
  await expect(h.client.send('read.mark', {})).rejects.toMatchObject({ code: 'socket_closed' });
  socket.open();
  expect(h.client.state()).toBe('authenticating');
  await expect(h.client.send('read.mark', {})).rejects.toMatchObject({ code: 'socket_closed' });
  expect(socket.sent).toEqual([{ type: 'auth', data: { token: 'access-1' } }]);
});

// P-1165 (TRX-939): liveness.

const beats = (socket: FakeSocket) => socket.sent.filter((f) => f.type === 'presence.heartbeat');
const answer = (socket: FakeSocket) =>
  socket.frame({ type: 'presence.heartbeat', id: beats(socket).at(-1)!.id, data: {} });

test('each heartbeat carries its own id; a server that never answers is never taken for dead', async () => {
  const h = harness();
  const socket = await opened(h);
  await h.advance(30_000 * 10);
  const sent = beats(socket);
  expect(sent).toHaveLength(10);
  expect(new Set(sent.map((f) => f.id)).size).toBe(10);
  expect(h.sockets).toHaveLength(1);
  expect(h.client.state()).toBe('open');
  expect(h.ports.report).not.toHaveBeenCalled();
});

test('once a heartbeat is answered, one left unanswered for 10 s reopens the socket, then resync', async () => {
  const h = harness();
  const resync = jest.fn();
  h.client.bus.on('resync', resync);
  const socket = await opened(h);
  await h.advance(30_000);
  answer(socket);
  await h.advance(30_000);
  answer(socket); // Answered in time: still the same socket.
  await h.advance(HEARTBEAT_ACK_TIMEOUT_MS * 2);
  expect(h.sockets).toHaveLength(1);
  await h.advance(30_000 - HEARTBEAT_ACK_TIMEOUT_MS * 2); // The next beat, never answered.
  await h.advance(HEARTBEAT_ACK_TIMEOUT_MS - 1);
  expect(h.sockets).toHaveLength(1);
  await h.advance(1);
  expect(socket.closedWith).toBe(1000);
  expect(h.sockets).toHaveLength(2);
  expect(h.ports.report).toHaveBeenCalledWith(
    new Error('realtime: the socket stopped answering; reopened'),
  );
  h.last().open();
  h.last().ready();
  expect(resync).toHaveBeenCalledTimes(1);
});

test('the answer is per socket: a new socket that never answers is not timed out', async () => {
  const h = harness();
  const first = await opened(h);
  await h.advance(30_000);
  answer(first);
  first.serverClose(1006);
  await h.advance(BACKOFF_CAP_MS);
  h.last().open();
  h.last().ready();
  await h.advance(30_000 * 4);
  expect(h.sockets).toHaveLength(2);
  expect(h.client.state()).toBe('open');
});

test('an answer to an older heartbeat, or with no id, proves nothing', async () => {
  const h = harness();
  const socket = await opened(h);
  await h.advance(30_000);
  socket.frame({ type: 'presence.heartbeat', data: {} });
  socket.frame({ type: 'presence.heartbeat', id: 'h999', data: {} });
  await h.advance(30_000 * 3);
  expect(h.sockets).toHaveLength(1); // Never armed: no real answer came.
});

test('offline drops an open socket and waits; back online connects at once, then resync', async () => {
  const h = harness();
  const resync = jest.fn();
  h.client.bus.on('resync', resync);
  const socket = await opened(h);
  h.setOnline(false);
  h.client.networkChanged(false);
  expect(socket.closedWith).toBe(1000);
  expect(h.client.state()).toBe('backoff');
  await h.advance(BACKOFF_CAP_MS * 4);
  expect(h.sockets).toHaveLength(1);
  h.setOnline(true);
  h.client.networkChanged(true);
  await flush();
  expect(h.sockets).toHaveLength(2);
  h.last().open();
  h.last().ready();
  expect(resync).toHaveBeenCalledTimes(1);
});

test('a switch of connection reopens an open or opening socket at once; idle and paused stay put', async () => {
  const h = harness();
  h.client.networkChanged(true, true);
  await flush();
  expect(h.sockets).toHaveLength(0); // Idle: nothing to check.
  const socket = await opened(h);
  h.client.networkChanged(true, true);
  await flush();
  expect(socket.closedWith).toBe(1000);
  expect(h.sockets).toHaveLength(2);
  const opening = h.last();
  h.client.networkChanged(true, true); // Still connecting: that one may be dead too.
  await flush();
  expect(opening.closedWith).toBe(1000);
  expect(h.sockets).toHaveLength(3);
  h.client.pause();
  h.client.networkChanged(true, true);
  await flush();
  expect(h.sockets).toHaveLength(3);
});

test('a send with no answer in 10 s reopens the socket', async () => {
  const h = harness();
  const socket = await opened(h);
  const silent = h.client.send('typing.start', { conversation_id: 'c' });
  void h.advance(SEND_TIMEOUT_MS);
  await expect(silent).rejects.toMatchObject({ code: 'timeout' });
  await flush();
  expect(socket.closedWith).toBe(1000);
  expect(h.sockets).toHaveLength(2);
});

test('notify: no id and no wait, so a server that never answers typing never looks dead', async () => {
  const h = harness();
  expect(h.client.notify('typing.start', { conversation_id: 'c' })).toBe(false);
  const socket = await opened(h);
  expect(h.client.notify('typing.start', { conversation_id: 'c' })).toBe(true);
  expect(socket.sent.at(-1)).toEqual({ type: 'typing.start', data: { conversation_id: 'c' } });
  await h.advance(SEND_TIMEOUT_MS * 3);
  expect(h.sockets).toHaveLength(1);
  expect(h.client.state()).toBe('open');
});
