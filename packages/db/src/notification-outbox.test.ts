import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { createDatabase, type Database } from './client';
import { enqueueNotification, UnknownTemplateError } from './notification-outbox';
import { OutboxInputError } from './outbox';
import { outsideTransaction } from './same-pool-guard';
import { databaseReady, withSharedTablesLock } from './test-env';
import { withMemberTx, withWorkerTx, type Tx } from './transactions';

// Unit checks: refused before any query is sent, so an unreachable pool is enough.
describe('enqueueNotification() input checks', () => {
  const offline = createDatabase({
    url: 'postgres://nobody@127.0.0.1:1/none',
    surface: 'worker',
    appEnv: 'local',
    max: 1,
  });
  afterAll(() => offline.close());
  const fakeTx = offline.db as unknown as Tx;
  const recipient = { kind: 'member', userId: crypto.randomUUID() } as const;

  test.each(['', 'n01', 'N1', 'X01', "N01'; --"])(
    'a code that cannot be in the catalogue (%p) is refused',
    async (templateCode) => {
      await expect(enqueueNotification(fakeTx, { templateCode, recipient })).rejects.toBeInstanceOf(
        UnknownTemplateError,
      );
    },
  );

  test('an empty dedupe key is refused', async () => {
    await expect(
      enqueueNotification(fakeTx, { templateCode: 'N01', recipient, dedupeKey: '' }),
    ).rejects.toBeInstanceOf(OutboxInputError);
  });
});

// Behaviour on PostgreSQL 16 with the seeded catalogue [SQL]: N01 is {push,in_app}, N11 is
// {email}, W01 is {email,sms}. Every row is synthetic and removed: rolled back, or deleted with
// its fixture user.
const urls = { member: process.env.DATABASE_URL, worker: process.env.WORKER_DATABASE_URL };
const ready = databaseReady({ DATABASE_URL: urls.member, WORKER_DATABASE_URL: urls.worker });

