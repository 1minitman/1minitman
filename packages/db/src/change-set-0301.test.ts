import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { databaseReady, withSharedTablesLock } from './test-env';

// Proves migration 0301_privacy_fixes.sql (P-1032, TRX-808) on a real database: the deck's radius
// is never below 2 km (a stored 1 km behaves as 2), the `member.location` rate policy, Direct Specs
// refused to an Incognito member who has not liked the sender and to one under a discovery
// restriction exactly as to a hidden one, delete_message() refused after a block, in a closed or a
// hidden conversation exactly as send_message() is there, and that a second run changes nothing.
// Members are written as the worker (BYPASSRLS) at a random spot in the Southern Ocean, so no other
// run's members are within the viewer's distance; member calls are rolled back.
const urls = {
  api: process.env.DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
  migration: process.env.DATABASE_MIGRATION_URL,
};
const ready = databaseReady(urls);
const connect = (url: string | undefined) => postgres(url ?? '', { max: 1, onnotice: () => {} });
const api = connect(urls.api);
const worker = connect(urls.worker);
const owner = connect(urls.migration);
const MIGRATION = readFileSync(
  join(import.meta.dir, '..', 'migrations', '0301_privacy_fixes.sql'),
  'utf8',
);

type Tx = postgres.TransactionSql;
const made: string[] = [];

class Rollback extends Error {}
const rolledBack = async <T>(sql: postgres.Sql, run: (tx: Tx) => Promise<T>): Promise<T> => {
  let value: T | undefined;
  await sql
    .begin(async (tx) => {
      value = await run(tx);
      throw new Rollback();
    })
    .catch((error: unknown) => {
      if (!(error instanceof Rollback)) throw error;
    });
  return value as T;
};

/** One member API transaction with the member context set; always rolled back. */
const asMember = <T>(memberId: string, run: (tx: Tx) => Promise<T>): Promise<T> =>
  rolledBack(api, async (tx) => {
    await tx`SELECT set_config('app.user_id', ${memberId}, true)`;
    return run(tx);
  });

/** 'ok', or the SQLSTATE and message it was refused with; in a savepoint, so the tx goes on. */
const refusal = async (tx: Tx, run: (inner: Tx) => PromiseLike<unknown>): Promise<string> => {
  try {
    await tx.savepoint(async (inner) => {
      await run(inner);
    });
    return 'ok';
  } catch (error) {
    const { code, message } = error as { code?: string; message?: string };
    return `${code} ${message}`;
  }
};

/** A nickname of letters only, new each time. */
const nickname = () =>
  `Priv ${randomUUID()
    .replaceAll('-', '')
    .slice(0, 8)
    .replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)]!)}`;

// A random spot far south, where no other test puts anyone; ~0.009° of latitude is 1 km.
const LAT = -55 - Math.random() * 5;
const LON = -170 + Math.random() * 340;

/** An active member with a profile, `km` north of the spot (null: no point). */
const person = async (
  p: { gender?: 'man' | 'woman'; interestedIn?: 'men' | 'women'; km?: number | null } = {},
) => {
  const [row] = await worker<{ id: string }[]>`
    INSERT INTO users (email, first_name, role, status, last_active_at)
    VALUES (${`p1032-${randomUUID()}@example.test`}, 'Synthetic', 'BASIC', 'active', now())
    RETURNING id::text AS id`;
  const id = row!.id;
  made.push(id);
  const km = p.km === undefined ? 0 : p.km;
  await worker`
    INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention, location,
                          country)
    VALUES (${id}, ${nickname()},
            current_date - interval '30 years 10 days', ${p.gender ?? 'man'}::gender_t,
            ${p.interestedIn ?? 'women'}::interest_t, 'long_term'::intention_t,
            ${km === null ? null : `SRID=4326;POINT(${LON} ${LAT + km * 0.009})`}::geography, 'NG')`;
  return id;
};

const like = (actor: string, target: string) => worker`
  INSERT INTO reactions (actor_id, target_id, kind, client_reaction_id)
  VALUES (${actor}, ${target}, 'like'::reaction_t, ${randomUUID()})`;

const restrict = (userId: string, scope: string) => worker`
  INSERT INTO account_restrictions (user_id, kind, scope, source, reason_code)
  VALUES (${userId}, 'restricted', ${`{${scope}}`}::text[], 'moderator', 'test')`;

