import { afterEach, describe, expect, test } from 'bun:test';
import { ProblemError } from '../errors';
import { configurePasswordHashing, hashPassword, verifyPassword } from './hash';
import {
  createHashLimiter,
  defaultHashPermits,
  DEFAULT_HASH_PERMITS_CAP,
  HASH_RETRY_AFTER_SECONDS,
  type HashLane,
  type HashLimiter,
} from './limiter';

// P-1151 (TRX-925): the Argon2id limiter. Work is a promise the test settles by hand, so the
// order and the refusals are seen without timing anything.

const gate = () => {
  let open!: () => void;
  let fail!: (error: Error) => void;
  const done = new Promise<void>((resolve, reject) => {
    open = resolve;
    fail = reject;
  });
  return { done, open, fail };
};

/** Starts `lane` work that holds its permit until the returned gate opens. */
const hold = (limiter: HashLimiter, lane: HashLane, log?: string[], name?: string) => {
  const g = gate();
  const result = limiter.run(lane, async () => {
    if (log && name) log.push(name);
    await g.done;
    return name;
  });
  return { ...g, result };
};

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const busyOf = async (work: Promise<unknown>) => {
  try {
    await work;
  } catch (error) {
    if (error instanceof ProblemError) return error;
    throw error;
  }
  throw new Error('expected a refusal');
};

describe('the hash limiter (P-1151)', () => {
  test('default permits: the CPUs, at most 4, at least 1', () => {
    expect(DEFAULT_HASH_PERMITS_CAP).toBe(4);
    expect(defaultHashPermits(16)).toBe(4);
    expect(defaultHashPermits(3)).toBe(3);
    expect(defaultHashPermits(1)).toBe(1);
    expect(defaultHashPermits(0)).toBe(1);
  });

  test('permits must be a positive integer', () => {
    expect(() => createHashLimiter({ permits: 0 })).toThrow('positive integer');
    expect(() => createHashLimiter({ permits: 1.5 })).toThrow('positive integer');
  });

  test('members wait in arrival order; one permit stays free for the admin lane', async () => {
    const limiter = createHashLimiter({ permits: 3, maxWaitMs: 10_000 });
    const log: string[] = [];
    const a = hold(limiter, 'member', log, 'a');
    const b = hold(limiter, 'member', log, 'b');
    const c = hold(limiter, 'member', log, 'c');
    const d = hold(limiter, 'member', log, 'd');
    await flush();
    // Three permits, one kept for admins: two members run, two wait.
    expect(log).toEqual(['a', 'b']);
    expect(limiter.state()).toEqual({ active: 2, waiting: { member: 2, admin: 0 } });
    // The admin takes the kept permit at once.
    const admin = hold(limiter, 'admin', log, 'admin');
    await flush();
    expect(log).toEqual(['a', 'b', 'admin']);
    // A permit going back while the admin runs: members stay at the member cap (2 of 3, the
    // admin's included), so the total never passes the permits.
    a.open();
    await a.result;
    await flush();
    expect(log).toEqual(['a', 'b', 'admin']);
    admin.open();
    await admin.result;
    await flush();
    expect(log).toEqual(['a', 'b', 'admin', 'c']);
    b.open();
    await b.result;
    await flush();
    expect(log).toEqual(['a', 'b', 'admin', 'c', 'd']);
    c.open();
    d.open();
    expect(await Promise.all([c.result, d.result])).toEqual(['c', 'd']);
    expect(limiter.state()).toEqual({ active: 0, waiting: { member: 0, admin: 0 } });
  });

  test('a waiting admin goes before waiting members', async () => {
    const limiter = createHashLimiter({ permits: 2, maxWaitMs: 10_000 });
    const log: string[] = [];
    const m1 = hold(limiter, 'member', log, 'm1');
    const a1 = hold(limiter, 'admin', log, 'a1');
    const m2 = hold(limiter, 'member', log, 'm2');
    const a2 = hold(limiter, 'admin', log, 'a2');
    await flush();
    expect(log).toEqual(['m1', 'a1']);
    a1.open();
    await a1.result;
    await flush();
    expect(log).toEqual(['m1', 'a1', 'a2']);
    // The member cap (1 of 2) counts the running admin: m2 waits for a2.
    m1.open();
    await m1.result;
    await flush();
    expect(log).toEqual(['m1', 'a1', 'a2']);
    a2.open();
    await a2.result;
    await flush();
    expect(log).toEqual(['m1', 'a1', 'a2', 'm2']);
    m2.open();
    await m2.result;
  });

  test('with one permit both lanes share it', async () => {
    const limiter = createHashLimiter({ permits: 1, maxWaitMs: 10_000 });
    const log: string[] = [];
    const m = hold(limiter, 'member', log, 'm');
    await flush();
    expect(log).toEqual(['m']);
    const a = hold(limiter, 'admin', log, 'a');
    await flush();
    expect(log).toEqual(['m']);
    m.open();
    await m.result;
    await flush();
    expect(log).toEqual(['m', 'a']);
    a.open();
    await a.result;
  });

  test('a full queue is refused at once: 503 dependency_unavailable with Retry-After, expected', async () => {
    const limiter = createHashLimiter({ permits: 2, queueFactor: 1, maxWaitMs: 10_000 });
    const running = hold(limiter, 'member');
    // Member cap 1, queue limit 2 (permits × factor).
    const waiting = [hold(limiter, 'member'), hold(limiter, 'member')];
    await flush();
    const refused = await busyOf(limiter.run('member', () => Promise.resolve('never')));
    expect(refused.code).toBe('dependency_unavailable');
    expect(refused.status).toBe(503);
    expect(refused.details.retry_after_seconds).toBe(HASH_RETRY_AFTER_SECONDS);
    expect(refused.expected).toBe(true);
    // The admin lane has its own queue and its own permit.
    const admin = await limiter.run('admin', () => Promise.resolve('admin'));
    expect(admin).toBe('admin');
    running.open();
    waiting.forEach((w) => w.open());
    await Promise.all([running.result, ...waiting.map((w) => w.result)]);
  });

  test('a wait past maxWaitMs is refused and leaves the queue', async () => {
    const limiter = createHashLimiter({ permits: 1, maxWaitMs: 20 });
    const running = hold(limiter, 'member');
    const refused = await busyOf(limiter.run('member', () => Promise.resolve('late')));
    expect(refused.code).toBe('dependency_unavailable');
    expect(limiter.state().waiting.member).toBe(0);
    running.open();
    await running.result;
    expect(await limiter.run('member', () => Promise.resolve('next'))).toBe('next');
  });

  test('work that fails gives its permit back', async () => {
    const limiter = createHashLimiter({ permits: 1, maxWaitMs: 10_000 });
    const failing = hold(limiter, 'member');
    const next = limiter.run('member', () => Promise.resolve('next'));
    failing.fail(new Error('boom'));
    await expect(failing.result).rejects.toThrow('boom');
    expect(await next).toBe('next');
    expect(limiter.state().active).toBe(0);
  });
});

