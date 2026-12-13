import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0096_profile_media_hide_hold.sql and its roles.sql grants
// (MOD-04-API-followup-media-hide-reorder, P-0478, TRX-272; GAP-MOD04-21) on a real database: the
// three slot functions take the member's media lock before reading a row, so a console hide made
// under that lock survives a member reorder that waited for it; a plan hide (plan_lapsed,
// pending_upgrade) comes back when the member removes a photo and adds it again, unless its
// deletion date has passed; and only the functions write the record of it. Fixtures are written
// as the worker (BYPASSRLS); every row is synthetic, member statements are rolled back unless a
// test says otherwise, and the members are removed again.
const urls = {
  api: process.env.DATABASE_URL,
  admin: process.env.ADMIN_DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
  migration: process.env.DATABASE_MIGRATION_URL,
};
const ready = databaseReady(urls);
const connect = (url: string | undefined, max = 1) =>
  postgres(url ?? '', { max, onnotice: () => {} });
const api = connect(urls.api, 2);
const admin = connect(urls.admin);
const worker = connect(urls.worker, 2);
const owner = connect(urls.migration);

type Tx = postgres.TransactionSql;
const made: string[] = [];

class Rollback extends Error {}
/** One transaction on `on`, with the member context set when given; always rolled back. */
const rolledBack = async <T>(
  on: postgres.Sql,
  memberId: string | null,
  run: (tx: Tx) => Promise<T>,
): Promise<T> => {
  let value: T | undefined;
  await on
    .begin(async (tx) => {
      if (memberId) await tx`SELECT set_config('app.user_id', ${memberId}, true)`;
      value = await run(tx);
      throw new Rollback();
    })
    .catch((error: unknown) => {
      if (!(error instanceof Rollback)) throw error;
    });
  return value as T;
};
const asMember = <T>(memberId: string, run: (tx: Tx) => Promise<T>) =>
  rolledBack(api, memberId, run);
/**
 * The member's statements as app_api in a rolled-back owner transaction, so the test can also read
 * profile_media_removed_hides (which app_api cannot) between them: see `recordOf`.
 */
const asMemberSeenByOwner = <T>(memberId: string, run: (tx: Tx) => Promise<T>) =>
  rolledBack(owner, memberId, async (tx) => {
    await tx`SET LOCAL ROLE app_api`;
    return run(tx);
  });

