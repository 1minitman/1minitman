import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0299_nickname_not_first_name.sql (P-1030, TRX-806): N03's stored `{name}` (the
// D16 inbox rows and the queued deliveries) becomes the other member's nickname, sent deliveries
// and other templates are left alone, the n03/n04 catalogue notes say "nickname", and LG5's
// `meetup_share_view()` returns `match_nickname` (no `match_first_name`) with the grants it had.
// The file runs on rows seeded in an owner transaction that is always rolled back, from 0142's
// function, and then a second time, which changes nothing.

const url = process.env.DATABASE_MIGRATION_URL;
const ready = databaseReady({ DATABASE_MIGRATION_URL: url });
const owner = postgres(url ?? '', { max: 1, onnotice: () => {} });
afterAll(() => owner.end());

const migration = readFileSync(
  new URL('../migrations/0299_nickname_not_first_name.sql', import.meta.url),
  'utf8',
);
/** 0142's `meetup_share_view()`: its section from the DROP to the REVOKE, verbatim. */
const share0142 = (() => {
  const text = readFileSync(
    new URL('../migrations/0142_meetup_access.sql', import.meta.url),
    'utf8',
  );
  const from = text.indexOf('DROP FUNCTION IF EXISTS meetup_share_view(sha256_hash);');
  const end = 'REVOKE ALL ON FUNCTION meetup_share_view(sha256_hash) FROM PUBLIC;';
  return text.slice(from, text.indexOf(end) + end.length);
})();

class Rollback extends Error {}
type Tx = postgres.TransactionSql;