describe('full(): would a call be refused at once (P-1171)', () => {
  test('false while a permit is free or the queue has room; true only with neither', async () => {
    const limiter = createHashLimiter({ permits: 2, queueFactor: 1, maxWaitMs: 10_000 });
    // Member cap 1 (one kept for admins), queue limit 2.
    expect(limiter.full('member')).toBe(false);
    const running = hold(limiter, 'member');
    expect(limiter.full('member')).toBe(false);
    const waiting = [hold(limiter, 'member'), hold(limiter, 'member')];
    await flush();
    expect(limiter.full('member')).toBe(true);
    // The admin lane still starts at once.
    expect(limiter.full('admin')).toBe(false);
    // full() and run() agree.
    await expect(limiter.run('member', () => Promise.resolve('x'))).rejects.toBeInstanceOf(
      ProblemError,
    );
    running.open();
    await running.result;
    await flush();
    expect(limiter.full('member')).toBe(false);
    waiting.forEach((w) => w.open());
    await Promise.all(waiting.map((w) => w.result));
  });
});

describe('hash and verify take a permit (P-1151)', () => {
  afterEach(() => configurePasswordHashing({ permits: defaultHashPermits() }));

  test('a busy limiter is a 503 from verifyPassword, never false (a refusal is not a wrong password)', async () => {
    const hash = await hashPassword('correct horse');
    const limiter = createHashLimiter({ permits: 1, queueFactor: 0 });
    configurePasswordHashing(limiter);
    const running = hold(limiter, 'member');
    const refused = await busyOf(verifyPassword('correct horse', hash));
    expect(refused.code).toBe('dependency_unavailable');
    await expect(hashPassword('x')).rejects.toBeInstanceOf(ProblemError);
    running.open();
    await running.result;
    // Positive control: with the permit back the same check answers.
    expect(await verifyPassword('correct horse', hash)).toBe(true);
    expect(await verifyPassword('wrong', hash)).toBe(false);
  });

  test('the admin lane checks while members fill theirs', async () => {
    const hash = await hashPassword('admin pass');
    const limiter = createHashLimiter({ permits: 2, queueFactor: 0 });
    configurePasswordHashing(limiter);
    const running = hold(limiter, 'member');
    await expect(verifyPassword('admin pass', hash)).rejects.toBeInstanceOf(ProblemError);
    expect(await verifyPassword('admin pass', hash, 'admin')).toBe(true);
    running.open();
    await running.result;
  });
});