/** 'ok', or the SQLSTATE the statement was refused with; in a savepoint, so the tx goes on. */
const attempt = async (tx: Tx, run: (inner: Tx) => PromiseLike<unknown>): Promise<string> => {
  try {
    await tx.savepoint(async (inner) => {
      await run(inner);
    });
    return 'ok';
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
};

const append = (tx: Tx, member: string, media: string) =>
  tx`SELECT append_profile_media(${member}, ${media})`;
const remove = (tx: Tx, member: string, media: string) =>
  tx`SELECT remove_profile_media(${member}, ${media})`;
const reorder = (tx: Tx, member: string, ids: string[], main: string) =>
  tx`SELECT reorder_profile_media(${member}, 'photo'::media_kind_t, ${ids}::uuid[], ${main}::uuid)`;

/** One slot's hide as the member reads it. */
const hideOf = async (tx: Tx | postgres.Sql, member: string, media: string) =>
  (
    await tx<{ reason: string | null; until: string | null }[]>`
      SELECT hidden_reason AS reason,
             to_char(hidden_until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS') AS until
        FROM profile_media WHERE user_id = ${member} AND media_id = ${media}`
  ).map((row) => ({ ...row }))[0];
/**
 * The recorded plan hide of a removed photo, read as the owner: inside `asMemberSeenByOwner` it
 * steps out of app_api for the read and back in after it.
 */
const recordOf = async (tx: Tx | postgres.Sql, media: string, member = true) => {
  if (member) await tx`RESET ROLE`;
  const rows = await tx<{ reason: string; until: string | null }[]>`
    SELECT hidden_reason AS reason,
           to_char(hidden_until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS') AS until
      FROM profile_media_removed_hides WHERE media_id = ${media}`;
  if (member) await tx`SET LOCAL ROLE app_api`;
  return rows.map((row) => ({ ...row }))[0];
};

const newMember = async () => {
  const [row] = await worker<{ id: string }[]>`
    INSERT INTO users (email, first_name, role, status)
    VALUES (${`p0478-${randomUUID()}@example.test`}, 'Synthetic', 'BASIC', 'active') RETURNING id`;
  made.push(row!.id);
  // Letters only: a run of digits in a nickname is refused as contact details (ck_profiles_nickname_contact).
  await worker`
    INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
    VALUES (${row!.id}, ${`Synth ${randomUUID()
      .replace(/[^a-f]/g, '')
      .slice(0, 12)}`},
            DATE '1995-01-01', 'man', 'women', 'long_term')`;
  return row!.id;
};

const newPhoto = async (user: string, status = 'active') => {
  const [row] = await worker<{ id: string }[]>`
    INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status, face_match,
                              moderation_status)
    VALUES (${user}, 'photo', ${`u/${user}/${randomUUID()}`}, 'image/jpeg', 10,
            ${status}::media_status_t, 'match', 'approved')
    RETURNING id`;
  return row!.id;
};

const slot = async (
  user: string,
  media: string,
  position: number,
  options: { main?: boolean; hidden?: string; until?: string } = {},
) => {
  await worker`
    INSERT INTO profile_media (user_id, media_id, kind, position, is_main, hidden_reason, hidden_until)
    VALUES (${user}, ${media}, 'photo', ${position}, ${options.main ?? false},
            ${options.hidden ?? null}, ${options.until ? `${options.until}Z` : null}::timestamptz)`;
};

const FUTURE = '2099-03-01T00:00:00';
const PAST = '2020-03-01T00:00:00';

let a: string; // the acting member
let b: string; // another member
let p: string[]; // a's photos: main, shown, plan_lapsed (future), pending_upgrade, plan_lapsed (past), moderation-hidden asset with a plan hide, member hide
let bPhoto: string;

beforeAll(async () => {
  if (!ready) return;
  [a, b] = [await newMember(), await newMember()];
  p = [];
  for (let i = 0; i < 5; i += 1) p.push(await newPhoto(a));
  p.push(await newPhoto(a, 'hidden'));
  await slot(a, p[0]!, 1, { main: true });
  await slot(a, p[1]!, 2);
  await slot(a, p[2]!, 3, { hidden: 'plan_lapsed', until: FUTURE });
  await slot(a, p[3]!, 4, { hidden: 'pending_upgrade' });
  await slot(a, p[4]!, 5, { hidden: 'plan_lapsed', until: PAST });
  await slot(a, p[5]!, 6, { hidden: 'plan_lapsed', until: FUTURE });
  p.push(await newPhoto(a));
  await slot(a, p[6]!, 7, { hidden: 'member' });
  bPhoto = await newPhoto(b);
});

afterAll(async () => {
  if (ready && made.length > 0) await worker`DELETE FROM users WHERE id = ANY(${made})`;
  await Promise.all([api.end(), admin.end(), worker.end(), owner.end()]);
}, 120_000);

describe.skipIf(!ready)('0096 · the media lock in the slot functions', () => {
  test('each slot function waits for a transaction holding the member’s media lock', async () => {
    const waits: Record<string, boolean> = {};
    const calls: Record<string, (tx: Tx) => PromiseLike<unknown>> = {
      reorder: (tx) => reorder(tx, a, [p[0]!, p[2]!, p[1]!, p[3]!, p[4]!, p[5]!, p[6]!], p[0]!),
      append: (tx) => append(tx, a, randomUUID()),
      remove: (tx) => remove(tx, a, p[1]!),
    };
    for (const [name, call] of Object.entries(calls)) {
      let release: () => void = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      let locked: () => void = () => {};
      const lockTaken = new Promise<void>((resolve) => (locked = resolve));
      const holder = worker.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`media:${a}`}, 0))`;
        locked();
        await held;
      });
      await lockTaken;
      const member = rolledBack(api, a, async (tx) => {
        const [me] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        const done = attempt(tx, call);
        // The member's call is waiting on the advisory lock while the holder keeps it.
        let waiting = false;
        for (let i = 0; i < 50 && !waiting; i += 1) {
          await Bun.sleep(20);
          const [row] = await owner<{ n: number }[]>`
            SELECT count(*)::int AS n FROM pg_locks
             WHERE pid = ${me!.pid} AND locktype = 'advisory' AND NOT granted`;
          waiting = row!.n === 1;
        }
        waits[name] = waiting;
        release();
        await done;
      });
      await Promise.all([holder, member]);
    }
    expect(waits).toEqual({ reorder: true, append: true, remove: true });
  });

  test('a console hide made under the lock survives the member reorder that waited for it', async () => {
    const member = await newMember();
    const photos = [await newPhoto(member), await newPhoto(member), await newPhoto(member)];
    await slot(member, photos[0]!, 1, { main: true });
    await slot(member, photos[1]!, 2);
    await slot(member, photos[2]!, 3);
    let released = false;
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked: () => void = () => {};
    const lockTaken = new Promise<void>((resolve) => (locked = resolve));
    // The console's decision: the member's media lock first, then the slot hide (moderation store).
    const console = worker.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`media:${member}`}, 0))`;
      locked();
      await tx`
          UPDATE profile_media SET hidden_reason = 'moderation'
           WHERE user_id = ${member} AND media_id = ${photos[2]!}`;
      await held;
    });
    await lockTaken;
    const reordered = rolledBack(api, member, async (tx) => {
      await reorder(tx, member, [photos[0]!, photos[2]!, photos[1]!], photos[0]!);
      // The reorder returns only once the console's transaction has let the lock go.
      return { waited: released, hide: await hideOf(tx, member, photos[2]!) };
    });
    await Bun.sleep(200);
    released = true;
    release();
    const [seen] = await Promise.all([reordered, console]);
    expect(seen).toEqual({ waited: true, hide: { reason: 'moderation', until: null } });
  });
});

