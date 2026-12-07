import { createMMKV } from 'react-native-mmkv';
import { clientError, errorFromResponse } from './errors';
import { createOutbox, OUTBOX_KEY, OUTBOX_MAX_AGE_MS, type OutboxItem } from './outbox';
import { createKv, type Kv } from './storage/kv';

jest.mock('./sentry', () => ({ reportError: jest.fn() }));

/**
 * The local fake that stands in for a server: it takes an item under its client id, as the
 * real ledgers do (`reactions`, `message_client_ids`), so a repeat changes nothing.
 */
const fakeServer = () => {
  const taken = new Map<string, OutboxItem>();
  const calls: string[] = [];
  let failNext: unknown[] = [];
  return {
    send: async (item: OutboxItem) => {
      calls.push(item.id);
      const failure = failNext.shift();
      if (failure !== undefined) throw failure;
      taken.set(item.id, item);
    },
    failNextWith: (...failures: unknown[]) => {
      failNext = failures;
    },
    /** What the server holds, in the order it arrived. */
    received: () => [...taken.values()].map((item) => item.payload.target),
    calls: () => calls,
  };
};

const problem = (status: number, reason: string) =>
  errorFromResponse(
    status,
    {
      type: `tag:1minitman.com,2026:problem:${reason}`,
      title: 'Title',
      status,
      instance: '/v1/thing',
      request_id: 'req_12345678',
      reason,
    },
    null,
  );

let storage: Kv;
let clock: number;
let nextId: number;
const report = jest.fn();
const onChange = jest.fn();

const make = (over: { storage?: Kv } = {}) =>
  createOutbox({
    storage: over.storage ?? storage,
    now: () => clock,
    newId: () => `00000000-0000-7000-8000-${String(nextId++).padStart(12, '0')}`,
    report,
    onChange,
  });

beforeEach(() => {
  const mmkv = createMMKV({ id: `outbox-test-${Math.random()}` });
  storage = createKv(mmkv);
  clock = Date.UTC(2026, 11, 7);
  nextId = 1;
});

