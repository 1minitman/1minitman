import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { databaseTestsReady, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import {
  authDeviceChallengesExpire,
  expireDeviceChallenges,
} from './auth-device-challenges-expire';

// auth.device_challenges.expire as app_worker (MOD-03-WRK-01, TRX-131 (2)). Every run is limited
// to this file's own members (`onlyUsers`), as the suites share one database in CI. The members
// are deleted after, which removes their devices, codes and challenges with them.
describe.skipIf(!databaseTestsReady)('auth.device_challenges.expire', () => {
  let worker: Database;
  const members: string[] = [];

  const digest = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32)));

  const member = async () => {
    const id = crypto.randomUUID();
    await worker.sql`
      INSERT INTO users (id, email, first_name, status, onboarding_step)
      VALUES (${id}, ${`ndc-${id}@example.invalid`}, 'Test', 'active', 8)`;
    members.push(id);
    return id;
  };

  /**
   * A challenge for a new member's unseen device. `codeMinutes` is how long ago (positive) or how
   * far ahead (negative) its code expires; `null` makes a challenge whose code row is gone.
   */
  const challenge = async ({
    codeMinutes = 5 as number | null,
    consumed = false,
    confirmed = false,
    answer = 'pending',
    user,
  }: {
    codeMinutes?: number | null;
    consumed?: boolean;
    confirmed?: boolean;
    answer?: string;
    user?: string;
  } = {}) => {
    const owner = user ?? (await member());
    const [device] = await worker.sql<{ id: string }[]>`
      INSERT INTO devices (user_id, fingerprint_hash, platform)
      VALUES (${owner}, ${digest()}, 'ios') RETURNING id`;
    let code: string | null = null;
    if (codeMinutes !== null) {
      const [row] = await worker.sql<{ id: string }[]>`
        INSERT INTO otp_challenges (purpose, channel, user_id, destination_hash, code_hash,
                                    expires_at, max_attempts, consumed_at)
        VALUES ('new_device', 'email', ${owner}, ${digest()}, 'not-a-real-hash',
                now() - make_interval(mins => ${codeMinutes}), 5,
                CASE WHEN ${consumed} THEN now() END)
        RETURNING id`;
      code = row!.id;
    }
    const [row] = await worker.sql<{ id: string }[]>`
      INSERT INTO new_device_challenges (user_id, device_id, otp_challenge_id, confirmed_at,
                                         answer, answered_at)
      VALUES (${owner}, ${device!.id}, ${code}, CASE WHEN ${confirmed} THEN now() END,
              ${answer}::device_answer_t, CASE WHEN ${answer} <> 'pending' THEN now() END)
      RETURNING id`;
    return { id: row!.id, user: owner };
  };

  const stateOf = async (id: string) => {
    const [row] = await worker.sql<{ answer: string; answered_at: Date | null }[]>`
      SELECT answer::text AS answer, answered_at FROM new_device_challenges WHERE id = ${id}`;
    return row ? { answer: row.answer, answered: row.answered_at !== null } : undefined;
  };

  beforeAll(() => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 3 });
  });

  afterAll(async () => {
    // Takes the shared-tables lock: the cascade must not deadlock with partition DDL (40P01).
    await withSharedTablesLock(
      () => worker.sql`DELETE FROM users WHERE id = ANY(${members}::uuid[])`,
      workerUrl,
    );
    await worker.close();
  });

  test('a pending, unconfirmed challenge whose code expired unused becomes expired; nobody answered', async () => {
    const { id, user } = await challenge({ codeMinutes: 1 });
    expect(await expireDeviceChallenges(worker, { onlyUsers: [user] })).toEqual({
      expired: 1,
      batches: 1,
    });
    expect(await stateOf(id)).toEqual({ answer: 'expired', answered: false });
  });

  test('a challenge whose code row is gone can never be confirmed: expired', async () => {
    const { id, user } = await challenge({ codeMinutes: null });
    expect(await expireDeviceChallenges(worker, { onlyUsers: [user] })).toEqual({
      expired: 1,
      batches: 1,
    });
    expect((await stateOf(id))?.answer).toBe('expired');
  });

  test('left alone: a code still valid, a consumed code, a confirmed device, an answered challenge', async () => {
    const user = await member();
    const valid = await challenge({ user, codeMinutes: -5 });
    const consumed = await challenge({ user, codeMinutes: 5, consumed: true });
    const confirmed = await challenge({ user, codeMinutes: 5, confirmed: true });
    const answered = await challenge({ user, codeMinutes: 5, answer: 'not_me' });
    expect(await expireDeviceChallenges(worker, { onlyUsers: [user] })).toEqual({
      expired: 0,
      batches: 0,
    });
    expect((await stateOf(valid.id))?.answer).toBe('pending');
    expect((await stateOf(consumed.id))?.answer).toBe('pending');
    expect((await stateOf(confirmed.id))?.answer).toBe('pending');
    expect(await stateOf(answered.id)).toEqual({ answer: 'not_me', answered: true });
  });

  test('a second run changes nothing', async () => {
    const { user } = await challenge({ codeMinutes: 3 });
    await expireDeviceChallenges(worker, { onlyUsers: [user] });
    expect(await expireDeviceChallenges(worker, { onlyUsers: [user] })).toEqual({
      expired: 0,
      batches: 0,
    });
  });

  test('batches: five due challenges with a batch of two take three transactions', async () => {
    const user = await member();
    const ids = [];
    for (const minutes of [1, 2, 3, 4, 5])
      ids.push((await challenge({ user, codeMinutes: minutes })).id);
    expect(await expireDeviceChallenges(worker, { batchSize: 2, onlyUsers: [user] })).toEqual({
      expired: 5,
      batches: 3,
    });
    for (const id of ids) expect((await stateOf(id))?.answer).toBe('expired');
  });

  test('a challenge locked by a confirmation in progress is skipped, and expired by the next run', async () => {
    const user = await member();
    const locked = await challenge({ user });
    const free = await challenge({ user });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let lockTaken!: () => void;
    const taken = new Promise<void>((resolve) => {
      lockTaken = resolve;
    });
    const confirming = worker.sql.begin(async (tx) => {
      await tx`SELECT id FROM new_device_challenges WHERE id = ${locked.id} FOR UPDATE`;
      lockTaken();
      await held;
    });
    await taken;
    try {
      expect(await expireDeviceChallenges(worker, { onlyUsers: [user] })).toEqual({
        expired: 1,
        batches: 1,
      });
      expect((await stateOf(locked.id))?.answer).toBe('pending');
      expect((await stateOf(free.id))?.answer).toBe('expired');
    } finally {
      release();
      await confirming;
    }
    expect(await expireDeviceChallenges(worker, { onlyUsers: [user] })).toEqual({
      expired: 1,
      batches: 1,
    });
  });

  test('a challenge confirmed while the run waited is not expired (the UPDATE re-checks)', async () => {
    const user = await member();
    const racing = await challenge({ user });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let lockTaken!: () => void;
    const taken = new Promise<void>((resolve) => {
      lockTaken = resolve;
    });
    const confirming = worker.sql.begin(async (tx) => {
      await tx`UPDATE new_device_challenges SET confirmed_at = now() WHERE id = ${racing.id}`;
      lockTaken();
      await held;
    });
    await taken;
    const run = expireDeviceChallenges(worker, { onlyUsers: [user] });
    release();
    await confirming;
    expect(await run).toEqual({ expired: 0, batches: 0 });
    expect((await stateOf(racing.id))?.answer).toBe('pending');
  });

  test('two workers at once: each challenge is expired once', async () => {
    const user = await member();
    const ids = [];
    for (const minutes of [1, 2, 3, 4, 5, 6])
      ids.push((await challenge({ user, codeMinutes: minutes })).id);
    const [a, b] = await Promise.all([
      expireDeviceChallenges(worker, { batchSize: 2, onlyUsers: [user] }),
      expireDeviceChallenges(worker, { batchSize: 2, onlyUsers: [user] }),
    ]);
    expect((a?.expired ?? 0) + (b?.expired ?? 0)).toBe(6);
    for (const id of ids) expect((await stateOf(id))?.answer).toBe('expired');
  });

  test('the handler stops before any work once its signal is aborted, and logs the count', async () => {
    const logger = recordingLogger();
    const controller = new AbortController();
    controller.abort();
    await authDeviceChallengesExpire.handle(
      {},
      { database: worker, logger, signal: controller.signal },
    );
    const line = logger.lines.find((entry) => entry.message === 'device challenges expired');
    expect(line?.fields).toEqual({ expired: 0, batches: 0 });
  });
});