describe.skipIf(!ready)('0096 · a plan hide survives remove and add again', () => {
  test('plan_lapsed before its date and pending_upgrade come back with their reason and date', async () => {
    const seen = await asMemberSeenByOwner(a, async (tx) => {
      await remove(tx, a, p[2]!);
      await remove(tx, a, p[3]!);
      const recorded = {
        lapsed: await recordOf(tx, p[2]!),
        upgrade: await recordOf(tx, p[3]!),
      };
      await append(tx, a, p[2]!);
      await append(tx, a, p[3]!);
      return {
        recorded,
        lapsed: await hideOf(tx, a, p[2]!),
        upgrade: await hideOf(tx, a, p[3]!),
        cleared: [await recordOf(tx, p[2]!), await recordOf(tx, p[3]!)],
      };
    });
    expect(seen).toEqual({
      recorded: {
        lapsed: { reason: 'plan_lapsed', until: FUTURE },
        upgrade: { reason: 'pending_upgrade', until: null },
      },
      lapsed: { reason: 'plan_lapsed', until: FUTURE },
      upgrade: { reason: 'pending_upgrade', until: null },
      cleared: [undefined, undefined],
    });
  });

  test('past its deletion date the photo is refused (MP015) and the record stays for the purge', async () => {
    const seen = await asMemberSeenByOwner(a, async (tx) => {
      await remove(tx, a, p[4]!);
      return {
        add: await attempt(tx, (i) => append(i, a, p[4]!)),
        slot: await hideOf(tx, a, p[4]!),
        record: await recordOf(tx, p[4]!),
      };
    });
    expect(seen).toEqual({
      add: 'MP015',
      slot: undefined,
      record: { reason: 'plan_lapsed', until: PAST },
    });
  });

  test('an asset hidden by moderation comes back as a moderation hide', async () => {
    const seen = await asMemberSeenByOwner(a, async (tx) => {
      await remove(tx, a, p[5]!);
      await append(tx, a, p[5]!);
      return { slot: await hideOf(tx, a, p[5]!), record: await recordOf(tx, p[5]!) };
    });
    expect(seen).toEqual({ slot: { reason: 'moderation', until: null }, record: undefined });
  });

  test('a shown slot or a member hide leaves no record', async () => {
    const seen = await asMemberSeenByOwner(a, async (tx) => {
      await remove(tx, a, p[1]!);
      await remove(tx, a, p[6]!);
      const recorded = { shown: await recordOf(tx, p[1]!), member: await recordOf(tx, p[6]!) };
      await append(tx, a, p[1]!);
      await append(tx, a, p[6]!);
      return { recorded, shown: await hideOf(tx, a, p[1]!), member: await hideOf(tx, a, p[6]!) };
    });
    expect(seen).toEqual({
      recorded: { shown: undefined, member: undefined },
      shown: { reason: null, until: null },
      member: { reason: null, until: null },
    });
  });

  test('a slot holding another member’s photo records nothing for it', async () => {
    // Only a BYPASSRLS writer can make such a slot (0077 keeps a member to their own media).
    await slot(a, bPhoto, 8, { hidden: 'plan_lapsed', until: FUTURE });
    try {
      const seen = await asMemberSeenByOwner(a, async (tx) => {
        await remove(tx, a, bPhoto);
        return recordOf(tx, bPhoto);
      });
      expect(seen).toBeUndefined();
    } finally {
      await worker`DELETE FROM profile_media WHERE user_id = ${a} AND media_id = ${bPhoto}`;
    }
  });
});

