import { createMMKV } from 'react-native-mmkv';
import { AppError, clientError, errorFromResponse } from './errors';
import { useNetworkStore } from './network';
import {
  createOutbox,
  OUTBOX_RATE_LIMIT_WAIT_MS,
  OUTBOX_KEY,
  OUTBOX_MAX_AGE_MS,
  OUTBOX_MAX_FAULTS,
  OUTBOX_MAX_ITEMS,
  OUTBOX_RETRY_LATER_MS,
  outbox as appOutbox,
  useOutboxStore,
  type OutboxItem,
} from './outbox';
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

/** An outbox whose member is known (`usr_test`), as it is once MOD-03 has said who signed in. */
const make = (over: { storage?: Kv; member?: string | null } = {}) => {
  const outbox = createOutbox({
    storage: over.storage ?? storage,
    now: () => clock,
    newId: () => `00000000-0000-7000-8000-${String(nextId++).padStart(12, '0')}`,
    report,
    onChange,
  });
  outbox.setMember(over.member === undefined ? 'usr_test' : over.member);
  return outbox;
};

/** Lets a send that nobody awaits run to its end. */
const settle = async () => {
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
};

beforeEach(() => {
  report.mockClear();
  onChange.mockClear();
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

    await expect(outbox.flush()).resolves.toEqual({
      sent: 3,
      visibleSent: 3,
      dropped: 0,
      left: 0,
      retryAt: null,
    });
    expect(server.received()).toEqual(['a', 'b', 'c']);
    expect(server.calls()).toHaveLength(3);
    expect(outbox.pending()).toEqual([]);

    // Nothing is left to send a second time.
    await expect(outbox.flush()).resolves.toMatchObject({ sent: 0 });
    expect(server.calls()).toHaveLength(3);
  });

  it('discards one item unsent when the member deletes it; the rest still go (P-0883)', async () => {
    const server = fakeServer();
    const outbox = make();
    const first = outbox.enqueue('test.reaction', { target: 'a', action: 'like' });
    outbox.enqueue('test.reaction', { target: 'b', action: 'pass' });
    onChange.mockClear();
    expect(outbox.discard(first!.id)).toBe(true);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(outbox.discard(first!.id)).toBe(false);
    outbox.registerSender('test.reaction', { send: server.send });
    await outbox.flush();
    expect(server.received()).toEqual(['b']);
  });

  it('a sender that was replaced cannot remove the one that replaced it', async () => {
    const old = fakeServer();
    const current = fakeServer();
    const outbox = make();
    const removeOld = outbox.registerSender('test.reaction', { send: old.send });
    const removeCurrent = outbox.registerSender('test.reaction', { send: current.send });

    // The first registration is undone after a newer one took over the kind.
    removeOld();
    outbox.enqueue('test.reaction', { target: 'a', action: 'like' });
    await expect(outbox.flush()).resolves.toMatchObject({ sent: 1, left: 0 });
    expect(current.received()).toEqual(['a']);
    expect(old.calls()).toEqual([]);

    // With the current one removed too, the kind has no sender: its item waits for one.
    removeCurrent();
    outbox.enqueue('test.reaction', { target: 'b', action: 'like' });
    await expect(outbox.flush()).resolves.toMatchObject({
      sent: 0,
      dropped: 0,
      left: 1,
      retryAt: null,
    });
    expect(current.calls()).toHaveLength(1);
    expect(report).not.toHaveBeenCalled();
  });

  it('works without being told whom to tell about changes', async () => {
    const server = fakeServer();
    const outbox = createOutbox({ storage, now: () => clock });
    outbox.setMember('usr_test');
    outbox.registerSender('test.reaction', { send: server.send });

    const item = outbox.enqueue('test.reaction', { target: 'a', action: 'like' });
    expect(item?.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
    await expect(outbox.flush()).resolves.toMatchObject({ sent: 1, left: 0 });
  });

  it('keeps the id it is given, so a replay carries the client id already tried (P-0676)', async () => {
    const outbox = make();
    const tried = '0190f0f0-0000-7000-8000-0000000000f1';
    expect(outbox.enqueue('test.reaction', { target: 'a' }, tried)?.id).toBe(tried);
    const sent: string[] = [];
    outbox.registerSender('test.reaction', { send: async (item) => void sent.push(item.id) });
    await outbox.flush();
    expect(sent).toEqual([tried]);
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
    await expect(outbox.flush()).resolves.toEqual({
      sent: 0,
      visibleSent: 0,
      dropped: 0,
      left: 2,
      retryAt: null,
    });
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
    const onDropped = jest.fn();
    outbox.registerSender('test.reaction', { send: server.send, onDropped });
    outbox.enqueue('test.reaction', { target: 'a' });

    server.failNextWith(failure());
    await expect(outbox.flush()).resolves.toMatchObject({ sent: 0, dropped: 0, left: 1 });
    expect(onDropped).not.toHaveBeenCalled();
  });

  describe('a rate-limited item (P-1013, TRX-789)', () => {
    const limited = (seconds: number | null) =>
      errorFromResponse(
        429,
        {
          type: 'tag:1minitman.com,2026:problem:rate_limited',
          title: 'Title',
          status: 429,
          instance: '/v1/thing',
          request_id: 'req_12345678',
          reason: 'rate_limited',
          ...(seconds === null ? {} : { retry_after_seconds: seconds }),
        },
        null,
      );

    it('waits its Retry-After while the other kinds go on, and says when to send again', async () => {
      const support = fakeServer();
      const reactions = fakeServer();
      const outbox = make();
      outbox.registerSender('test.support', { send: support.send });
      outbox.registerSender('test.reaction', { send: reactions.send });
      const first = outbox.enqueue('test.support', { target: 'hello' });
      const behind = outbox.enqueue('test.support', { target: 'again' });
      outbox.enqueue('test.reaction', { target: 'a' });

      support.failNextWith(limited(20));
      await expect(outbox.flush()).resolves.toEqual({
        sent: 1,
        visibleSent: 0,
        dropped: 0,
        left: 2,
        retryAt: clock + 20_000,
      });
      // The reaction behind it went; the second support message kept its place behind the first.
      expect(reactions.received()).toEqual(['a']);
      expect(support.calls()).toEqual([first?.id]);
      expect(outbox.pending().map((item) => item.id)).toEqual([first?.id, behind?.id]);
      expect(outbox.pending()[0]?.notBefore).toBe(clock + 20_000);

      // Before the time nothing of that kind is tried; after it, both go in order.
      clock += 19_000;
      await expect(outbox.flush()).resolves.toMatchObject({ sent: 0, left: 2 });
      expect(support.calls()).toEqual([first?.id]);
      clock += 1_000;
      await expect(outbox.flush()).resolves.toMatchObject({ sent: 2, left: 0, retryAt: null });
      expect(support.received()).toEqual(['hello', 'again']);
    });

    it('waits OUTBOX_RATE_LIMIT_WAIT_MS when the answer names no time, and the wait survives a restart', async () => {
      const server = fakeServer();
      const outbox = make();
      outbox.registerSender('test.support', { send: server.send });
      outbox.enqueue('test.support', { target: 'hello' });
      server.failNextWith(limited(null));
      await expect(outbox.flush()).resolves.toMatchObject({
        left: 1,
        retryAt: clock + OUTBOX_RATE_LIMIT_WAIT_MS,
      });
      const after = make();
      after.registerSender('test.support', { send: server.send });
      await expect(after.flush()).resolves.toMatchObject({ sent: 0, left: 1 });
      clock += OUTBOX_RATE_LIMIT_WAIT_MS;
      await expect(after.flush()).resolves.toMatchObject({ sent: 1, left: 0 });
    });
  });

  describe('one refused item never holds up the run (P-1166, TRX-940)', () => {
    /** Two kinds queued: the first item of `test.support` gets `failure`, the rest go. */
    const queued = (failure: unknown) => {
      const support = fakeServer();
      const reactions = fakeServer();
      const outbox = make();
      const onDropped = jest.fn();
      outbox.registerSender('test.support', { send: support.send, onDropped });
      outbox.registerSender('test.reaction', { send: reactions.send });
      const first = outbox.enqueue('test.support', { target: 'first' });
      const behind = outbox.enqueue('test.support', { target: 'behind' });
      outbox.enqueue('test.reaction', { target: 'a' });
      support.failNextWith(failure);
      return { support, reactions, outbox, onDropped, first, behind };
    };

    it.each([
      ['412 precondition_failed', 412, 'precondition_failed'],
      ['409 deletion_state', 409, 'deletion_state'],
      ['409 illegal_state', 409, 'illegal_state'],
      ['422 version_not_current', 422, 'version_not_current'],
    ])(
      'a %s (the state changed) drops that item as refused, tells its owner, and the rest go',
      async (_n, status, reason) => {
        const { support, reactions, outbox, onDropped, first } = queued(problem(status, reason));
        await expect(outbox.flush()).resolves.toEqual({
          sent: 2,
          visibleSent: 0,
          dropped: 1,
          left: 0,
          retryAt: null,
        });
        expect(onDropped).toHaveBeenCalledWith(
          first,
          'refused',
          expect.objectContaining({ reason }),
        );
        expect(support.received()).toEqual(['behind']);
        expect(reactions.received()).toEqual(['a']);
      },
    );

    it('a 423 locked waits until its time; only its kind waits, the other kinds go', async () => {
      const until = new Date(clock + 90_000).toISOString();
      const locked = errorFromResponse(
        423,
        {
          type: 'tag:1minitman.com,2026:problem:locked',
          title: 'Title',
          status: 423,
          instance: '/v1/thing',
          request_id: 'req_12345678',
          reason: 'locked',
          until,
        },
        null,
      );
      const { support, reactions, outbox, first, behind } = queued(locked);
      await expect(outbox.flush()).resolves.toEqual({
        sent: 1,
        visibleSent: 0,
        dropped: 0,
        left: 2,
        retryAt: clock + 90_000,
      });
      expect(reactions.received()).toEqual(['a']);
      expect(outbox.pending().map((item) => item.id)).toEqual([first?.id, behind?.id]);
      clock += 90_000;
      await expect(outbox.flush()).resolves.toMatchObject({ sent: 2, left: 0 });
      expect(support.received()).toEqual(['first', 'behind']);
    });

    it('a 409 cooldown with no time waits OUTBOX_RATE_LIMIT_WAIT_MS, for its kind only', async () => {
      const { reactions, outbox } = queued(problem(409, 'cooldown'));
      await expect(outbox.flush()).resolves.toMatchObject({
        sent: 1,
        left: 2,
        retryAt: clock + OUTBOX_RATE_LIMIT_WAIT_MS,
      });
      expect(reactions.received()).toEqual(['a']);
    });

    it('a 409 idempotency_in_progress retries that item later, not counted (P-1168), and the rest go', async () => {
      const { support, reactions, outbox, onDropped, first } = queued(
        problem(409, 'idempotency_in_progress'),
      );
      await expect(outbox.flush()).resolves.toEqual({
        sent: 1,
        visibleSent: 0,
        dropped: 0,
        left: 2,
        retryAt: clock + OUTBOX_RETRY_LATER_MS,
      });
      expect(reactions.received()).toEqual(['a']);
      expect(outbox.pending()[0]).toMatchObject({ id: first?.id, faults: 0 });
      // Before its time nothing of that kind is tried; then the same id goes again, and lands once.
      await expect(outbox.flush()).resolves.toMatchObject({ sent: 0, left: 2 });
      clock += OUTBOX_RETRY_LATER_MS;
      await expect(outbox.flush()).resolves.toMatchObject({ sent: 2, left: 0 });
      expect(support.calls()).toEqual([first?.id, first?.id, expect.any(String)]);
      expect(support.received()).toEqual(['first', 'behind']);
      expect(onDropped).not.toHaveBeenCalled();
    });

    it('"try again soon" is never forever: the item is dropped as faulty at OUTBOX_MAX_FAULTS', async () => {
      const { support, outbox, onDropped, first } = queued(problem(409, 'media_not_ready'));
      for (let i = 1; i < OUTBOX_MAX_FAULTS; i += 1) {
        await outbox.flush();
        clock += OUTBOX_RETRY_LATER_MS;
        support.failNextWith(problem(409, 'media_not_ready'));
      }
      await expect(outbox.flush()).resolves.toMatchObject({ dropped: 1, left: 0 });
      expect(onDropped).toHaveBeenCalledWith(
        expect.objectContaining({ id: first?.id, faults: OUTBOX_MAX_FAULTS - 1 }),
        'faulty',
        expect.objectContaining({ reason: 'media_not_ready' }),
      );
      expect(support.received()).toEqual(['behind']);
    });

    it('P-1168: idempotency_in_progress is never dropped as faulty; the same id lands once it is done', async () => {
      const { support, outbox, onDropped, first } = queued(problem(409, 'idempotency_in_progress'));
      for (let i = 1; i <= OUTBOX_MAX_FAULTS + 1; i += 1) {
        await expect(outbox.flush()).resolves.toMatchObject({ dropped: 0 });
        clock += OUTBOX_RETRY_LATER_MS;
        support.failNextWith(problem(409, 'idempotency_in_progress'));
      }
      expect(outbox.pending()[0]).toMatchObject({ id: first?.id, faults: 0 });
      support.failNextWith();
      await expect(outbox.flush()).resolves.toMatchObject({ dropped: 0, left: 0 });
      expect(onDropped).not.toHaveBeenCalled();
      // Its kind waited behind it, so the order is kept.
      expect(support.received()).toEqual(['first', 'behind']);
      expect(support.calls().filter((id) => id === first?.id)).toHaveLength(OUTBOX_MAX_FAULTS + 2);
    });

    it.each([
      ['a 401 after the client renewed the token', () => problem(401, 'unauthenticated')],
      ['a 403 reauth_required', () => problem(403, 'reauth_required')],
      [
        'the client\'s own "no session left" (never sent)',
        () =>
          new AppError({
            reason: 'session_expired',
            status: 401,
            requestId: null,
            retry: 'never',
            fields: [],
            upsell: null,
            until: null,
            retryAfterSeconds: null,
          }),
      ],
    ])(
      '%s keeps every item, uncounted and unreported as refused, for the next session',
      async (_n, failure) => {
        const { support, reactions, outbox, onDropped, first } = queued(failure());
        await expect(outbox.flush()).resolves.toEqual({
          sent: 0,
          visibleSent: 0,
          dropped: 0,
          left: 3,
          retryAt: null,
        });
        expect(onDropped).not.toHaveBeenCalled();
        expect(outbox.pending()[0]).toMatchObject({ id: first?.id, faults: 0 });
        // A new token: the next run sends them all, in order.
        await expect(outbox.flush()).resolves.toMatchObject({ sent: 3, left: 0 });
        expect(support.received()).toEqual(['first', 'behind']);
        expect(reactions.received()).toEqual(['a']);
      },
    );
  });

  it('drops an item the server refuses for good, tells its owner, and carries on with the rest', async () => {
    const server = fakeServer();
    const outbox = make();
    const onDropped = jest.fn();
    outbox.registerSender('test.reaction', { send: server.send, onDropped });
    const refused = outbox.enqueue('test.reaction', { target: 'gone' });
    outbox.enqueue('test.reaction', { target: 'b' });

    server.failNextWith(problem(404, 'not_found'));
    await expect(outbox.flush()).resolves.toEqual({
      sent: 1,
      visibleSent: 0,
      dropped: 1,
      left: 0,
      retryAt: null,
    });

    expect(onDropped).toHaveBeenCalledTimes(1);
    expect(onDropped).toHaveBeenCalledWith(
      refused,
      'refused',
      expect.objectContaining({ reason: 'not_found' }),
    );
    expect(server.received()).toEqual(['b']);
  });

  it('drops an item older than seven days without sending it, and tells its owner', async () => {
    const server = fakeServer();
    const outbox = make();
    const onDropped = jest.fn();
    outbox.registerSender('test.reaction', { send: server.send, onDropped });
    const old = outbox.enqueue('test.reaction', { target: 'old' });
    clock += OUTBOX_MAX_AGE_MS + 1;
    outbox.enqueue('test.reaction', { target: 'new' });

    await expect(outbox.flush()).resolves.toEqual({
      sent: 1,
      visibleSent: 0,
      dropped: 1,
      left: 0,
      retryAt: null,
    });
    expect(server.received()).toEqual(['new']);
    expect(onDropped).toHaveBeenCalledWith(old, 'expired', null);
  });

  it('drops an item that keeps failing for a reason of its own, so the rest is not held up for days', async () => {
    const outbox = make();
    const onDropped = jest.fn();
    const sent: unknown[] = [];
    outbox.registerSender('test.reaction', {
      send: async (item) => {
        if (item.payload.target === 'broken') throw new TypeError('boom');
        sent.push(item.payload.target);
      },
      onDropped,
    });
    const broken = outbox.enqueue('test.reaction', { target: 'broken' });
    outbox.enqueue('test.reaction', { target: 'b' });

    for (let run = 1; run < OUTBOX_MAX_FAULTS; run += 1) {
      await expect(outbox.flush()).resolves.toMatchObject({
        sent: 0,
        dropped: 0,
        left: 2,
        retryAt: null,
      });
      expect(outbox.pending()[0]).toMatchObject({ id: broken?.id, faults: run });
    }
    await expect(outbox.flush()).resolves.toEqual({
      sent: 1,
      visibleSent: 0,
      dropped: 1,
      left: 0,
      retryAt: null,
    });

    expect(sent).toEqual(['b']);
    expect(onDropped).toHaveBeenCalledWith(
      expect.objectContaining({ id: broken?.id }),
      'faulty',
      expect.objectContaining({ reason: 'bad_response' }),
    );
    expect(report).toHaveBeenCalledTimes(OUTBOX_MAX_FAULTS);
  });

  it('never counts a lost connection or a busy server against the item', async () => {
    const server = fakeServer();
    const outbox = make();
    outbox.registerSender('test.reaction', { send: server.send });
    outbox.enqueue('test.reaction', { target: 'a' });

    for (let run = 0; run < OUTBOX_MAX_FAULTS + 2; run += 1) {
      server.failNextWith(
        run % 2 === 0 ? clientError('no_connection') : problem(503, 'dependency_unavailable'),
      );
      await outbox.flush();
    }
    expect(outbox.pending()[0]).toMatchObject({ faults: 0 });
    await expect(outbox.flush()).resolves.toMatchObject({ sent: 1 });
  });

  it("never sends one member's actions under another member's session", async () => {
    const server = fakeServer();
    const onDropped = jest.fn();
    const first = make({ member: 'usr_first' });
    first.enqueue('test.reaction', { target: 'theirs' });
    expect(first.pending()[0]).toMatchObject({ member: 'usr_first' });

    // The app was closed without a finished sign-out; someone else signs in on the same install.
    const second = make({ member: null });
    second.registerSender('test.reaction', { send: server.send, onDropped });
    second.setMember('usr_second');
    expect(second.pending()).toEqual([]);
    second.enqueue('test.reaction', { target: 'mine' });
    await second.flush();

    expect(server.received()).toEqual(['mine']);
    expect(onDropped).not.toHaveBeenCalled();
  });

  it("drops another member's item at send time too, if it got past setMember", async () => {
    const server = fakeServer();
    const outbox = make({ member: 'usr_second' });
    outbox.registerSender('test.reaction', { send: server.send });
    const theirs: OutboxItem = {
      id: '00000000-0000-7000-8000-00000000abcd',
      kind: 'test.reaction',
      payload: { target: 'theirs' },
      queuedAt: clock,
      member: 'usr_first',
      faults: 0,
    };
    storage.set(OUTBOX_KEY, [theirs]);

    await expect(outbox.flush()).resolves.toEqual({
      sent: 0,
      visibleSent: 0,
      dropped: 1,
      left: 0,
      retryAt: null,
    });
    expect(server.calls()).toEqual([]);
  });

  it('after a restart, a run before anyone says who is signed in sends nothing and drops nothing', async () => {
    const server = fakeServer();
    const onDropped = jest.fn();
    const before = make({ member: 'usr_first' });
    before.enqueue('test.reaction', { target: 'a' });
    before.enqueue('test.reaction', { target: 'b' });

    // A new launch: the watcher sends at start, before the session is restored.
    const after = make({ member: null });
    after.registerSender('test.reaction', { send: server.send, onDropped });
    await expect(after.flush()).resolves.toEqual({
      sent: 0,
      visibleSent: 0,
      dropped: 0,
      left: 2,
      retryAt: null,
    });
    expect(server.calls()).toEqual([]);
    expect(onDropped).not.toHaveBeenCalled();
    expect(after.pending()).toHaveLength(2);

    // The session is restored for the same member: the queue goes out, in order.
    after.setMember('usr_first');
    await expect(after.flush()).resolves.toMatchObject({ sent: 2, left: 0 });
    expect(server.received()).toEqual(['a', 'b']);
  });

  it('keeps the queue when told that nobody is known to be signed in', () => {
    const outbox = make({ member: 'usr_first' });
    outbox.enqueue('test.reaction', { target: 'a' });
    outbox.setMember(null);
    expect(outbox.pending()).toHaveLength(1);
  });

  it('queues nothing while nobody is known to be signed in, and says so to the caller', () => {
    const outbox = make({ member: null });
    expect(outbox.enqueue('test.reaction', { target: 'a' })).toBeNull();
    expect(outbox.pending()).toEqual([]);
  });

  it('forgets who was signed in when it is cleared at sign-out', () => {
    const outbox = make({ member: 'usr_first' });
    outbox.clear();
    expect(outbox.enqueue('test.reaction', { target: 'a' })).toBeNull();
  });

  it("never counts a gateway's error page (a 5xx with no problem document) against the item", async () => {
    const outbox = make();
    const onDropped = jest.fn();
    const send = jest.fn<Promise<void>, [OutboxItem]>(() =>
      Promise.reject(errorFromResponse(502, '<html>Bad gateway</html>', null)),
    );
    outbox.registerSender('test.reaction', { send, onDropped });
    outbox.enqueue('test.reaction', { target: 'a' });

    for (let run = 0; run < OUTBOX_MAX_FAULTS + 2; run += 1) {
      await expect(outbox.flush()).resolves.toMatchObject({
        sent: 0,
        dropped: 0,
        left: 1,
        retryAt: null,
      });
    }
    expect(outbox.pending()[0]).toMatchObject({ faults: 0 });
    expect(onDropped).not.toHaveBeenCalled();

    send.mockResolvedValue();
    await expect(outbox.flush()).resolves.toMatchObject({ sent: 1, left: 0 });
  });

  it('counts an unreadable answer that is not a server fault (a 4xx with no problem document)', async () => {
    const outbox = make();
    const onDropped = jest.fn();
    outbox.registerSender('test.reaction', {
      send: () => Promise.reject(errorFromResponse(400, '<html>Bad request</html>', null)),
      onDropped,
    });
    outbox.enqueue('test.reaction', { target: 'a' });

    for (let run = 1; run < OUTBOX_MAX_FAULTS; run += 1) await outbox.flush();
    await expect(outbox.flush()).resolves.toMatchObject({ dropped: 1, left: 0, retryAt: null });
    expect(onDropped).toHaveBeenCalledWith(expect.anything(), 'faulty', expect.anything());
  });

  it('queues nothing more once it is full, and says so to the caller', () => {
    const outbox = make();
    for (let count = 0; count < OUTBOX_MAX_ITEMS; count += 1) {
      expect(outbox.enqueue('test.reaction', { target: String(count) })).not.toBeNull();
    }
    expect(outbox.enqueue('test.reaction', { target: 'one too many' })).toBeNull();
    expect(outbox.pending()).toHaveLength(OUTBOX_MAX_ITEMS);
  });

  // GAP-MOD00-77: the app starts sending before every module has registered its sender.
  it('keeps an item whose kind has no sender yet, and sends it once the sender registers', async () => {
    const server = fakeServer();
    const outbox = make();
    const queued = outbox.enqueue('test.reaction', { target: 'a' });

    // The first send after a restart runs before the owning module has registered.
    await expect(outbox.flush()).resolves.toEqual({
      sent: 0,
      visibleSent: 0,
      dropped: 0,
      left: 1,
      retryAt: null,
    });
    await expect(outbox.flush()).resolves.toMatchObject({ dropped: 0, left: 1, retryAt: null });
    expect(outbox.pending()).toEqual([queued]);
    expect(report).not.toHaveBeenCalled();

    outbox.registerSender('test.reaction', { send: server.send });
    await expect(outbox.flush()).resolves.toMatchObject({
      sent: 1,
      dropped: 0,
      left: 0,
      retryAt: null,
    });
    expect(server.received()).toEqual(['a']);
    expect(server.calls()).toEqual([queued?.id]);
  });

  it('holds everything behind an item with no sender, so the order is kept', async () => {
    const server = fakeServer();
    const outbox = make();
    outbox.registerSender('test.reaction', { send: server.send });
    outbox.enqueue('test.reaction', { target: 'a' });
    outbox.enqueue('test.late', { target: 'b' });
    outbox.enqueue('test.reaction', { target: 'c' });

    // 'a' goes; 'b' has no sender, so 'c' waits behind it instead of overtaking.
    await expect(outbox.flush()).resolves.toMatchObject({
      sent: 1,
      dropped: 0,
      left: 2,
      retryAt: null,
    });
    expect(server.received()).toEqual(['a']);

    outbox.registerSender('test.late', { send: server.send });
    await expect(outbox.flush()).resolves.toMatchObject({
      sent: 2,
      dropped: 0,
      left: 0,
      retryAt: null,
    });
    expect(server.received()).toEqual(['a', 'b', 'c']);
  });

  it('a kind this build never learns leaves by the age limit, reported, and frees the queue', async () => {
    const server = fakeServer();
    const outbox = make();
    outbox.registerSender('test.reaction', { send: server.send });
    outbox.enqueue('from.another.build', { target: 'x' });
    clock += OUTBOX_MAX_AGE_MS - 1;
    outbox.enqueue('test.reaction', { target: 'a' });

    // Not yet seven days old: still waiting, and holding 'a'.
    await expect(outbox.flush()).resolves.toMatchObject({
      sent: 0,
      dropped: 0,
      left: 2,
      retryAt: null,
    });
    expect(report).not.toHaveBeenCalled();

    clock += 2;
    await expect(outbox.flush()).resolves.toMatchObject({
      sent: 1,
      dropped: 1,
      left: 0,
      retryAt: null,
    });
    expect(server.received()).toEqual(['a']);
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Outbox item of kind "from.another.build" expired with no sender',
      }),
    );
  });

  // GAP-MOD00-79 (1): registering a sender sends that kind's held items; nothing else asks.
  it('sends the held items of a kind as soon as its sender registers, with no flush call', async () => {
    const server = fakeServer();
    const outbox = make();
    outbox.registerSender('test.reaction', { send: server.send });
    outbox.enqueue('test.late', { target: 'a' });
    outbox.enqueue('test.reaction', { target: 'b' });
    await expect(outbox.flush()).resolves.toMatchObject({ sent: 0, left: 2 });

    outbox.registerSender('test.late', { send: server.send });
    await settle();

    // The held item went, and so did what waited behind it, in order.
    expect(server.received()).toEqual(['a', 'b']);
    expect(server.calls()).toHaveLength(2);
    expect(outbox.pending()).toEqual([]);
    expect(report).not.toHaveBeenCalled();
  });

  it('starts no send when a sender registers for a kind with nothing held', async () => {
    const server = fakeServer();
    const outbox = make();
    outbox.registerSender('test.reaction', { send: server.send });
    outbox.enqueue('test.reaction', { target: 'a' });

    outbox.registerSender('test.other', { send: server.send });
    await settle();

    expect(server.calls()).toEqual([]);
    expect(outbox.pending()).toHaveLength(1);
  });

  it('sends the held items when the sender registers in the same moment a send stopped at them', async () => {
    const server = fakeServer();
    const outbox = make();
    outbox.enqueue('test.late', { target: 'a' });

    // The send has stopped at the held item but is not over yet; joining it would send nothing.
    const stopped = outbox.flush();
    outbox.registerSender('test.late', { send: server.send });
    await expect(stopped).resolves.toMatchObject({ sent: 0, left: 1 });
    await settle();

    expect(server.received()).toEqual(['a']);
    expect(server.calls()).toHaveLength(1);
    expect(outbox.pending()).toEqual([]);
  });

  it('a sender that registers while a send runs still gets its held items sent, once each', async () => {
    let release = () => {};
    const sent: unknown[] = [];
    const outbox = make();
    outbox.registerSender('test.reaction', {
      send: (item) =>
        new Promise<void>((resolve) => {
          release = () => {
            sent.push(item.payload.target);
            resolve();
          };
        }),
    });
    outbox.enqueue('test.reaction', { target: 'a' });
    outbox.enqueue('test.late', { target: 'b' });

    const first = outbox.flush();
    await settle();
    outbox.registerSender('test.late', {
      send: async (item) => {
        sent.push(item.payload.target);
      },
    });
    release();
    await first;
    await settle();

    expect(sent).toEqual(['a', 'b']);
    expect(outbox.pending()).toEqual([]);
    expect(report).not.toHaveBeenCalled();
  });

  it('reports, and does not throw, when the storage fails as a sender registers', () => {
    const outbox = make();
    // The test's clock, as every outbox here: wall time must never decide what has expired.
    const broken = createOutbox({
      now: () => clock,
      storage: {
        ...storage,
        get: () => {
          throw new Error('storage gone');
        },
      },
      report,
    });

    expect(() => broken.registerSender('test.reaction', { send: async () => {} })).not.toThrow();
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ message: 'storage gone' }));
    expect(outbox.pending()).toEqual([]);
  });

  it('reports a send it started itself that fails in the storage, since nobody else awaits it', async () => {
    const outbox = make();
    outbox.enqueue('test.late', { target: 'a' });
    let reads = Number.NEGATIVE_INFINITY;
    // The test's clock: on the wall clock the item queued at the test's date expires after seven
    // days, and the expiry is reported instead of the storage failure (P-0492).
    const failing = createOutbox({
      now: () => clock,
      storage: {
        ...storage,
        // The read at registration works; the read the send starts with does not.
        get: ((key: Parameters<Kv['get']>[0]) => {
          reads += 1;
          if (reads > 1) throw new Error('storage gone');
          return storage.get(key);
        }) as Kv['get'],
      },
      report,
    });
    failing.setMember('usr_test');
    // The send that follows the member becoming known finds the item held, and ends.
    await settle();
    reads = 0;

    failing.registerSender('test.late', { send: async () => {} });
    await settle();

    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ message: 'storage gone' }));
  });

  // GAP-MOD00-80: the outbox keeps the one record of what it sent, and tells of every run.
  it('counts every visible item it sent, whoever started the send', async () => {
    const server = fakeServer();
    const outbox = make();
    outbox.registerSender('test.reaction', { send: server.send, visible: true });
    outbox.registerSender('test.read', { send: server.send });
    expect(outbox.visibleSent()).toBe(0);

    outbox.enqueue('test.reaction', { target: 'a' });
    outbox.enqueue('test.read', { target: 'b' });
    await outbox.flush();
    // The read is not something the member is told about.
    expect(outbox.visibleSent()).toBe(1);

    // A send the outbox starts by itself counts the same way.
    outbox.enqueue('test.late', { target: 'c' });
    outbox.enqueue('test.late', { target: 'd' });
    outbox.registerSender('test.late', { send: server.send, visible: true });
    await settle();
    expect(outbox.visibleSent()).toBe(3);
  });

  it('tells its run listeners the result of every run, and which ones it started by itself', async () => {
    const server = fakeServer();
    const onRun = jest.fn();
    const outbox = make();
    const stopListening = outbox.onRun(onRun);
    outbox.registerSender('test.reaction', { send: server.send, visible: true });

    outbox.enqueue('test.reaction', { target: 'a' });
    await outbox.flush();
    expect(onRun).toHaveBeenCalledTimes(1);
    expect(onRun).toHaveBeenLastCalledWith(
      { sent: 1, visibleSent: 1, dropped: 0, left: 0, retryAt: null },
      false,
    );

    outbox.enqueue('test.late', { target: 'b' });
    outbox.registerSender('test.late', { send: server.send });
    await settle();
    expect(onRun).toHaveBeenCalledTimes(2);
    expect(onRun).toHaveBeenLastCalledWith(
      { sent: 1, visibleSent: 0, dropped: 0, left: 0, retryAt: null },
      true,
    );

    stopListening();
    await outbox.flush();
    expect(onRun).toHaveBeenCalledTimes(2);
  });

  it('a send asked for from inside a run joins that run: nothing is sent twice', async () => {
    const server = fakeServer();
    const outbox = make();
    const asked: Promise<unknown>[] = [];
    outbox.registerSender('test.reaction', {
      send: server.send,
      // Its owner reacts to the drop by asking for a send, while the run is in its first step.
      onDropped: () => asked.push(outbox.flush()),
    });
    outbox.enqueue('test.reaction', { target: 'old' });
    clock += OUTBOX_MAX_AGE_MS + 1;
    outbox.enqueue('test.reaction', { target: 'a' });

    const run = outbox.flush();
    await expect(run).resolves.toMatchObject({ sent: 1, dropped: 1, left: 0, retryAt: null });
    await settle();

    expect(asked).toHaveLength(1);
    await expect(asked[0]).resolves.toMatchObject({ sent: 1, dropped: 1, left: 0, retryAt: null });
    expect(server.calls()).toHaveLength(1);
    expect(server.received()).toEqual(['a']);
  });

  it('gives a caller the result of its own run when a listener starts the next one at once', async () => {
    const server = fakeServer();
    const outbox = make();
    outbox.enqueue('test.late', { target: 'a' });
    let next: Promise<unknown> | undefined;
    const stopListening = outbox.onRun(() => {
      // The first run found the item held and ended without waiting; the listener registers
      // the sender and asks for another send in the same step.
      stopListening();
      outbox.registerSender('test.late', { send: server.send });
      next = outbox.flush();
    });

    await expect(outbox.flush()).resolves.toMatchObject({ sent: 0, left: 1 });
    await expect(next).resolves.toMatchObject({ sent: 1, left: 0 });
    expect(server.calls()).toHaveLength(1);
  });

  it('a run listener that throws is reported, and the run still succeeds for everyone else', async () => {
    const server = fakeServer();
    const later = jest.fn();
    const outbox = make();
    outbox.onRun(() => {
      throw new Error('listener broke');
    });
    outbox.onRun(later);
    outbox.registerSender('test.reaction', { send: server.send });
    outbox.enqueue('test.reaction', { target: 'a' });

    await expect(outbox.flush()).resolves.toMatchObject({ sent: 1, left: 0 });
    expect(later).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ message: 'listener broke' }));
  });

  it('starts no send by itself while the phone is known to be offline', async () => {
    const server = fakeServer();
    let online = false;
    const outbox = createOutbox({ storage, now: () => clock, report, online: () => online });
    outbox.setMember('usr_test');
    outbox.enqueue('test.late', { target: 'a' });

    outbox.registerSender('test.late', { send: server.send });
    await settle();
    expect(server.calls()).toEqual([]);

    // A send someone asks for is theirs to judge: it is not held back.
    online = true;
    await expect(outbox.flush()).resolves.toMatchObject({ sent: 1, left: 0 });
  });

  it('sends what is queued when the member becomes known, so the order of token and member does not matter', async () => {
    const server = fakeServer();
    make().enqueue('test.reaction', { target: 'a' });

    // After a restart: the sender registers and a send is tried before anyone says who is signed in.
    const outbox = make({ member: null });
    outbox.registerSender('test.reaction', { send: server.send });
    await expect(outbox.flush()).resolves.toMatchObject({ sent: 0, left: 1 });

    outbox.setMember('usr_test');
    await settle();
    expect(server.received()).toEqual(['a']);
    expect(report).not.toHaveBeenCalled();
  });

  it('starts no send when the member becomes known with nothing of theirs queued, or while offline', async () => {
    const onRun = jest.fn();
    let online = true;
    const outbox = createOutbox({ storage, now: () => clock, report, online: () => online });
    outbox.onRun(onRun);
    outbox.setMember('usr_test');
    await settle();
    expect(onRun).not.toHaveBeenCalled();

    outbox.registerSender('test.reaction', { send: async () => {} });
    outbox.enqueue('test.reaction', { target: 'a' });
    online = false;
    outbox.setMember('usr_test');
    await settle();
    expect(onRun).not.toHaveBeenCalled();
    expect(outbox.pending()).toHaveLength(1);
  });

  it('a send asked for right after a run stopped starts a new run, and does not inherit the old result', async () => {
    const server = fakeServer();
    const outbox = make();
    outbox.enqueue('test.late', { target: 'a' });

    const stopped = outbox.flush();
    outbox.registerSender('test.late', { send: server.send });
    // Asked for in the same moment: it must see the sender that now exists.
    await expect(outbox.flush()).resolves.toMatchObject({ sent: 1, left: 0 });
    await expect(stopped).resolves.toMatchObject({ sent: 0, left: 1 });
  });

  it("the app's outbox starts a send by itself only once the phone is known to be online", async () => {
    const send = jest.fn(async () => {});
    appOutbox.setMember('usr_test');
    appOutbox.enqueue('test.app.late', { target: 'a' });

    // Not known yet (null), then known to be offline: nothing starts.
    useNetworkStore.setState({ online: null });
    appOutbox.registerSender('test.app.late', { send })();
    useNetworkStore.setState({ online: false });
    appOutbox.registerSender('test.app.late', { send })();
    await settle();
    expect(send).not.toHaveBeenCalled();

    useNetworkStore.setState({ online: true });
    const remove = appOutbox.registerSender('test.app.late', { send });
    await settle();
    expect(send).toHaveBeenCalledTimes(1);
    expect(appOutbox.pending()).toEqual([]);

    remove();
    appOutbox.clear();
    useNetworkStore.setState({ online: null });
  });

  // GAP-MOD00-79 (2): what the member is told is waiting leaves out held items.
  it('leaves held items out of the waiting count, and still drops them at seven days', async () => {
    const server = fakeServer();
    const outbox = make();
    outbox.registerSender('test.reaction', { send: server.send });
    outbox.enqueue('from.another.build', { target: 'x' });
    expect(onChange).toHaveBeenLastCalledWith([expect.anything()], 0);
    expect(outbox.waiting()).toBe(0);

    outbox.enqueue('test.reaction', { target: 'a' });
    // Two are queued; one of them can be sent, so one is waiting.
    expect(outbox.pending()).toHaveLength(2);
    expect(onChange).toHaveBeenLastCalledWith([expect.anything(), expect.anything()], 1);
    expect(outbox.waiting()).toBe(1);

    clock += OUTBOX_MAX_AGE_MS + 1;
    outbox.enqueue('test.reaction', { target: 'b' });
    await expect(outbox.flush()).resolves.toMatchObject({
      sent: 1,
      dropped: 2,
      left: 0,
      retryAt: null,
    });
    expect(server.received()).toEqual(['b']);
    expect(onChange).toHaveBeenLastCalledWith([], 0);
  });

  it('starts no send at registration while nobody is known to be signed in', async () => {
    // Nobody is known to be signed in, so registering sends nothing and only the count moves.
    const send = jest.fn(async () => {});
    const outbox = make();
    outbox.enqueue('test.late', { target: 'a' });
    outbox.setMember(null);
    expect(outbox.waiting()).toBe(0);

    outbox.registerSender('test.late', { send });
    // No empty run was started that this send, asked for once the member is known, could join.
    outbox.setMember('usr_test');
    await expect(outbox.flush()).resolves.toMatchObject({ sent: 1, left: 0 });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('moves the waiting count when a sender registers or is removed, with nothing sent', () => {
    const outbox = make();
    outbox.enqueue('test.late', { target: 'a' });
    outbox.setMember(null);
    const remove = outbox.registerSender('test.late', { send: async () => {} });
    expect(onChange).toHaveBeenLastCalledWith([expect.anything()], 1);
    expect(outbox.waiting()).toBe(1);

    remove();
    expect(onChange).toHaveBeenLastCalledWith([expect.anything()], 0);
    expect(outbox.waiting()).toBe(0);
  });

  it("shows the member only what waits: the app's count leaves a held item out", () => {
    appOutbox.setMember('usr_test');
    appOutbox.enqueue('test.held', { target: 'a' });
    expect(appOutbox.pending()).toHaveLength(1);
    expect(useOutboxStore.getState().pending).toBe(0);

    const remove = appOutbox.registerSender('test.shown', { send: async () => {} });
    appOutbox.enqueue('test.shown', { target: 'b' });
    expect(useOutboxStore.getState().pending).toBe(1);

    remove();
    expect(useOutboxStore.getState().pending).toBe(0);
    appOutbox.clear();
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
    expect(onChange).toHaveBeenLastCalledWith([], 0);
  });

  it('tells its listener how many wait, on every change', async () => {
    const server = fakeServer();
    const outbox = make();
    outbox.registerSender('test.reaction', { send: server.send });
    outbox.enqueue('test.reaction', { target: 'a' });
    expect(onChange).toHaveBeenLastCalledWith(
      [expect.objectContaining({ kind: 'test.reaction' })],
      1,
    );
    await outbox.flush();
    expect(onChange).toHaveBeenLastCalledWith([], 0);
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

  it('loses only the item it cannot read, says so, and still sends the rest in order', async () => {
    const server = fakeServer();
    const outbox = make();
    outbox.registerSender('test.reaction', { send: server.send });
    outbox.enqueue('test.reaction', { target: 'a' });
    outbox.enqueue('test.reaction', { target: 'b' });
    const stored = storage.get(OUTBOX_KEY);
    storage.set(OUTBOX_KEY, [
      stored[0],
      { id: 'not-a-uuid', kind: '', payload: 'text' },
      stored[1],
    ]);

    expect(outbox.pending()).toHaveLength(2);
    expect(report).toHaveBeenCalledTimes(1);
    await outbox.flush();
    expect(server.received()).toEqual(['a', 'b']);
  });

  it('starts empty, without crashing, when what is stored is not a list at all', () => {
    const mmkv = createMMKV({ id: `outbox-bad-${Math.random()}` });
    mmkv.set(OUTBOX_KEY.name, '{"not":"a list"');
    expect(make({ storage: createKv(mmkv) }).pending()).toEqual([]);
  });
});