describe('outbox', () => {
  it('replays queued actions in order, once (the task acceptance)', async () => {
    const server = fakeServer();
    const outbox = make();
    outbox.registerSender('test.reaction', { send: server.send, visible: true });

    outbox.enqueue('test.reaction', { target: 'a', action: 'like' });
    outbox.enqueue('test.reaction', { target: 'b', action: 'pass' });
    outbox.enqueue('test.reaction', { target: 'c', action: 'like' });

    await expect(outbox.flush()).resolves.toEqual({ sent: 3, visibleSent: 3, dropped: 0, left: 0 });
    expect(server.received()).toEqual(['a', 'b', 'c']);
    expect(server.calls()).toHaveLength(3);
    expect(outbox.pending()).toEqual([]);

    // Nothing is left to send a second time.
    await expect(outbox.flush()).resolves.toMatchObject({ sent: 0 });
    expect(server.calls()).toHaveLength(3);
  });

  it('gives each item an id of its own, which the caller gets back', () => {
    const outbox = make();
    const first = outbox.enqueue('test.reaction', { target: 'a' });
    const second = outbox.enqueue('test.reaction', { target: 'b' });
    expect(first?.id).toBeDefined();
    expect(first?.id).not.toBe(second?.id);
    expect(first).toMatchObject({
      kind: 'test.reaction',
      payload: { target: 'a' },
      queuedAt: clock,
    });
  });

  it('survives an app restart: a new outbox on the same storage sends what the old one queued', async () => {
    make().enqueue('test.reaction', { target: 'a' });

    const server = fakeServer();
    const afterRestart = make();
    afterRestart.registerSender('test.reaction', { send: server.send });
    await afterRestart.flush();

    expect(server.received()).toEqual(['a']);
  });

  it('stops at a lost connection and keeps the order; the retry repeats the same id, so the server holds it once', async () => {
    const server = fakeServer();
    const outbox = make();
    outbox.registerSender('test.reaction', { send: server.send });
    const [a, b] = [
      outbox.enqueue('test.reaction', { target: 'a' }),
      outbox.enqueue('test.reaction', { target: 'b' }),
    ];

    server.failNextWith(clientError('no_connection'));
    await expect(outbox.flush()).resolves.toEqual({ sent: 0, visibleSent: 0, dropped: 0, left: 2 });
    expect(outbox.pending().map((item) => item.id)).toEqual([a?.id, b?.id]);

    await expect(outbox.flush()).resolves.toMatchObject({ sent: 2, left: 0 });
    expect(server.calls()).toEqual([a?.id, a?.id, b?.id]);
    expect(server.received()).toEqual(['a', 'b']);
  });

  it.each([
    ['a timeout', () => clientError('timeout')],
    ['a server fault (5xx)', () => problem(503, 'dependency_unavailable')],
    ['rate limiting', () => problem(429, 'rate_limited')],
    ['an ended session', () => problem(401, 'session_expired')],
    ["a gateway's error page", () => errorFromResponse(502, '<html>Bad gateway</html>', null)],
    ['a fault in the sender itself', () => new TypeError('boom')],
  ])('keeps the item on %s', async (_name, failure) => {
    const server = fakeServer();
    const outbox = make();
    const onRejected = jest.fn();
    outbox.registerSender('test.reaction', { send: server.send, onRejected });
    outbox.enqueue('test.reaction', { target: 'a' });

    server.failNextWith(failure());
    await expect(outbox.flush()).resolves.toMatchObject({ sent: 0, dropped: 0, left: 1 });
    expect(onRejected).not.toHaveBeenCalled();
  });

  it('drops an item the server refuses for good, tells its owner, and carries on with the rest', async () => {
    const server = fakeServer();
    const outbox = make();
    const onRejected = jest.fn();
    outbox.registerSender('test.reaction', { send: server.send, onRejected });
    const refused = outbox.enqueue('test.reaction', { target: 'gone' });
    outbox.enqueue('test.reaction', { target: 'b' });

    server.failNextWith(problem(404, 'not_found'));
    await expect(outbox.flush()).resolves.toEqual({ sent: 1, visibleSent: 0, dropped: 1, left: 0 });

    expect(onRejected).toHaveBeenCalledTimes(1);
    expect(onRejected).toHaveBeenCalledWith(
      refused,
      expect.objectContaining({ reason: 'not_found' }),
    );
    expect(server.received()).toEqual(['b']);
  });

  it('drops an item older than seven days without sending it', async () => {
    const server = fakeServer();
    const outbox = make();
    outbox.registerSender('test.reaction', { send: server.send });
    outbox.enqueue('test.reaction', { target: 'old' });
    clock += OUTBOX_MAX_AGE_MS + 1;
    outbox.enqueue('test.reaction', { target: 'new' });

    await expect(outbox.flush()).resolves.toEqual({ sent: 1, visibleSent: 0, dropped: 1, left: 0 });
    expect(server.received()).toEqual(['new']);
  });

  it('drops and reports an item of a kind this build cannot send', async () => {
    const server = fakeServer();
    const outbox = make();
    outbox.registerSender('test.reaction', { send: server.send });
    outbox.enqueue('from.another.build', { target: 'x' });
    outbox.enqueue('test.reaction', { target: 'a' });

    await expect(outbox.flush()).resolves.toMatchObject({ sent: 1, dropped: 1, left: 0 });
    expect(report).toHaveBeenCalledTimes(1);
    expect(server.received()).toEqual(['a']);
  });

  it('counts only what the member did in "N reactions sent"', async () => {
    const server = fakeServer();
    const outbox = make();
    outbox.registerSender('test.reaction', { send: server.send, visible: true });
    outbox.registerSender('test.read', { send: server.send });
    outbox.enqueue('test.reaction', { target: 'a' });
    outbox.enqueue('test.read', { target: 'conversation' });

    await expect(outbox.flush()).resolves.toMatchObject({ sent: 2, visibleSent: 1 });
  });

  it('runs one flush at a time: a second call joins the first, so nothing is sent twice', async () => {
    const server = fakeServer();
    const outbox = make();
    outbox.registerSender('test.reaction', { send: server.send });
    outbox.enqueue('test.reaction', { target: 'a' });
    outbox.enqueue('test.reaction', { target: 'b' });

    const [first, second] = await Promise.all([outbox.flush(), outbox.flush()]);
    expect(first).toBe(second);
    expect(server.calls()).toHaveLength(2);
  });

  it('keeps an action queued while a flush runs, and sends it in the same run', async () => {
    const outbox = make();
    const sent: unknown[] = [];
    outbox.registerSender('test.reaction', {
      send: async (item) => {
        sent.push(item.payload.target);
        if (item.payload.target === 'a') outbox.enqueue('test.reaction', { target: 'late' });
      },
    });
    outbox.enqueue('test.reaction', { target: 'a' });

    await expect(outbox.flush()).resolves.toMatchObject({ sent: 2, left: 0 });
    expect(sent).toEqual(['a', 'late']);
  });

  it('says so when the device cannot save the action (storage full), and queues nothing', () => {
    const full: Kv = {
      ...storage,
      set: () => {
        throw new Error('disk full');
      },
    };
    const outbox = make({ storage: full });

    expect(outbox.enqueue('test.reaction', { target: 'a' })).toBeNull();
    expect(report).toHaveBeenCalledTimes(1);
    expect(outbox.pending()).toEqual([]);
  });

  it('holds nothing after it is cleared at sign-out', async () => {
    const server = fakeServer();
    const outbox = make();
    outbox.registerSender('test.reaction', { send: server.send });
    outbox.enqueue('test.reaction', { target: 'theirs' });

    outbox.clear();
    await outbox.flush();

    expect(server.calls()).toEqual([]);
    expect(storage.get(OUTBOX_KEY)).toEqual([]);
    expect(onChange).toHaveBeenLastCalledWith([]);
  });

  it('tells its listener how many wait, on every change', async () => {
    const server = fakeServer();
    const outbox = make();
    outbox.registerSender('test.reaction', { send: server.send });
    outbox.enqueue('test.reaction', { target: 'a' });
    expect(onChange).toHaveBeenLastCalledWith([expect.objectContaining({ kind: 'test.reaction' })]);
    await outbox.flush();
    expect(onChange).toHaveBeenLastCalledWith([]);
  });

  it('stops using a sender once it is removed, and leaves a newer one for the kind alone', async () => {
    const outbox = make();
    const older = { send: jest.fn(async () => {}) };
    const newer = { send: jest.fn(async () => {}) };
    const removeOlder = outbox.registerSender('test.reaction', older);
    outbox.registerSender('test.reaction', newer);
    removeOlder();
    outbox.enqueue('test.reaction', { target: 'a' });

    await outbox.flush();
    expect(newer.send).toHaveBeenCalledTimes(1);
    expect(older.send).not.toHaveBeenCalled();
  });

  it('drops a stored queue it cannot read instead of crashing', () => {
    const mmkv = createMMKV({ id: `outbox-bad-${Math.random()}` });
    mmkv.set(OUTBOX_KEY.name, JSON.stringify([{ id: 'not-a-uuid', kind: '', payload: 'text' }]));
    expect(make({ storage: createKv(mmkv) }).pending()).toEqual([]);
  });
});