afterAll(async () => {
  if (ready && made.length > 0) {
    await owner`DELETE FROM account_restrictions WHERE user_id = ANY(${made})`;
    await worker`DELETE FROM reaction_history WHERE actor_id = ANY(${made}) OR target_id = ANY(${made})`;
    // Conversations cascade into messages, as users do: both wait for partition DDL (40P01).
    await withSharedTablesLock(async () => {
      await worker`DELETE FROM conversations WHERE user_a = ANY(${made}) OR user_b = ANY(${made})`;
      await worker`DELETE FROM users WHERE id = ANY(${made})`;
    });
  }
  await Promise.all([api.end(), worker.end(), owner.end()]);
}, 120_000);

describe.skipIf(!ready)('0301 · privacy fixes (P-1032)', () => {
  let viewer: string;
  let atOneAndAHalf: string;
  let atThree: string;

  beforeAll(async () => {
    if (!ready) return;
    viewer = await person({ gender: 'woman', interestedIn: 'men', km: 0 });
    await worker`
      INSERT INTO partner_preferences (user_id, show_me, age_min, age_max, max_distance_km,
                                       intentions, active_this_week)
      VALUES (${viewer}, 'men'::interest_t, 18, 99, 1, '{long_term}'::intention_t[], false)`;
    atOneAndAHalf = await person({ km: 1.5 });
    atThree = await person({ km: 3 });
  });

  test('the radius floor: a stored 1 km behaves as 2, so a member 1.5 km away is in the deck and one 3 km away is not', async () => {
    const ids = await asMember(viewer, (tx) =>
      tx<{ user_id: string }[]>`
        SELECT user_id::text AS user_id FROM discovery_candidates(${viewer}, 'for_you', 50, false)`.then(
        (rows) => rows.map((r) => r.user_id),
      ),
    );
    expect(ids).toContain(atOneAndAHalf);
    expect(ids).not.toContain(atThree);
    // The stored value is left as the member saved it.
    const [saved] = await owner<{ km: number }[]>`
      SELECT max_distance_km AS km FROM partner_preferences WHERE user_id = ${viewer}`;
    expect(Number(saved!.km)).toBe(1);
  });

  test('member.location: 20 an hour per member, no lockout, active', async () => {
    const [row] = await owner<Record<string, unknown>[]>`
      SELECT scope, max_requests, window_seconds, lockout_seconds, applies_to, is_active
        FROM rate_limit_policies WHERE key = 'member.location'`;
    expect({ ...row }).toEqual({
      scope: 'account',
      max_requests: 20,
      window_seconds: 3600,
      lockout_seconds: null,
      applies_to: 'PUT /v1/me/location',
      is_active: true,
    });
  });

  test('send_direct_spec: an Incognito target who has not liked the sender, or one under a discovery restriction, is refused as a hidden one', async () => {
    const sender = await person();
    const hidden = await person({ gender: 'woman', interestedIn: 'men' });
    await worker`UPDATE profiles SET is_hidden = true WHERE user_id = ${hidden}`;
    const incognito = await person({ gender: 'woman', interestedIn: 'men' });
    await worker`UPDATE profiles SET incognito = true WHERE user_id = ${incognito}`;
    const incognitoLiked = await person({ gender: 'woman', interestedIn: 'men' });
    await worker`UPDATE profiles SET incognito = true WHERE user_id = ${incognitoLiked}`;
    await like(incognitoLiked, sender);
    const restricted = await person({ gender: 'woman', interestedIn: 'men' });
    await restrict(restricted, 'discovery');
    const otherScope = await person({ gender: 'woman', interestedIn: 'men' });
    await restrict(otherScope, 'group_posts');
    const plain = await person({ gender: 'woman', interestedIn: 'men' });
    const send = (target: string) =>
      asMember(sender, (tx) =>
        refusal(
          tx,
          (inner) => inner`
            SELECT * FROM send_direct_spec(${sender}, ${target}, 'Hello there', NULL, NULL, false,
                                           NULL, NULL, 14)`,
        ),
      );
    expect({
      hidden: await send(hidden),
      incognito: await send(incognito),
      restricted: await send(restricted),
      incognitoLiked: await send(incognitoLiked),
      otherScope: await send(otherScope),
      plain: await send(plain),
    }).toEqual({
      hidden: 'P0002 unreachable',
      incognito: 'P0002 unreachable',
      restricted: 'P0002 unreachable',
      incognitoLiked: 'ok',
      otherScope: 'ok',
      plain: 'ok',
    });
  });

  test('delete_message: refused after a block, in a closed conversation or one the sender hid, as send_message() is there', async () => {
    const me = await person();
    const conversation = async () => {
      const other = await person({ gender: 'woman', interestedIn: 'men' });
      const [low, high] = me < other ? [me, other] : [other, me];
      const [conv] = await worker<{ id: string }[]>`
        INSERT INTO conversations (kind, user_a, user_b, state)
        VALUES ('direct_spec', ${low}, ${high}, 'open') RETURNING id::text AS id`;
      await worker`
        INSERT INTO conversation_participants (conversation_id, user_id)
        VALUES (${conv!.id}, ${me}), (${conv!.id}, ${other})`;
      const [message] = await worker<{ id: string }[]>`
        INSERT INTO messages (conversation_id, sender_id, body)
        VALUES (${conv!.id}, ${me}, 'Synthetic') RETURNING id::text AS id`;
      return { id: conv!.id, other, message: message!.id };
    };
    const both = (c: { id: string; message: string }) =>
      asMember(me, async (tx) => ({
        delete: await refusal(
          tx,
          (inner) => inner`SELECT * FROM delete_message(${c.message}, ${me})`,
        ),
        send: await refusal(
          tx,
          (inner) => inner`
            SELECT * FROM send_message(${c.id}, ${me}, ${randomUUID()}, 'text', 'Again', NULL, NULL,
                                       NULL, 'clean', '{}', NULL)`,
        ),
      }));
    const open = await conversation();
    expect(await both(open)).toEqual({ delete: 'ok', send: 'ok' });
    const blocked = await conversation();
    await worker`
      INSERT INTO blocks (blocker_id, blocked_id, surface)
      VALUES (${blocked.other}, ${me}, 'chat_actions')`;
    const closed = await conversation();
    await worker`
      UPDATE conversations SET state = 'closed', closed_at = now(), closed_reason = 'declined'
       WHERE id = ${closed.id}`;
    const hidden = await conversation();
    await worker`
      UPDATE conversation_participants SET hidden_at = now()
       WHERE conversation_id = ${hidden.id} AND user_id = ${me}`;
    for (const c of [blocked, closed, hidden]) {
      expect(await both(c)).toEqual({ delete: '55000 not live', send: '55000 not live' });
    }
    const [kept] = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM messages
       WHERE id = ANY(${[blocked.message, closed.message, hidden.message]}::uuid[])
         AND deleted_at IS NULL`;
    expect(kept!.n).toBe(3);
  });

  test('the redefined functions keep their grants: app_api may run them, PUBLIC may not', async () => {
    const sigs = [
      'send_direct_spec(uuid, uuid, text, uuid, real, boolean, int, int, int)',
      'delete_message(uuid, uuid)',
      'discovery_candidates(uuid, text, integer, boolean)',
    ];
    for (const sig of sigs) {
      const [row] = await owner<{ api: boolean; public: boolean; definer: boolean }[]>`
        SELECT has_function_privilege('app_api', ${sig}, 'EXECUTE') AS api,
               EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) x
                        WHERE p.oid = ${sig}::regprocedure AND x.grantee = 0) AS public,
               (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = ${sig}::regprocedure) AS definer`;
      expect([sig, { ...row }]).toEqual([sig, { api: true, public: false, definer: true }]);
    }
  });

  test('a second run changes nothing: the functions, their grants and an edited policy value stay', async () => {
    const state = (tx: Tx) => tx<{ def: string; acl: string | null }[]>`
      SELECT md5(pg_get_functiondef(p.oid)) AS def, p.proacl::text AS acl FROM pg_proc p
       WHERE p.proname IN ('discovery_candidates', 'send_direct_spec', 'delete_message')
       ORDER BY p.proname`;
    const after = await rolledBack(owner, async (tx) => {
      // P-1034 (TRX-810): 0303 later replaces discovery_candidates, so the state to keep is the one
      // this file leaves: run it once to set it, then check a second run changes nothing.
      await tx.unsafe(MIGRATION);
      const before = [...(await state(tx))];
      await tx`UPDATE rate_limit_policies SET max_requests = 25 WHERE key = 'member.location'`;
      await tx.unsafe(MIGRATION);
      const [policy] = await tx<{ max: number; n: number }[]>`
        SELECT max(max_requests)::int AS max, count(*)::int AS n FROM rate_limit_policies
         WHERE key = 'member.location'`;
      return { before, after: [...(await state(tx))], policy: { ...policy } };
    });
    expect(after.after).toEqual(after.before);
    expect(after.before).toHaveLength(3);
    expect(after.policy).toEqual({ max: 25, n: 1 });
  });
});