describe.skipIf(!ready)('enqueueNotification() on PostgreSQL', () => {
  let worker: Database;
  let member: Database;
  const committedUsers: string[] = [];

  class Rollback extends Error {}
  const rolledBack = (fn: (tx: Tx) => Promise<void>) =>
    withWorkerTx(worker, async (tx) => {
      await fn(tx);
      throw new Rollback('roll back the test rows');
    }).catch((e: unknown) => {
      if (!(e instanceof Rollback)) throw e;
    });

  const insertUser = async (tx: Tx, locale = 'en') => {
    const id = crypto.randomUUID();
    await tx.execute(
      sql`INSERT INTO users (id, email, first_name, locale)
          VALUES (${id}, ${`enqueue-${id}@example.test`}, 'Test', ${locale})`,
    );
    return id;
  };

  // A second connection on purpose: it checks what other sessions see (P-1412).
  const rowsFor = (userId: string) =>
    outsideTransaction(
      () => worker.sql<
        { channel: string; locale: string; dedupe_key: string | null; status: string }[]
      >`SELECT channel::text, locale::text, dedupe_key, status::text
      FROM notifications WHERE user_id = ${userId} ORDER BY channel::text`,
    );

  const nonMember = (channel: 'email' | 'sms', hashByte = 5) =>
    ({
      kind: 'waitlist',
      channel,
      addressEncrypted: new Uint8Array([1, 2, 3]),
      addressHash: new Uint8Array(32).fill(hashByte),
    }) as const;

  beforeAll(() => {
    worker = createDatabase({ url: urls.worker ?? '', surface: 'worker', appEnv: 'local', max: 2 });
    member = createDatabase({ url: urls.member ?? '', surface: 'member', appEnv: 'local', max: 2 });
  });
  afterAll(async () => {
    if (committedUsers.length) {
      await withSharedTablesLock(
        () => worker.sql`DELETE FROM users WHERE id = ANY(${committedUsers}::uuid[])`,
      );
    }
    await Promise.all([worker.close(), member.close()]);
  }, 120_000);

  test('rule 1: a rolled-back change leaves no notification', async () => {
    let userId = '';
    let written = 0;
    await rolledBack(async (tx) => {
      userId = await insertUser(tx);
      const result = await enqueueNotification(tx, {
        templateCode: 'N01',
        recipient: { kind: 'member', userId },
      });
      written = result.ids.length;
      // Another connection cannot see the rows before the commit.
      expect(await rowsFor(userId)).toHaveLength(0);
    });
    expect(written).toBe(2);
    expect(await rowsFor(userId)).toHaveLength(0);
  });

  test('rule 1: a committed change carries one queued row per channel of the template', async () => {
    const userId = await withWorkerTx(worker, async (tx) => {
      const id = await insertUser(tx, 'pcm');
      const result = await enqueueNotification(tx, {
        templateCode: 'N01',
        recipient: { kind: 'member', userId: id },
        params: { name: 'Test' },
      });
      expect(result.channels.toSorted()).toEqual(['in_app', 'push']);
      expect(result.ids).toHaveLength(2);
      return id;
    });
    committedUsers.push(userId);
    // The locale is the member's own when the caller gives none.
    expect([...(await rowsFor(userId))]).toEqual([
      { channel: 'in_app', locale: 'pcm', dedupe_key: null, status: 'queued' },
      { channel: 'push', locale: 'pcm', dedupe_key: null, status: 'queued' },
    ]);
  });

  test('P-1033: the actor is stored on every row, and none when no actor is given', async () => {
    const [userId, actorId] = await withWorkerTx(worker, async (tx) => {
      const id = await insertUser(tx, 'en');
      const actor = await insertUser(tx, 'en');
      await enqueueNotification(tx, {
        templateCode: 'N01',
        recipient: { kind: 'member', userId: id },
        actor,
        dedupeKey: 'with-actor',
      });
      await enqueueNotification(tx, {
        templateCode: 'N01',
        recipient: { kind: 'member', userId: id },
        dedupeKey: 'no-actor',
      });
      return [id, actor];
    });
    committedUsers.push(userId!, actorId!);
    const rows = await worker.sql<{ key: string; actor: string | null }[]>`
      SELECT dedupe_key AS key, actor_user_id::text AS actor FROM notifications
       WHERE user_id = ${userId!} ORDER BY dedupe_key`;
    expect([...rows]).toEqual([
      { key: 'no-actor:in_app', actor: null },
      { key: 'no-actor:push', actor: null },
      { key: 'with-actor:in_app', actor: actorId! },
      { key: 'with-actor:push', actor: actorId! },
    ]);
  });

  test('the member API (app_api) enqueues for another member inside withMemberTx', async () => {
    const [actor, target] = await withWorkerTx(worker, async (tx) => [
      await insertUser(tx),
      await insertUser(tx, 'fr'),
    ]);
    committedUsers.push(actor as string, target as string);
    await withMemberTx(member, actor as string, (tx) =>
      enqueueNotification(tx, {
        templateCode: 'N11',
        recipient: { kind: 'member', userId: target as string },
      }),
    );
    expect([...(await rowsFor(target as string))]).toEqual([
      { channel: 'email', locale: 'fr', dedupe_key: null, status: 'queued' },
    ]);
  });

  test('rule 2: a repeated dedupe key writes nothing more, on every channel', async () => {
    await rolledBack(async (tx) => {
      const userId = await insertUser(tx);
      const input = {
        templateCode: 'N01',
        recipient: { kind: 'member', userId },
        dedupeKey: 'like:42',
        locale: 'en',
      } as const;
      const first = await enqueueNotification(tx, input);
      const second = await enqueueNotification(tx, input);
      expect(first).toMatchObject({ deduplicated: 0 });
      expect(first.ids).toHaveLength(2);
      expect(second).toMatchObject({ ids: [], deduplicated: 2 });
      const keys = await tx.execute<{ dedupe_key: string }>(
        sql`SELECT dedupe_key FROM notifications WHERE user_id = ${userId} ORDER BY dedupe_key`,
      );
      expect(keys.map((k) => k.dedupe_key)).toEqual(['like:42:in_app', 'like:42:push']);
    });
  });

  test('someone who is not a member gets one row, on the channel of their address', async () => {
    await rolledBack(async (tx) => {
      const result = await enqueueNotification(tx, {
        templateCode: 'W01',
        recipient: nonMember('sms'),
        locale: 'en',
        dedupeKey: 'waitlist:1',
      });
      expect(result.channels).toEqual(['sms']);
      const rows = await tx.execute<{ channel: string; recipient_kind: string; user_id: null }>(
        sql`SELECT channel::text, recipient_kind, user_id FROM notifications WHERE id = ${result.ids[0]}`,
      );
      expect(rows[0]).toEqual({ channel: 'sms', recipient_kind: 'waitlist', user_id: null });
    });
  });

  test('a non-member needs a locale and a channel the template lists', async () => {
    await rolledBack(async (tx) => {
      await expect(
        enqueueNotification(tx, { templateCode: 'W01', recipient: nonMember('email') }),
      ).rejects.toThrow(/locale/);
      // N11 is e-mail only.
      await expect(
        enqueueNotification(tx, { templateCode: 'N11', recipient: nonMember('sms'), locale: 'en' }),
      ).rejects.toThrow(/no sms channel/);
    });
  });

  test('a code that is not in the catalogue is refused', async () => {
    await rolledBack(async (tx) => {
      const userId = await insertUser(tx);
      await expect(
        // W99: a well-formed code no seed (N01–N39, W01–W08) and no test (N80–N99) adds.
        enqueueNotification(tx, { templateCode: 'W99', recipient: { kind: 'member', userId } }),
      ).rejects.toBeInstanceOf(UnknownTemplateError);
    });
  });

  test('a member who does not exist is refused when no locale is given', async () => {
    await rolledBack(async (tx) => {
      await expect(
        enqueueNotification(tx, {
          templateCode: 'N01',
          recipient: { kind: 'member', userId: crypto.randomUUID() },
        }),
      ).rejects.toBeInstanceOf(OutboxInputError);
    });
  });

  test('a template that is switched off writes nothing and says so', async () => {
    await rolledBack(async (tx) => {
      const userId = await insertUser(tx);
      await tx.execute(sql`UPDATE notification_templates SET is_active = false WHERE code = 'N01'`);
      const result = await enqueueNotification(tx, {
        templateCode: 'N01',
        recipient: { kind: 'member', userId },
      });
      expect(result).toMatchObject({ ids: [], skipped: 'template_inactive' });
      const rows = await tx.execute(sql`SELECT 1 FROM notifications WHERE user_id = ${userId}`);
      expect(rows).toHaveLength(0);
    });
  });
});