describe.skipIf(!ready)('0096 · profile_media_removed_hides', () => {
  test('only the slot functions write it: no app login inserts; the worker reads and purges', async () => {
    const insert = (i: Tx) => i`
      INSERT INTO profile_media_removed_hides (media_id, user_id, hidden_reason)
      VALUES (${p[1]!}, ${a}, 'plan_lapsed')`;
    const member = await asMember(a, async (tx) => ({
      read: await attempt(tx, (i) => i`SELECT 1 FROM profile_media_removed_hides`),
      insert: await attempt(tx, insert),
    }));
    const console = await rolledBack(admin, null, async (tx) => ({
      read: await attempt(tx, (i) => i`SELECT 1 FROM profile_media_removed_hides`),
      insert: await attempt(tx, insert),
    }));
    const purge = await rolledBack(worker, null, async (tx) => ({
      read: await attempt(tx, (i) => i`SELECT 1 FROM profile_media_removed_hides`),
      purge: await attempt(tx, (i) => i`DELETE FROM profile_media_removed_hides WHERE false`),
      insert: await attempt(tx, insert),
    }));
    const [table] = await owner<{ rls: boolean }[]>`
      SELECT relrowsecurity AS rls FROM pg_class WHERE relname = 'profile_media_removed_hides'`;
    expect({ member, console, purge, rls: table!.rls }).toEqual({
      member: { read: '42501', insert: '42501' },
      console: { read: '42501', insert: '42501' },
      purge: { read: 'ok', purge: 'ok', insert: '42501' },
      rls: true,
    });
  });

  test('a record goes with its photo and with its member', async () => {
    const seen = await rolledBack(owner, null, async (tx) => {
      await tx`
        INSERT INTO profile_media_removed_hides (media_id, user_id, hidden_reason)
        VALUES (${p[1]!}, ${a}, 'plan_lapsed'), (${bPhoto}, ${b}, 'pending_upgrade')`;
      await tx`DELETE FROM media_assets WHERE id = ${p[1]!}`;
      await tx`DELETE FROM users WHERE id = ${b}`;
      return [await recordOf(tx, p[1]!, false), await recordOf(tx, bPhoto, false)];
    });
    expect(seen).toEqual([undefined, undefined]);
  });
});
