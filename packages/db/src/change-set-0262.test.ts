import { afterAll, describe, expect, test } from 'bun:test';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { databaseReady, withSharedTablesLock } from './test-env';

// Proves migration 0262_badges_and_story_share.sql (P-0929, TRX-704): a pending Direct Spec past
// its `expires_at` drops out of `v_likes_received` (the likes tab and `likes_new`), and a pending
// request past it out of `v_unread_counts.requests_pending` (H7); one not yet expired still counts.
// Both views still run as the caller (`security_invoker`) and stay readable by the member API.
// And `submit_story` (P-0913's, review record points of #895): two shares naming one address at
// once are taken one after the other, a suppressed share answers a reference from the real
// sequence, and the two partners' tokens must differ.

const url = process.env.DATABASE_MIGRATION_URL;
const ready = databaseReady({ DATABASE_MIGRATION_URL: url });
const owner = postgres(url ?? '', { max: 1, onnotice: () => {} });
const made: string[] = [];

afterAll(async () => {
  if (made.length > 0) {
    await withSharedTablesLock(() => owner`DELETE FROM users WHERE id = ANY(${made}::uuid[])`);
  }
  await owner.end();
});

const person = async () => {
  const [row] = await owner<{ id: string }[]>`
    INSERT INTO users (email, first_name, role, is_verified, verified_at)
    VALUES (${`p0929-${randomUUID()}@example.test`}, 'Synthetic', 'ACTIVE', true, now())
    RETURNING id::text AS id`;
  made.push(row!.id);
  return row!.id;
};

/** A pending request from `sender` to `recipient`, expiring at `expires` (an SQL interval from now). */
const request = async (sender: string, recipient: string, expires: string) => {
  const [low, high] = sender < recipient ? [sender, recipient] : [recipient, sender];
  const [conv] = await owner<{ id: string }[]>`
    INSERT INTO conversations (kind, user_a, user_b, state)
    VALUES ('direct_spec', ${low}::uuid, ${high}::uuid, 'open') RETURNING id::text AS id`;
  await owner`
    INSERT INTO dm_requests (conversation_id, sender_id, recipient_id, kind, note, created_at,
                             expires_at)
    VALUES (${conv!.id}::uuid, ${sender}::uuid, ${recipient}::uuid, 'direct_spec', 'Synthetic',
            now() - interval '20 days', now() + ${expires}::interval)`;
};

describe.skipIf(!ready)('0262 · expired requests leave the badges (P-0929)', () => {
  test('an expired Direct Spec is not a like received nor a pending request; a live one is both', async () => {
    const me = await person();
    const live = await person();
    const expired = await person();
    await request(live, me, '1 day');
    await request(expired, me, '-1 minute');

    const liked = await owner<{ from: string; kind: string }[]>`
      SELECT from_user_id::text AS from, kind FROM v_likes_received WHERE user_id = ${me}::uuid`;
    expect([...liked]).toEqual([{ from: live, kind: 'direct' }]);

    const [counts] = await owner<{ requests: number; likes: number }[]>`
      SELECT requests_pending::int AS requests, likes_new::int AS likes
        FROM v_unread_counts WHERE user_id = ${me}::uuid`;
    expect({ ...counts }).toEqual({ requests: 1, likes: 1 });
  });

  test('both views still run as the caller and are readable by the member API', async () => {
    const rows = await owner<{ name: string; invoker: boolean; api: boolean }[]>`
      SELECT c.relname AS name,
             coalesce('security_invoker=true' = ANY(c.reloptions), false) AS invoker,
             has_table_privilege('app_api', c.oid, 'SELECT') AS api
        FROM pg_class c
       WHERE c.relname IN ('v_likes_received', 'v_unread_counts') ORDER BY c.relname`;
    expect([...rows]).toEqual([
      { name: 'v_likes_received', invoker: true, api: true },
      { name: 'v_unread_counts', invoker: true, api: true },
    ]);
  });

  const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest();
  const story = (sql: postgres.Sql | postgres.TransactionSql, first: string, second: string) =>
    sql<{ outcome: string; reference: string; id: string }[]>`
      SELECT outcome, reference, ids.id::text AS id
        FROM (SELECT uuid_v7() AS id) ids,
             submit_story(ids.id, uuid_v7(), uuid_v7(),
               ${JSON.stringify({ partner1_name: 'Ada', partner1_email: `${first}@example.test`, partner2_name: 'Obi', how_you_met: 'At a wedding.', locale: 'en' })}::text::jsonb,
               '\\x01'::bytea, '\\x02'::bytea, ${sha(`${first}@example.test`)}, ${sha(`${second}@example.test`)},
               ${sha(randomBytes(32).toString('base64url'))}, ${sha(randomBytes(32).toString('base64url'))},
               NULL, NULL)`;

  test('submit_story: the two partners must hold different tokens (22023)', async () => {
    const same = sha('one token');
    const code = await owner`
      SELECT * FROM submit_story(gen_random_uuid(), gen_random_uuid(), gen_random_uuid(),
        ${JSON.stringify({ partner1_name: 'A', partner1_email: 'a@example.test', partner2_name: 'B', how_you_met: 'x', locale: 'en' })}::text::jsonb,
        '\\x00'::bytea, '\\x00'::bytea, ${sha('a')}, ${sha('b')}, ${same}, ${same}, NULL, NULL)`
      .then(() => 'ok')
      .catch((error: { code?: string }) => error.code);
    expect(code).toBe('22023');
  });

  test('submit_story: two shares naming one address at once: the second waits, then is suppressed with a fresh reference', async () => {
    const run = randomUUID().slice(0, 8);
    const second = postgres(url ?? '', { max: 1, onnotice: () => {} });
    const written: string[] = [];
    try {
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let later: Promise<{ outcome: string; reference: string }> | undefined;
      await owner.begin(async (tx) => {
        const [first] = await story(tx, `ada.${run}`, `obi.${run}`);
        expect(first!.outcome).toBe('submitted');
        written.push(first!.id);
        // The other share starts while this one is uncommitted: it must wait for the lock.
        later = story(second, `new.${run}`, `obi.${run}`).then((rows) => rows[0]!);
        const raced = await Promise.race([
          later.then(() => 'finished'),
          new Promise((resolve) => setTimeout(() => resolve('waiting'), 300)),
        ]);
        expect(raced).toBe('waiting');
        release();
      });
      await held;
      const result = await later!;
      expect(result.outcome).toBe('suppressed');
      expect(result.reference).toMatch(/^W-\d+$/);
      const [taken] = await owner<{ n: number }[]>`
        SELECT count(*)::int AS n FROM contact_submissions WHERE reference = ${result.reference}`;
      expect(taken!.n).toBe(0);
    } finally {
      await second.end();
      await owner`DELETE FROM contact_submissions WHERE id = ANY(${written}::uuid[])`;
    }
  });
});
