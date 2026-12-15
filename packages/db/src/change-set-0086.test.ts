import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0086_profile_media_reorder.sql and its roles.sql grants
// (MOD-04-DB-followup-media-reorder, P-0469, TRX-259; GAP-MOD04-19) on a real database: the member
// API (app_api) writes profile_media only through reorder_profile_media(), append_profile_media()
// and remove_profile_media(), each slot keeps the hide it was stored with, and every refusal has
// its own SQLSTATE. Fixtures are written as the worker (BYPASSRLS); every row is synthetic,
// member statements are rolled back and the members are removed again.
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

const reorder = (
  tx: Tx,
  member: string,
  kind: string,
  ids: (string | null)[],
  main: string | null,
) =>
  tx`SELECT reorder_profile_media(${member}, ${kind}::media_kind_t, ${ids}::uuid[], ${main}::uuid)`;
const append = (tx: Tx, member: string, media: string) =>
  tx`SELECT append_profile_media(${member}, ${media})`;
const remove = (tx: Tx, member: string, media: string) =>
  tx`SELECT remove_profile_media(${member}, ${media})`;

interface Slot {
  media_id: string;
  kind: string;
  position: number;
  is_main: boolean;
  hidden_reason: string | null;
  hidden_until: string | null;
  created_at: string;
}
/** The member's slots by kind and position, as the member reads them. */
const slotsOf = async (tx: Tx, member: string): Promise<Slot[]> =>
  (
    await tx<Slot[]>`
      SELECT media_id::text AS media_id, kind::text AS kind, position, is_main, hidden_reason,
             to_char(hidden_until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS') AS hidden_until,
             to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') AS created_at
        FROM profile_media WHERE user_id = ${member} ORDER BY kind, position`
  ).map((row) => ({ ...row }));
const idsOf = (slots: Slot[], kind: string) =>
  slots.filter((s) => s.kind === kind).map((s) => s.media_id);
/** media id → its hide and creation time, the parts a rewrite must keep. */
const keptOf = (slots: Slot[]) =>
  Object.fromEntries(
    slots.map((s) => [s.media_id, [s.hidden_reason, s.hidden_until, s.created_at]] as const),
  );

const newMember = async (name: string) => {
  const [row] = await worker<{ id: string }[]>`
    INSERT INTO users (email, first_name, role, status)
    VALUES (${`p0469-${randomUUID()}@example.test`}, 'Synthetic', 'BASIC', 'active') RETURNING id`;
  made.push(row!.id);
  // Letters only: a run of digits in a nickname is refused as contact details (ck_profiles_nickname_contact).
  await worker`
    INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
    VALUES (${row!.id}, ${`Synth ${name} ${randomUUID()
      .replace(/[^a-f]/g, '')
      .slice(0, 10)}`}, DATE '1995-01-01', 'man', 'women',
            'long_term')`;
  return row!.id;
};

const newMedia = async (user: string, kind: string, status: string, deleted = false) => {
  const active = status === 'active';
  const [row] = await worker<{ id: string }[]>`
    INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, duration_ms, status,
                              face_match, moderation_status, deleted_at)
    VALUES (${user}, ${kind}::media_kind_t, ${`u/${user}/${randomUUID()}`},
            ${kind === 'photo' ? 'image/jpeg' : kind === 'clip' ? 'video/mp4' : 'audio/mp4'}, 10,
            ${kind === 'photo' ? null : 5000}, ${status}::media_status_t,
            ${active ? 'match' : 'pending'}::face_match_t,
            ${active ? 'approved' : 'pending'}::moderation_status_t,
            ${deleted ? new Date() : null})
    RETURNING id`;
  return row!.id;
};

const slot = async (
  user: string,
  media: string,
  kind: string,
  position: number,
  options: { main?: boolean; hidden?: string; until?: string } = {},
) => {
  await worker`
    INSERT INTO profile_media (user_id, media_id, kind, position, is_main, hidden_reason, hidden_until)
    VALUES (${user}, ${media}, ${kind}::media_kind_t, ${position}, ${options.main ?? false},
            ${options.hidden ?? null}, ${options.until ? `${options.until}Z` : null}::timestamptz)`;
};

