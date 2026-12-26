import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database, type QuerySql } from '@1minitman/db';
import { databaseTestsReady, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { alertChannelsFromEnv, type Fetch } from './channels';
import {
  ALERT_MAX_ATTEMPTS,
  alertCursorKey,
  deliverAlerts,
  type AlertChannel,
  type AlertEvent,
  type AlertMessage,
  type AlertRedis,
} from './deliver';

// The external alerts pass on PostgreSQL (P-1087, TRX-863). Each test runs in a transaction that
// is rolled back: it adds synthetic admins and their bells; Redis is an in-memory stand-in. Every
// bell of one transaction has the same `created_at` (its start), so the cursor is set just before
// it and the settle time is 0. Other suites write bells too: every assertion looks only at this
// run's events (its types and links), and tolerates the rest.

const ROLLBACK = new Error('rollback');
/** Letters only: a bell's type is `^[a-z_]+\.[a-z_.]+$` (CHECK). */
const RUN = crypto
  .randomUUID()
  .replaceAll('-', '')
  .slice(0, 10)
  .replace(/[0-9]/g, (digit) => 'ghijklmnop'[Number(digit)] ?? 'g');
const TYPE = {
  high: `test.alerts.${RUN}.high`,
  low: `test.alerts.${RUN}.low`,
};
/** A link only this run's `job.failed` bell has. */
const JOB_LINK = `/jobs/test-p1087-${RUN}`;
const SENTINEL_TITLE = 'SENTINEL-TITLE-AAAA';
const SENTINEL_BODY = 'SENTINEL-BODY-BBBB';

/** Redis as the pass uses it: GET, SET (with NX and EX), DEL, INCR, EXPIRE. */
const memoryRedis = () => {
  const store = new Map<string, string>();
  const redis: AlertRedis = {
    send: (command, args) => {
      const [key = '', value = '', ...options] = args;
      if (command === 'GET') return Promise.resolve(store.get(key) ?? null);
      if (command === 'DEL') return Promise.resolve(store.delete(key) ? 1 : 0);
      if (command === 'EXPIRE') return Promise.resolve(store.has(key) ? 1 : 0);
      if (command === 'INCR') {
        const next = Number(store.get(key) ?? '0') + 1;
        store.set(key, String(next));
        return Promise.resolve(next);
      }
      if (command === 'SET') {
        if (options.includes('NX') && store.has(key)) return Promise.resolve(null);
        store.set(key, value);
        return Promise.resolve('OK');
      }
      return Promise.reject(new Error(`unexpected ${command}`));
    },
  };
  return { store, redis };
};

/** A channel that records what it was given; `fail` makes it throw. */
const recordingChannel = (name: string) => {
  const sent: { event: AlertEvent; message: AlertMessage }[] = [];
  const channel: AlertChannel & { fail: boolean } = {
    name,
    fail: false,
    send(event, message) {
      if (channel.fail) return Promise.reject(new Error('vendor down'));
      sent.push({ event, message });
      return Promise.resolve();
    },
  };
  return { channel, sent };
};

const mine = (event: AlertEvent) =>
  event.type.startsWith(`test.alerts.${RUN}.`) || event.link === JOB_LINK;

describe.skipIf(!databaseTestsReady)('external alerts on PostgreSQL (P-1087)', () => {
  let database: Database;
  beforeAll(() => {
    database = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
  });
  afterAll(() => database.close());

  const rolledBack = async (run: (tx: QuerySql, admins: string[]) => Promise<void>) => {
    await database.sql
      .begin(async (tx) => {
        const admins: string[] = [];
        for (let n = 0; n < 3; n += 1) {
          const id = crypto.randomUUID();
          await tx`
            INSERT INTO admin_users (id, email, full_name, display_name, status, password_hash)
            VALUES (${id}, ${`p1087-${id}@example.com`}, 'Test Admin', 'Tester', 'active',
                    'not-a-real-hash')`;
          admins.push(id);
        }
        await run(tx, admins);
        throw ROLLBACK;
      })
      .catch((error: unknown) => {
        if (error !== ROLLBACK) throw error;
      });
  };
  /** One bell per admin, as every writer does. */
  const bells = (
    tx: QuerySql,
    admins: string[],
    b: { type: string; priority: number; key: string; link?: string },
  ) =>
    tx`
      INSERT INTO admin_notifications (admin_id, type, priority, title, body, link, dedupe_key)
      SELECT a::uuid, ${b.type}, ${b.priority}, ${SENTINEL_TITLE}, ${SENTINEL_BODY},
             ${b.link ?? null}, ${b.key}
        FROM unnest(${admins}::text[]) AS a`;
  /** A channel cursor just before this transaction's bells (they share its start). */
  const cursorBefore = async (tx: QuerySql) => {
    const [row] = await tx<{ micros: string }[]>`
      SELECT ((extract(epoch FROM now()) * 1000000)::bigint - 1)::text AS micros`;
    return `${row!.micros}:ffffffff-ffff-ffff-ffff-ffffffffffff`;
  };
  const cursorMicros = (value: string | undefined) => BigInt((value ?? '0:').split(':')[0]!);
  const pass = (tx: QuerySql, redis: AlertRedis, channels: AlertChannel[], batchSize?: number) =>
    deliverAlerts({
      sql: tx,
      redis,
      channels,
      appEnv: 'test',
      consoleOrigin: 'https://admin.example.test',
      logger: recordingLogger(),
      redisTimeoutMs: 1000,
      settleMs: 0,
      ...(batchSize === undefined ? {} : { batchSize }),
    });

  test('the first start sets the cursor to now and sends none of the backlog', async () => {
    await rolledBack(async (tx, admins) => {
      await bells(tx, admins, { type: TYPE.high, priority: 1, key: `k-${RUN}` });
      const { store, redis } = memoryRedis();
      const { channel, sent } = recordingChannel('email');
      const first = await pass(tx, redis, [channel]);
      expect(first).toMatchObject({ started: true, sent: 0 });
      expect(cursorMicros(store.get(alertCursorKey('email')))).toBe(
        cursorMicros(await cursorBefore(tx)) + 1n,
      );
      // The bells of that instant are not after the cursor: never sent.
      await pass(tx, redis, [channel]);
      expect(sent.filter(({ event }) => mine(event))).toEqual([]);
    });
  });

  test('one event per type and key, not per admin; priority 1 and job.failed are sent, a low type is not', async () => {
    await rolledBack(async (tx, admins) => {
      await bells(tx, admins, { type: TYPE.high, priority: 1, key: `k-${RUN}` });
      await bells(tx, admins, { type: TYPE.low, priority: 2, key: `k-${RUN}-low` });
      await bells(tx, admins, {
        type: 'job.failed',
        priority: 2,
        key: `job.failed:test-p1087:${RUN}`,
        link: JOB_LINK,
      });
      const { store, redis } = memoryRedis();
      store.set(alertCursorKey('email'), await cursorBefore(tx));
      const { channel, sent } = recordingChannel('email');
      await pass(tx, redis, [channel]);
      const events = sent.filter(({ event }) => mine(event)).map(({ event }) => event);
      expect(events.map((e) => [e.type, e.priority, e.recipients]).sort()).toEqual([
        ['job.failed', 2, 3],
        [TYPE.high, 1, 3],
      ]);
      expect(events.find((e) => e.type === 'job.failed')!.link).toBe(JOB_LINK);
    });
  });

  test('neither the e-mail nor the chat payload carries the title or the body', async () => {
    await rolledBack(async (tx, admins) => {
      await bells(tx, admins, { type: TYPE.high, priority: 1, key: `k-${RUN}`, link: '/audit' });
      const bodies = { email: [] as string[], chat: [] as string[] };
      const resendFetch = ((_url: string, init: RequestInit) => {
        bodies.email.push(String(init.body));
        return Promise.resolve(Response.json({ id: 'msg-synthetic' }));
      }) as unknown as typeof fetch;
      const fetcher: Fetch = (_url, init) => {
        bodies.chat.push(String(init.body));
        return Promise.resolve(new Response(null, { status: 200 }));
      };
      const { channels } = alertChannelsFromEnv(
        {
          ALERTS_EMAIL_TO: 'oncall@example.test',
          RESEND_API_KEY: 're_synthetic',
          EMAIL_FROM: '1minitman <no-reply@example.test>',
          ALERTS_CHAT_WEBHOOK_URL: 'https://chat.example.test/hook',
        },
        { fetcher, resendFetch, timeoutMs: 1000 },
      );
      const { store, redis } = memoryRedis();
      store.set(alertCursorKey('email'), await cursorBefore(tx));
      store.set(alertCursorKey('chat'), await cursorBefore(tx));
      await pass(tx, redis, channels);
      const email = bodies.email.filter((body) => body.includes(TYPE.high));
      const chat = bodies.chat.filter((body) => body.includes(TYPE.high));
      // Positive control: this run's alert went out on both, with its link and admin count.
      expect(email).toHaveLength(1);
      expect(chat).toHaveLength(1);
      for (const body of [...email, ...chat]) {
        expect(body).toContain('https://admin.example.test/audit');
        expect(body).toContain('Admins notified: 3');
        expect(body).not.toContain(SENTINEL_TITLE);
        expect(body).not.toContain(SENTINEL_BODY);
      }
      expect(JSON.parse(chat[0]!)).toEqual({ text: expect.any(String) });
      expect((JSON.parse(email[0]!) as { to: string[] }).to).toEqual(['oncall@example.test']);
    });
  });

  test('a failed send is retried next pass on its channel only, without losing it or sending twice', async () => {
    await rolledBack(async (tx, admins) => {
      await bells(tx, admins, { type: TYPE.high, priority: 1, key: `k-${RUN}` });
      const { store, redis } = memoryRedis();
      const start = await cursorBefore(tx);
      store.set(alertCursorKey('email'), start);
      store.set(alertCursorKey('chat'), start);
      const email = recordingChannel('email');
      const chat = recordingChannel('chat');
      chat.channel.fail = true;
      const first = await pass(tx, redis, [email.channel, chat.channel]);
      expect(first.failed).toBeGreaterThanOrEqual(1);
      // The chat cursor did not pass the failed event; the e-mail cursor moved on regardless.
      expect(store.get(alertCursorKey('chat'))).toBe(start);
      expect(cursorMicros(store.get(alertCursorKey('email')))).toBeGreaterThan(cursorMicros(start));
      chat.channel.fail = false;
      await pass(tx, redis, [email.channel, chat.channel]);
      await pass(tx, redis, [email.channel, chat.channel]);
      const count = (list: { event: AlertEvent }[]) =>
        list.filter(({ event }) => event.type === TYPE.high).length;
      expect(count(email.sent)).toBe(1);
      expect(count(chat.sent)).toBe(1);
      expect(cursorMicros(store.get(alertCursorKey('chat')))).toBeGreaterThan(cursorMicros(start));
    });
  });

  test('review of #1054: a channel that always fails gives up after the attempts and never holds up the other channel, past a batch', async () => {
    await rolledBack(async (tx, admins) => {
      for (const n of [1, 2, 3]) {
        await bells(tx, admins, { type: TYPE.high, priority: 1, key: `k-${RUN}-${n}` });
      }
      const { store, redis } = memoryRedis();
      const start = await cursorBefore(tx);
      store.set(alertCursorKey('email'), start);
      store.set(alertCursorKey('chat'), start);
      const email = recordingChannel('email');
      const chat = recordingChannel('chat');
      chat.channel.fail = true;
      // Batch 2 against nine rows (three events of three admins): more rows than a batch.
      let abandoned = 0;
      for (let n = 0; n < ALERT_MAX_ATTEMPTS * 4; n += 1) {
        abandoned += (await pass(tx, redis, [email.channel, chat.channel], 2)).abandoned;
      }
      const mineSent = email.sent.filter(({ event }) => event.type === TYPE.high);
      expect(mineSent.map(({ event }) => event.id).sort()).toHaveLength(3);
      expect(new Set(mineSent.map(({ event }) => event.id)).size).toBe(3);
      expect(abandoned).toBeGreaterThanOrEqual(3);
      expect(chat.sent).toEqual([]);
      // Both cursors are past this transaction's rows: the dead channel no longer pins anything.
      expect(cursorMicros(store.get(alertCursorKey('chat')))).toBeGreaterThan(cursorMicros(start));
      // And an abandoned event is not tried again.
      const failedBefore = (await pass(tx, redis, [email.channel, chat.channel], 2)).failed;
      expect(failedBefore).toBe(0);
    });
  });

  test('review of #1054: one transaction of more rows than a batch (one instant) is read in full', async () => {
    await rolledBack(async (tx, admins) => {
      for (const n of [1, 2, 3, 4]) {
        await bells(tx, admins, { type: TYPE.high, priority: 1, key: `k-${RUN}-i${n}` });
      }
      const { store, redis } = memoryRedis();
      store.set(alertCursorKey('email'), await cursorBefore(tx));
      const email = recordingChannel('email');
      for (let n = 0; n < 8; n += 1) await pass(tx, redis, [email.channel], 2);
      const ids = email.sent
        .filter(({ event }) => event.type === TYPE.high)
        .map(({ event }) => event.id);
      expect(new Set(ids).size).toBe(4);
      expect(ids).toHaveLength(4);
    });
  });

  test('with no channel set, a pass reads nothing and writes nothing', async () => {
    await rolledBack(async (tx, admins) => {
      await bells(tx, admins, { type: TYPE.high, priority: 1, key: `k-${RUN}` });
      const { store, redis } = memoryRedis();
      const outcome = await pass(tx, redis, []);
      expect(outcome).toMatchObject({ started: false, events: 0, sent: 0, failed: 0 });
      expect([...store.keys()]).toEqual([]);
    });
  });
});