const rolledBack = async <T>(body: (tx: Tx) => Promise<T>): Promise<T> => {
  let value: T | undefined;
  try {
    await owner.begin(async (tx) => {
      value = await body(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  return value as T;
};

const TOKEN = Buffer.alloc(32, 29);
const HOUR = 3_600_000;
const run = crypto.randomUUID().slice(0, 8);
let n = 0;

/** A member with a legal first name and a different nickname. */
const person = async (tx: Tx, first: string, nickname: string) => {
  n += 1;
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO users (email, first_name, country, is_verified, verified_at)
    VALUES (${`p1030.${run}.${n}@example.test`}, ${first}, 'NG', true, now())
    RETURNING id::text AS id`;
  await tx`
    INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
    VALUES (${row!.id}, ${nickname}, DATE '1995-01-01', 'woman', 'men', 'long_term')`;
  return row!.id;
};

/** Two members, their match, and the N03 rows 0299 reads, as the old code wrote them. */
const seed = async (tx: Tx) => {
  const ada = await person(tx, 'Ada', 'Starfish');
  const bisi = await person(tx, 'Bisi', 'Moonbeam');
  const [a, b] = ada < bisi ? [ada, bisi] : [bisi, ada];
  const [match] = await tx<{ id: string }[]>`
    INSERT INTO matches (user_a, user_b, kind, intro_expires_at)
    VALUES (${a}, ${b}, 'match', now() + interval '1 day') RETURNING id::text AS id`;
  const params = (name: string, matchId: string | null = match!.id) =>
    JSON.stringify({ name, hours: 24, ...(matchId ? { match_id: matchId } : {}) });
  const inbox = async (user: string, code: string, json: string) => {
    const [row] = await tx<{ id: string }[]>`
      INSERT INTO inbox_items (user_id, template_code, params, deep_link)
      VALUES (${user}, ${code}, ${json}::text::jsonb, '/matches/x') RETURNING id::text AS id`;
    return row!.id;
  };
  const queued = async (user: string, code: string, json: string, status = 'queued') => {
    const [row] = await tx<{ id: string }[]>`
      INSERT INTO notifications (user_id, template_code, channel, locale, params, dedupe_key, status)
      VALUES (${user}, ${code}, 'push', 'en', ${json}::text::jsonb, ${`p1030:${crypto.randomUUID()}`},
              ${status}::delivery_status_t)
      RETURNING id::text AS id`;
    return row!.id;
  };
  return {
    match: match!.id,
    inbox: {
      ada: await inbox(ada, 'N03', params('Bisi')),
      bisi: await inbox(bisi, 'N03', params('Ada')),
      noMatch: await inbox(ada, 'N03', params('Bisi', null)),
      otherTemplate: await inbox(ada, 'N05', params('Bisi')),
    },
    notifications: {
      queued: await queued(ada, 'N03', params('Bisi')),
      batched: await queued(bisi, 'N03', params('Ada'), 'batched'),
      throttled: await queued(ada, 'N03', params('Bisi'), 'throttled'),
      sent: await queued(ada, 'N03', params('Bisi'), 'sent'),
      otherTemplate: await queued(ada, 'N05', params('Bisi')),
    },
  };
};

type Seeded = Awaited<ReturnType<typeof seed>>;

/** Each seeded row's `params.name` and its tuple (a rewrite moves the tuple). */
const names = async (tx: Tx, s: Seeded) => {
  const of = async (table: 'inbox_items' | 'notifications', ids: Record<string, string>) => {
    const rows = await tx.unsafe<{ id: string; name: string; ctid: string }[]>(
      `SELECT id::text AS id, params ->> 'name' AS name, ctid::text AS ctid FROM ${table}
        WHERE id = ANY($1::uuid[])`,
      [Object.values(ids)],
    );
    const byId = new Map(rows.map((r) => [r.id, r]));
    return Object.fromEntries(
      Object.entries(ids).map(([key, id]) => [key, { ...byId.get(id)! }]),
    ) as Record<string, { id: string; name: string; ctid: string }>;
  };
  return {
    inbox: await of('inbox_items', s.inbox),
    notifications: await of('notifications', s.notifications),
  };
};

const just = (rows: Record<string, { name: string }>) =>
  Object.fromEntries(Object.entries(rows).map(([key, row]) => [key, row.name]));

/** The function's shape and rights, with the owner's role name blanked so runs compare. */
const shareFunction = async (tx: Tx) => {
  const [row] = await tx<
    {
      oid: number;
      args: string[];
      definer: boolean;
      config: string[] | null;
      volatile: string;
      acl: string[];
      comment: string | null;
      body: string;
    }[]
  >`
    SELECT p.oid::int AS oid, p.proargnames AS args, p.prosecdef AS definer,
           p.proconfig AS config, p.provolatile AS volatile,
           ARRAY(SELECT a::text FROM unnest(p.proacl) a ORDER BY 1) AS acl,
           obj_description(p.oid, 'pg_proc') AS comment, p.prosrc AS body
      FROM pg_proc p WHERE p.oid = to_regprocedure('meetup_share_view(sha256_hash)')`;
  return { ...row! };
};

const rights = async (tx: Tx) => {
  const [row] = await tx<Record<string, boolean>[]>`
    SELECT has_function_privilege('app_api', 'meetup_share_view(sha256_hash)', 'EXECUTE') AS api,
           has_function_privilege('app_worker', 'meetup_share_view(sha256_hash)', 'EXECUTE') AS worker,
           has_function_privilege('app_readonly', 'meetup_share_view(sha256_hash)', 'EXECUTE') AS readonly,
           EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) x
                    WHERE p.oid = to_regprocedure('meetup_share_view(sha256_hash)')
                      AND x.grantee = 0) AS public`;
  return { ...row! };
};

/** A live date between Ada and Bisi with Ada's share link: what LG5 shows, read as the API. */
const shareWorld = async (tx: Tx) => {
  const ada = await person(tx, 'Ada', 'Starfish');
  const bisi = await person(tx, 'Bisi', 'Moonbeam');
  const [venue] = await tx<{ id: string }[]>`
    INSERT INTO venues (name, area, category, location)
    VALUES ('Synthetic cafe', 'Lekki', 'cafe', 'SRID=4326;POINT(3.4219 6.4281)')
    RETURNING id::text AS id`;
  const [low, high] = ada < bisi ? [ada, bisi] : [bisi, ada];
  const [conversation] = await tx<{ id: string }[]>`
    INSERT INTO conversations (kind, user_a, user_b, state)
    VALUES ('direct_spec', ${low}, ${high}, 'open') RETURNING id::text AS id`;
  await tx`
    INSERT INTO conversation_participants (conversation_id, user_id)
    VALUES (${conversation!.id}, ${ada}), (${conversation!.id}, ${bisi})`;
  const ends = new Date(Date.now() + 2 * HOUR);
  const [date] = await tx<{ id: string }[]>`
    INSERT INTO meetups (kind, title, created_by, conversation_id, venue_id, starts_at, ends_at, status)
    VALUES ('date', 'Coffee', ${ada}, ${conversation!.id}, ${venue!.id},
            ${new Date(ends.getTime() - 2 * HOUR)}, ${ends}, 'scheduled')
    RETURNING id::text AS id`;
  const [contact] = await tx<{ id: string }[]>`
    INSERT INTO trusted_contacts (user_id, name, phone, status, opted_in_at)
    VALUES (${ada}, 'Sister', '+2348000000001', 'active', now()) RETURNING id::text AS id`;
  await tx`
    INSERT INTO meetup_shares (meetup_id, user_id, trusted_contact_id, token_hash, expires_at)
    VALUES (${date!.id}, ${ada}, ${contact!.id}, ${TOKEN}, ${new Date(ends.getTime() + 24 * HOUR)})`;
};

const viewAsApi = async (tx: Tx) => {
  await tx`SAVEPOINT v`;
  await tx`SELECT set_config('app.user_id', '', true)`;
  await tx`SET LOCAL ROLE app_api`;
  const rows = await tx<Record<string, unknown>[]>`SELECT * FROM meetup_share_view(${TOKEN})`;
  await tx`RESET ROLE`;
  await tx`RELEASE SAVEPOINT v`;
  return rows.map((r) => ({ ...r }));
};

describe.skipIf(!ready)('0299 · nicknames, never first names (P-1030)', () => {
  test('N03: inbox rows and unsent deliveries carry the other member’s nickname; sent rows, rows without a match and other templates are left; a second run changes nothing', async () => {
    const result = await rolledBack(async (tx) => {
      const s = await seed(tx);
      const before = await names(tx, s);
      // A later migration (0365) widened meetup_share_view(); 0142's function is what 0299 found.
      await tx.unsafe(share0142);
      await tx.unsafe(migration);
      const once = await names(tx, s);
      await tx.unsafe(migration);
      const twice = await names(tx, s);
      return { before, once, twice };
    });
    expect(just(result.before.inbox)).toEqual({
      ada: 'Bisi',
      bisi: 'Ada',
      noMatch: 'Bisi',
      otherTemplate: 'Bisi',
    });
    expect(just(result.once.inbox)).toEqual({
      ada: 'Moonbeam',
      bisi: 'Starfish',
      noMatch: 'Bisi',
      otherTemplate: 'Bisi',
    });
    expect(just(result.once.notifications)).toEqual({
      queued: 'Moonbeam',
      batched: 'Starfish',
      throttled: 'Moonbeam',
      sent: 'Bisi',
      otherTemplate: 'Bisi',
    });
    // A second run rewrites no row: every tuple is where the first run left it.
    expect(result.twice).toEqual(result.once);
  });

  test('N03: the other params are kept as they were', async () => {
    const params = await rolledBack(async (tx) => {
      const s = await seed(tx);
      await tx.unsafe(share0142);
      await tx.unsafe(migration);
      const [row] = await tx<{ params: Record<string, unknown> }[]>`
        SELECT params FROM inbox_items WHERE id = ${s.inbox.ada}`;
      return { params: row!.params, match: s.match };
    });
    expect(params.params).toEqual({ name: 'Moonbeam', hours: 24, match_id: params.match });
  });

  test('the n03.title and n04.title catalogue notes say nickname, not first name; the copy is unchanged', async () => {
    const rows = await owner<{ key: string; value: string; description: string }[]>`
      SELECT key, value, description FROM i18n_strings
       WHERE key IN ('n03.title', 'n04.title') AND locale = 'en' ORDER BY key`;
    expect(rows.map((r) => ({ ...r }))).toEqual([
      {
        key: 'n03.title',
        value: 'It’s a match with {name}',
        description: 'N03 push title (NT4): {name} the match’s nickname',
      },
      {
        key: 'n04.title',
        value: '{name} opened your 1-Minute Intro',
        description: 'N04 push title (NT4): {name} the other person’s nickname',
      },
    ]);
    // Keyed: no other note was touched (N05's still names the first name, for its own task).
    const [n05] = await owner<{ description: string }[]>`
      SELECT description FROM i18n_strings WHERE key = 'n05.title' AND locale = 'en'`;
    expect(n05!.description).toContain('first name');
  });

  test('meetup_share_view: from 0142’s function, the match’s nickname and no first name; the same rights as before; a second run changes nothing', async () => {
    const state = await rolledBack(async (tx) => {
      // 0142's function, with roles.sql's grant, as a database before 0299 has it.
      await tx.unsafe(share0142);
      await tx`GRANT EXECUTE ON FUNCTION meetup_share_view(sha256_hash) TO app_api`;
      const old = await shareFunction(tx);
      const oldRights = await rights(tx);
      await tx.unsafe(migration);
      const once = await shareFunction(tx);
      const onceRights = await rights(tx);
      await tx.unsafe(migration);
      const twice = await shareFunction(tx);
      await shareWorld(tx);
      const rows = await viewAsApi(tx);
      return { old, oldRights, once, onceRights, twice, rows };
    });
    expect(state.old.args).toContain('match_first_name');
    expect(state.once.args).toContain('match_nickname');
    expect(state.once.args).not.toContain('match_first_name');
    expect(state.once.args.filter((a) => a !== 'match_nickname')).toEqual(
      state.old.args.filter((a) => a !== 'match_first_name'),
    );
    // Grants: as before (PUBLIC none, the member API only), the ACL itself equal.
    expect(state.onceRights).toEqual(state.oldRights);
    expect(state.onceRights).toEqual({
      api: true,
      worker: false,
      readonly: false,
      public: false,
    });
    expect(state.once.acl).toEqual(state.old.acl);
    expect({
      definer: state.once.definer,
      config: state.once.config,
      v: state.once.volatile,
    }).toEqual({ definer: true, config: ['search_path=public, pg_temp'], v: 's' });
    expect(state.once.comment).toContain('nickname');
    // The second run keeps the same function (never dropped again) and changes nothing.
    expect(state.twice).toEqual(state.once);
    expect(state.rows).toHaveLength(1);
    expect(state.rows[0]).toMatchObject({ meetup_title: 'Coffee', match_nickname: 'Moonbeam' });
    expect(state.rows[0]).not.toHaveProperty('match_first_name');
    expect(JSON.stringify(state.rows)).not.toMatch(/Bisi/);
  });

  test('meetup_share_view as migrated: match_nickname in place of match_first_name, run by the member API only', async () => {
    const fn = await rolledBack((tx) => shareFunction(tx));
    expect(fn.args).toContain('match_nickname');
    expect(fn.args).not.toContain('match_first_name');
    expect(await rolledBack((tx) => rights(tx))).toEqual({
      api: true,
      worker: false,
      readonly: false,
      public: false,
    });
  });
});