const UNTIL_MOD = '2027-01-10T09:00:00';
const UNTIL_LAPSE = '2027-03-01T00:00:00';

let a: string; // the acting member
let b: string; // another member
let f: string; // a member whose 20 photo positions are full
let p: string[]; // a's photo slots 1..6: main, moderation, plan_lapsed, pending_upgrade, member, shown
let c: string[]; // a's clip slots 1..2: shown, moderation
let free: Record<
  'processing' | 'clip' | 'hidden' | 'quarantine' | 'rejected' | 'deleted' | 'voice',
  string
>;
let bPhoto: string;
let fExtra: string;

beforeAll(async () => {
  if (!ready) return;
  [a, b, f] = [await newMember('a'), await newMember('b'), await newMember('f')];
  p = [];
  for (let i = 0; i < 6; i += 1) p.push(await newMedia(a, 'photo', 'active'));
  await slot(a, p[0]!, 'photo', 1, { main: true });
  await slot(a, p[1]!, 'photo', 2, { hidden: 'moderation', until: UNTIL_MOD });
  await slot(a, p[2]!, 'photo', 3, { hidden: 'plan_lapsed', until: UNTIL_LAPSE });
  await slot(a, p[3]!, 'photo', 4, { hidden: 'pending_upgrade' });
  await slot(a, p[4]!, 'photo', 5, { hidden: 'member' });
  await slot(a, p[5]!, 'photo', 6);
  c = [await newMedia(a, 'clip', 'active'), await newMedia(a, 'clip', 'active')];
  await slot(a, c[0]!, 'clip', 1);
  await slot(a, c[1]!, 'clip', 2, { hidden: 'moderation', until: UNTIL_MOD });
  free = {
    processing: await newMedia(a, 'photo', 'processing'),
    clip: await newMedia(a, 'clip', 'processing'),
    hidden: await newMedia(a, 'photo', 'hidden'),
    quarantine: await newMedia(a, 'photo', 'quarantine'),
    rejected: await newMedia(a, 'photo', 'rejected'),
    deleted: await newMedia(a, 'photo', 'processing', true),
    voice: await newMedia(a, 'voice_prompt', 'active'),
  };
  bPhoto = await newMedia(b, 'photo', 'active');
  await slot(b, bPhoto, 'photo', 1, { main: true });
  for (let i = 1; i <= 20; i += 1) {
    await slot(f, await newMedia(f, 'photo', 'active'), 'photo', i, { main: i === 1 });
  }
  fExtra = await newMedia(f, 'photo', 'processing');
}, 120_000);

afterAll(async () => {
  if (ready && made.length > 0) await worker`DELETE FROM users WHERE id = ANY(${made})`;
  await Promise.all([api.end(), worker.end(), owner.end()]);
}, 120_000);

describe.skipIf(!ready)('0086 · reorder_profile_media', () => {
  test('a reorder keeps every hide, its date and the creation time; positions follow the list', async () => {
    const order = [p[0]!, p[4]!, p[3]!, p[2]!, p[1]!, p[5]!];
    const seen = await asMember(a, async (tx) => {
      const before = await slotsOf(tx, a);
      await reorder(tx, a, 'photo', order, p[0]!);
      await reorder(tx, a, 'clip', [c[1]!, c[0]!], null);
      return { before, after: await slotsOf(tx, a) };
    });
    expect(idsOf(seen.after, 'photo')).toEqual(order);
    expect(idsOf(seen.after, 'clip')).toEqual([c[1]!, c[0]!]);
    expect(seen.after.filter((s) => s.kind === 'photo').map((s) => s.position)).toEqual([
      1, 2, 3, 4, 5, 6,
    ]);
    expect(keptOf(seen.after)).toEqual(keptOf(seen.before));
    expect(Object.fromEntries(seen.after.map((s) => [s.media_id, s.hidden_reason]))).toMatchObject({
      [p[1]!]: 'moderation',
      [p[2]!]: 'plan_lapsed',
      [p[3]!]: 'pending_upgrade',
      [p[4]!]: 'member',
      [c[1]!]: 'moderation',
    });
    expect(seen.after.filter((s) => s.is_main).map((s) => s.media_id)).toEqual([p[0]!]);
  });

  test('the main photo moves to the shown photo named first; the old main loses it', async () => {
    const after = await asMember(a, async (tx) => {
      await reorder(tx, a, 'photo', [p[5]!, p[1]!, p[2]!, p[3]!, p[4]!, p[0]!], p[5]!);
      return slotsOf(tx, a);
    });
    expect(after.filter((s) => s.is_main).map((s) => [s.media_id, s.position])).toEqual([
      [p[5]!, 1],
    ]);
    expect(after.find((s) => s.media_id === p[0])).toMatchObject({ position: 6, is_main: false });
  });

  test('a kind with no slots takes an empty list', async () => {
    const after = await asMember(b, async (tx) => {
      await reorder(tx, b, 'clip', [], null);
      return slotsOf(tx, b);
    });
    expect(after.map((s) => s.media_id)).toEqual([bPhoto]);
  });

  test('a list that is not exactly the kind’s slots is refused (MP001)', async () => {
    const rest = [p[1]!, p[2]!, p[3]!, p[4]!, p[5]!];
    const seen = await asMember(a, async (tx) => ({
      missing: await attempt(tx, (i) => reorder(i, a, 'photo', [p[0]!, ...rest.slice(1)], p[0]!)),
      extra: await attempt(tx, (i) =>
        reorder(i, a, 'photo', [p[0]!, ...rest, randomUUID()], p[0]!),
      ),
      foreign: await attempt(tx, (i) =>
        reorder(i, a, 'photo', [p[0]!, ...rest.slice(1), bPhoto], p[0]!),
      ),
      unslotted: await attempt(tx, (i) =>
        reorder(i, a, 'photo', [p[0]!, ...rest.slice(1), free.processing], p[0]!),
      ),
      otherKind: await attempt(tx, (i) =>
        reorder(i, a, 'photo', [p[0]!, ...rest.slice(1), c[0]!], p[0]!),
      ),
      repeated: await attempt(tx, (i) =>
        reorder(i, a, 'photo', [p[0]!, p[1]!, p[1]!, p[3]!, p[4]!, p[5]!], p[0]!),
      ),
      withNull: await attempt(tx, (i) =>
        reorder(i, a, 'photo', [p[0]!, ...rest.slice(1), null], p[0]!),
      ),
      empty: await attempt(tx, (i) => reorder(i, a, 'photo', [], null)),
      unchanged: await slotsOf(tx, a),
    }));
    const { unchanged, ...codes } = seen;
    expect(codes).toEqual({
      missing: 'MP001',
      extra: 'MP001',
      foreign: 'MP001',
      unslotted: 'MP001',
      otherKind: 'MP001',
      repeated: 'MP001',
      withNull: 'MP001',
      empty: 'MP001',
    });
    expect(idsOf(unchanged, 'photo')).toEqual(p);
  });

  test('each main-photo rule has its own refusal (MP002–MP006)', async () => {
    const all = [p[0]!, p[1]!, p[2]!, p[3]!, p[4]!, p[5]!];
    const seen = await asMember(a, async (tx) => ({
      notInList: await attempt(tx, (i) => reorder(i, a, 'photo', all, free.processing)),
      onClip: await attempt(tx, (i) => reorder(i, a, 'clip', [c[0]!, c[1]!], c[0]!)),
      notFirst: await attempt(tx, (i) =>
        reorder(i, a, 'photo', [p[5]!, ...all.slice(0, 5)], p[0]!),
      ),
      // An array whose subscripts start at 0: "first" is the first element, not subscript 1.
      zeroBased: await attempt(
        tx,
        (i) => i`
          SELECT reorder_profile_media(${a}, 'photo',
                   ${`[0:5]={${[p[5]!, ...all.slice(0, 5)].join(',')}}`}::uuid[], ${p[0]!}::uuid)`,
      ),
      hidden: await attempt(tx, (i) =>
        reorder(i, a, 'photo', [p[1]!, p[0]!, p[2]!, p[3]!, p[4]!, p[5]!], p[1]!),
      ),
      dropped: await attempt(tx, (i) => reorder(i, a, 'photo', all, null)),
    }));
    expect(seen).toEqual({
      notInList: 'MP002',
      onClip: 'MP003',
      notFirst: 'MP004',
      zeroBased: 'MP004',
      hidden: 'MP005',
      dropped: 'MP006',
    });
  });
});

describe.skipIf(!ready)('0086 · append_profile_media', () => {
  test('the member’s own asset takes the next position of its kind, never main, with no hide', async () => {
    const after = await asMember(a, async (tx) => {
      await append(tx, a, free.processing);
      await append(tx, a, free.clip);
      return slotsOf(tx, a);
    });
    expect(after.find((s) => s.media_id === free.processing)).toMatchObject({
      kind: 'photo',
      position: 7,
      is_main: false,
      hidden_reason: null,
      hidden_until: null,
    });
    // The next position of its own kind: a's clips hold 1 and 2.
    expect(after.find((s) => s.media_id === free.clip)).toMatchObject({
      kind: 'clip',
      position: 3,
      is_main: false,
      hidden_reason: null,
    });
  });

  test('an asset hidden by moderation comes back with a moderation hide', async () => {
    const after = await asMember(a, async (tx) => {
      await append(tx, a, free.hidden);
      return slotsOf(tx, a);
    });
    expect(after.find((s) => s.media_id === free.hidden)).toMatchObject({
      position: 7,
      hidden_reason: 'moderation',
    });
  });

  test('another member’s, unslotted, unready, slotted or overflowing media is refused', async () => {
    const seen = await asMember(a, async (tx) => ({
      foreign: await attempt(tx, (i) => append(i, a, bPhoto)),
      unknown: await attempt(tx, (i) => append(i, a, randomUUID())),
      voice: await attempt(tx, (i) => append(i, a, free.voice)),
      quarantine: await attempt(tx, (i) => append(i, a, free.quarantine)),
      rejected: await attempt(tx, (i) => append(i, a, free.rejected)),
      deleted: await attempt(tx, (i) => append(i, a, free.deleted)),
      slotted: await attempt(tx, (i) => append(i, a, p[5]!)),
    }));
    const full = await asMember(f, (tx) => attempt(tx, (i) => append(i, f, fExtra)));
    expect({ ...seen, full }).toEqual({
      foreign: 'MP010',
      unknown: 'MP010',
      voice: 'MP011',
      quarantine: 'MP012',
      rejected: 'MP012',
      deleted: 'MP012',
      slotted: 'MP013',
      full: 'MP014',
    });
  });
});

describe.skipIf(!ready)('0086 · remove_profile_media', () => {
  test('a hidden slot may be removed by its member; the rest keep their hides through the close-up', async () => {
    const seen = await asMember(a, async (tx) => {
      const before = await slotsOf(tx, a);
      await remove(tx, a, p[1]!);
      await reorder(tx, a, 'photo', [p[0]!, p[2]!, p[3]!, p[4]!, p[5]!], p[0]!);
      return { before, after: await slotsOf(tx, a) };
    });
    expect(idsOf(seen.after, 'photo')).toEqual([p[0]!, p[2]!, p[3]!, p[4]!, p[5]!]);
    const { [p[1]!]: gone, ...kept } = keptOf(seen.before);
    expect(gone).toEqual(['moderation', UNTIL_MOD, expect.any(String)]);
    expect(keptOf(seen.after)).toEqual(kept);
  });

  test('the main photo, another member’s slot and no slot are refused', async () => {
    const seen = await asMember(a, async (tx) => ({
      main: await attempt(tx, (i) => remove(i, a, p[0]!)),
      foreign: await attempt(tx, (i) => remove(i, a, bPhoto)),
      unslotted: await attempt(tx, (i) => remove(i, a, free.processing)),
    }));
    expect(seen).toEqual({ main: 'MP021', foreign: 'MP020', unslotted: 'MP020' });
  });
});

describe.skipIf(!ready)('0086 · the caller check and the closed table', () => {
  test('acting for another member, or with no member context, is refused (42501)', async () => {
    const mismatch = await asMember(b, async (tx) => ({
      reorder: await attempt(tx, (i) => reorder(i, a, 'clip', [c[0]!, c[1]!], null)),
      append: await attempt(tx, (i) => append(i, a, free.processing)),
      remove: await attempt(tx, (i) => remove(i, a, p[5]!)),
    }));
    const noContext = await rolledBack(api, null, async (tx) => ({
      reorder: await attempt(tx, (i) => reorder(i, a, 'clip', [c[0]!, c[1]!], null)),
      append: await attempt(tx, (i) => append(i, a, free.processing)),
      remove: await attempt(tx, (i) => remove(i, a, p[5]!)),
    }));
    // The owner (migrations, owner-run checks) passes the guard with no member context.
    const asOwner = await rolledBack(owner, null, async (tx) => ({
      reorder: await attempt(tx, (i) => reorder(i, a, 'clip', [c[1]!, c[0]!], null)),
      append: await attempt(tx, (i) => append(i, a, free.processing)),
      remove: await attempt(tx, (i) => remove(i, a, p[5]!)),
    }));
    const refused = { reorder: '42501', append: '42501', remove: '42501' };
    expect({ mismatch, noContext, asOwner }).toEqual({
      mismatch: refused,
      noContext: refused,
      asOwner: { reorder: 'ok', append: 'ok', remove: 'ok' },
    });
  });

  test('the member API cannot insert or delete a slot directly, even its own (42501)', async () => {
    const seen = await asMember(a, async (tx) => ({
      insert: await attempt(
        tx,
        (i) => i`
          INSERT INTO profile_media (user_id, media_id, kind, position, is_main, hidden_reason)
          VALUES (${a}, ${free.processing}, 'photo', 7, false, NULL)`,
      ),
      deleteHidden: await attempt(
        tx,
        (i) => i`DELETE FROM profile_media WHERE media_id = ${p[1]!}`,
      ),
      deleteAll: await attempt(tx, (i) => i`DELETE FROM profile_media WHERE user_id = ${a}`),
      update: await attempt(
        tx,
        (i) => i`UPDATE profile_media SET hidden_reason = NULL WHERE media_id = ${p[1]!}`,
      ),
    }));
    expect(seen).toEqual({
      insert: '42501',
      deleteHidden: '42501',
      deleteAll: '42501',
      update: '42501',
    });
  });

  test('definer with a pinned search_path, EXECUTE for the member API only; read policies alone', async () => {
    const functions = await owner<
      { name: string; ok: boolean; api: boolean; admin: boolean; worker: boolean; pub: boolean }[]
    >`
      SELECT p.proname AS name,
             p.prosecdef AND p.proconfig @> ARRAY['search_path=public, pg_temp'] AS ok,
             has_function_privilege('app_api', p.oid, 'EXECUTE') AS api,
             has_function_privilege('app_admin_api', p.oid, 'EXECUTE') AS admin,
             has_function_privilege('app_worker', p.oid, 'EXECUTE') AS worker,
             EXISTS (SELECT 1 FROM aclexplode(p.proacl) x WHERE x.grantee = 0) AS pub
        FROM pg_proc p
       WHERE p.proname IN ('reorder_profile_media', 'append_profile_media', 'remove_profile_media')
       ORDER BY p.proname`;
    const policies = await owner<{ policyname: string; cmd: string }[]>`
      SELECT policyname, cmd FROM pg_policies WHERE tablename = 'profile_media' ORDER BY policyname`;
    const [grants] = await owner<
      { ins: boolean; del: boolean; sel: boolean; workerDel: boolean }[]
    >`
      SELECT has_table_privilege('app_api', 'profile_media', 'INSERT') AS ins,
             has_table_privilege('app_api', 'profile_media', 'DELETE') AS del,
             has_table_privilege('app_api', 'profile_media', 'SELECT') AS sel,
             has_table_privilege('app_worker', 'profile_media', 'DELETE') AS "workerDel"`;
    const granted = { ok: true, api: true, admin: false, worker: false, pub: false };
    expect({ functions: [...functions], policies: [...policies], grants }).toEqual({
      functions: [
        { name: 'append_profile_media', ...granted },
        { name: 'remove_profile_media', ...granted },
        { name: 'reorder_profile_media', ...granted },
      ],
      policies: [
        { policyname: 'profile_media_own_read', cmd: 'SELECT' },
        { policyname: 'profile_media_shown_read', cmd: 'SELECT' },
      ],
      grants: { ins: false, del: false, sel: true, workerDel: true },
    });
  });
});
