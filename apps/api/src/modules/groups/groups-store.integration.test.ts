import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withMemberTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import type { GroupListFilter, Position } from './application/groups-ports';
import { GROUPS_PAGE_SIZE } from './domain/groups';
import { createGroupsReads, groupsCodecs, postgresGroupsReader } from './index';

// MOD-12-API-02 (P-0534; rules 6, 8, 19, 23; TRX-321) on PostgreSQL through the member login, so
// 0135's row policies apply. Each list mode against its 0001 index (EXPLAIN), the listing rules,
// rule 19's blocked owners, keyset pages that neither skip nor repeat (equal keys included), and
// the read's 404s. Fixtures go in through the owner in this run's own cities, so other suites'
// groups never enter a page; they are deleted in afterAll.

const memberUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const run = crypto.randomUUID().slice(0, 8);
// Letters only: a group name may not carry a run of five digits (ck_groups_name_contact).
const word = `w${run.replace(/[0-9]/g, (d) => 'ghijklmnop'[Number(d)]!)}`;
// A random spot per run, far from any other suite's data.
const LAT = -(50 + Math.random() * 5);
const LON = 150 + Math.random() * 5;

describe.skipIf(!memberUrl || !ownerUrl)('the Groups reads on PostgreSQL', () => {
  let database: Database;
  let owner: postgres.Sql;
  const users: string[] = [];
  const cities: number[] = [];
  let n = 0;
  const reads = () =>
    createGroupsReads({
      reader: postgresGroupsReader(database),
      flags: { isOn: () => Promise.resolve(true) },
      codecs: groupsCodecs(),
    });

  const city = async () => {
    const [row] = await owner<{ id: number }[]>`
      INSERT INTO cities (country, name, ascii_name, centroid, timezone, market_status)
      VALUES ('NG', ${`Groups ${run} ${cities.length}`}, ${`groups-${run}-${cities.length}`},
              ST_SetSRID(ST_MakePoint(${LON}, ${LAT}), 4326)::geography, 'Africa/Lagos', 'live')
      RETURNING id`;
    cities.push(row!.id);
    return row!.id;
  };
  /** A point `km` east of the run's spot. */
  const point = (km: number) =>
    owner`ST_SetSRID(ST_MakePoint(${LON + km / (111.32 * Math.cos((LAT * Math.PI) / 180))}, ${LAT}), 4326)::geography`;
  const member = async (cityId: number | null, km: number | null = 0) => {
    n += 1;
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO users (email, country) VALUES (${`grp.${run}.${n}@example.test`}, 'NG')
      RETURNING id::text AS id`;
    const id = row!.id;
    users.push(id);
    await owner`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention, city_id,
                            location)
      VALUES (${id}, ${`Gr${n}x`}, current_date - interval '30 years', 'woman', 'men', 'long_term',
              ${cityId}, ${km === null ? null : point(km)})`;
    return id;
  };
  const group = async (
    ownerId: string,
    options: {
      city: number | null;
      name: string;
      members?: number;
      status?: string;
      joinRule?: string;
      topic?: string;
      km?: number | null;
      deleted?: boolean;
    },
  ) => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO groups (owner_id, name, description, status, join_rule, topic, city_id, location,
                          member_count, guidelines_accepted_at, deleted_at)
      VALUES (${ownerId}, ${options.name}, ${`About ${word}`}, ${options.status ?? 'active'},
              ${options.joinRule ?? 'public'}, ${options.topic ?? 'other'}, ${options.city},
              ${options.km === undefined || options.km === null ? null : point(options.km)},
              ${options.members ?? 1}, now(), ${options.deleted ? new Date() : null})
      RETURNING id::text AS id`;
    await owner`
      INSERT INTO group_members (group_id, user_id, role, status, joined_at)
      VALUES (${row!.id}, ${ownerId}, 'owner', 'active', now())`;
    return row!.id;
  };

  beforeAll(() => {
    database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local' });
    owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
  });
  afterAll(async () => {
    if (users.length > 0) {
      await owner`DELETE FROM group_members WHERE group_id IN
                    (SELECT id FROM groups WHERE owner_id = ANY(${users}::uuid[]))`;
      await owner`DELETE FROM group_rules WHERE group_id IN
                    (SELECT id FROM groups WHERE owner_id = ANY(${users}::uuid[]))`;
      await owner`DELETE FROM groups WHERE owner_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM blocks WHERE blocker_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM profiles WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM role_history WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
    }
    if (cities.length > 0) await owner`DELETE FROM cities WHERE id = ANY(${cities})`;
    await owner.end();
    await database.close();
  });

  test('browse, topic, search, near and mine: what is listed and in which order (rules 6, 8, 19)', async () => {
    const home = await city();
    const away = await city();
    const me = await member(home, 0);
    const other = await member(home);
    const blockedOwner = await member(home);
    await owner`INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${me}, ${blockedOwner}, 'group')`;
    const big = await group(other, { city: home, name: `Big ${word}`, members: 30, km: 3 });
    const small = await group(other, {
      city: home,
      name: `Small ${word}`,
      members: 5,
      km: 1,
      topic: 'music',
      joinRule: 'ask',
    });
    await group(other, {
      city: home,
      name: `Invite ${word}`,
      members: 40,
      km: 0.5,
      joinRule: 'invite',
    });
    await group(other, {
      city: home,
      name: `Review ${word}`,
      members: 50,
      status: 'pending_review',
      km: 0.5,
    });
    await group(other, { city: home, name: `Removed ${word}`, members: 50, status: 'removed' });
    await group(other, { city: home, name: `Gone ${word}`, members: 50, deleted: true });
    await group(blockedOwner, { city: home, name: `Blocked ${word}`, members: 60, km: 0.2 });
    const far = await group(other, {
      city: away,
      name: `Far ${word}`,
      members: 90,
      km: 20,
      topic: 'music',
    });
    const own = await group(me, {
      city: home,
      name: `Mine ${word}`,
      members: 1,
      status: 'pending_review',
    });
    await owner`
      INSERT INTO group_members (group_id, user_id, role, status, joined_at, unread_count, muted)
      VALUES (${small}, ${me}, 'member', 'active', now() - interval '1 day', 3, true)`;

    const groups = reads();
    const ids = async (query: Record<string, unknown>) =>
      (await groups.list(me, query)).items.map((g) => g.id);
    const smallCard = (await groups.list(me, {})).items.find((g) => g.id === small);
    expect({
      browse: await ids({}),
      topic: await ids({ topic: 'music' }),
      search: await ids({ q: word }),
      near: await ids({ near: true }),
      mine: await ids({ mine: true }),
      smallMy: smallCard?.my,
    }).toEqual({
      // The caller's city only, largest first: no invite-only, review, removed, deleted or
      // blocked owner's group.
      browse: [big, small],
      topic: [small],
      // A search crosses cities.
      search: [far, big, small],
      near: [small, big, far],
      // Active memberships, newest first: the caller's own group in review included.
      mine: [own, small],
      smallMy: {
        status: 'active',
        role: 'member',
        muted: true,
        unread_count: 3,
        last_read_at: null,
        joined_at: expect.any(String),
        requested_at: null,
      },
    });
    const near = (await groups.list(me, { near: true })).items;
    expect(near.map((g) => g.distance_km)).toEqual([1, 3, 20]);
  });

  test('rule 23: keyset pages neither skip nor repeat, equal keys included, in browse and near', async () => {
    const town = await city();
    const me = await member(town, 0);
    const host = await member(town);
    const made: string[] = [];
    for (let i = 0; i < GROUPS_PAGE_SIZE + 5; i += 1) {
      made.push(await group(host, { city: town, name: `Same ${word} ${i}`, members: 7, km: 2 }));
    }
    const groups = reads();
    const pages = async (query: Record<string, unknown>) => {
      const first = await groups.list(me, query);
      const second = await groups.list(me, { ...query, cursor: first.next_cursor ?? undefined });
      return {
        sizes: [first.items.length, second.items.length],
        more: [first.has_more, second.has_more],
        ids: [...first.items, ...second.items].map((g) => g.id),
      };
    };
    // Browse stays in this run's own city: the pages are exactly ours.
    const browse = await pages({});
    expect({ sizes: browse.sizes, more: browse.more, ids: new Set(browse.ids).size }).toEqual({
      sizes: [GROUPS_PAGE_SIZE, 5],
      more: [true, false],
      ids: made.length,
    });
    // Near crosses cities (other tests' groups may sit nearer): ours, all 25, each once, in order.
    const near = await pages({ near: true });
    const ours = near.ids.filter((id) => made.includes(id));
    expect({
      repeated: near.ids.length - new Set(near.ids).size,
      ours: new Set(ours).size,
      all: ours.length,
    }).toEqual({
      repeated: 0,
      ours: made.length,
      all: made.length,
    });
  });

  test('the read: invite-only for members and invitees, review for its owner, 404 for removed, deleted and blocked owners', async () => {
    const town = await city();
    const me = await member(town);
    const host = await member(town);
    const blockedOwner = await member(town);
    await owner`INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${blockedOwner}, ${me}, 'group')`;
    const listed = await group(host, { city: town, name: `Open ${word}` });
    const invited = await group(host, { city: town, name: `Quiet ${word}`, joinRule: 'invite' });
    await owner`INSERT INTO group_invites (group_id, inviter_id, invitee_id) VALUES (${invited}, ${host}, ${me})`;
    const closed = await group(host, { city: town, name: `Closed ${word}`, joinRule: 'invite' });
    const review = await group(host, {
      city: town,
      name: `Review ${word}`,
      status: 'pending_review',
    });
    const mineInReview = await group(me, {
      city: town,
      name: `Owned ${word}`,
      status: 'pending_review',
    });
    await owner`UPDATE groups SET review_note_key = 'groups.rename.contact', rename_requested_at = now() WHERE id = ${mineInReview}`;
    const removed = await group(host, { city: town, name: `Out ${word}`, status: 'removed' });
    const blocked = await group(blockedOwner, { city: town, name: `Theirs ${word}` });
    await owner`INSERT INTO group_rules (group_id, position, text) VALUES (${listed}, 1, 'Be kind')`;
    // A request to join: not in "mine" (active only), but the read shows it (coordinator).
    const asking = await group(host, { city: town, name: `Asking ${word}`, joinRule: 'ask' });
    await owner`
      INSERT INTO group_members (group_id, user_id, role, status, requested_at)
      VALUES (${asking}, ${me}, 'member', 'pending_approval', now())`;
    const groups = reads();
    const read = (id: string) =>
      groups.detail(me, id).then(
        (g) => g,
        (error: { code?: string }) => error.code,
      );
    const open = (await read(listed)) as { rules: unknown; review_note_key: unknown };
    const owned = (await read(mineInReview)) as { review_note_key: unknown };
    const requested = (await read(asking)) as { my: { status: string; requested_at: unknown } };
    const mine = (await groups.list(me, { mine: true })).items.map((g) => g.id);
    expect({
      rules: open.rules,
      openNote: open.review_note_key,
      invited: typeof (await read(invited)),
      closed: await read(closed),
      review: await read(review),
      ownedNote: owned.review_note_key,
      request: [requested.my.status, typeof requested.my.requested_at, mine.includes(asking)],
      removed: await read(removed),
      blocked: await read(blocked),
    }).toEqual({
      rules: [{ position: 1, text: 'Be kind' }],
      openNote: null,
      invited: 'object',
      closed: 'not_found',
      review: 'not_found',
      ownedNote: 'groups.rename.contact',
      request: ['pending_approval', 'string', false],
      removed: 'not_found',
      blocked: 'not_found',
    });
  });

  test('each mode reads its 0001 index (EXPLAIN on 6,000 analyzed groups, the default planner)', async () => {
    // Enough rows that the planner's own costs pick the index; nothing is switched off.
    const towns: number[] = [];
    for (let i = 0; i < 12; i += 1) towns.push(await city());
    const host = await member(null, null);
    const me = await member(towns[0]!, 0);
    await owner`
      INSERT INTO groups (owner_id, name, description, status, join_rule, topic, city_id, location,
                          member_count, guidelines_accepted_at)
      SELECT ${host}, 'Bulk group ' || to_hex(i),
             CASE WHEN i % 500 = 0 THEN ${`About ${word}`} ELSE 'About nothing much' END,
             (CASE WHEN i % 10 = 0 THEN 'pending_review' ELSE 'active' END)::group_status_t,
             (CASE WHEN i % 7 = 0 THEN 'invite' ELSE 'public' END)::group_join_rule_t,
             (ARRAY['food','music','books','faith','fitness','travel','sport','culture','other'])[1 + i % 9],
             (${`{${towns.join(',')}}`}::int[])[1 + i % 12],
             ST_SetSRID(ST_MakePoint(${LON} + (i % 97) * 0.01, ${LAT} + (i % 89) * 0.01), 4326)::geography,
             1 + i % 400, now()
        FROM generate_series(1, 6000) AS i`;
    await owner`
      INSERT INTO group_members (group_id, user_id, role, status, joined_at)
      SELECT id, ${host}, 'owner', 'active', now() FROM groups WHERE owner_id = ${host}`;
    await owner`
      INSERT INTO group_members (group_id, user_id, role, status, joined_at)
      SELECT id, ${me}, 'member', 'active', now() FROM groups
       WHERE owner_id = ${host} AND status = 'active' ORDER BY id LIMIT 3`;
    await owner`ANALYZE groups`;
    await owner`ANALYZE group_members`;
    await owner`ANALYZE profiles`;

    // The plans inside the definer: auto_explain reports each nested statement as a notice.
    const notes: string[] = [];
    const probe = postgres(ownerUrl!, { max: 1, onnotice: (n) => notes.push(String(n.message)) });
    // A next page from mid-list (member counts run 1 to 400), as a member paging down would ask.
    const after: Position = { key: '200', id: '0190a5a0-0000-7000-8000-000000000000' };
    const plan = async (filter: GroupListFilter, at?: Position) => {
      notes.length = 0;
      await probe.begin(async (tx) => {
        await tx.unsafe(`LOAD 'auto_explain'`);
        await tx.unsafe(`SET LOCAL auto_explain.log_min_duration = 0`);
        await tx.unsafe(`SET LOCAL auto_explain.log_nested_statements = on`);
        await tx.unsafe(`SET LOCAL auto_explain.log_level = 'notice'`);
        await tx`SELECT set_config('app.user_id', ${me}, true)`;
        await tx.unsafe('SET LOCAL ROLE app_api');
        await tx`SELECT * FROM list_groups(${me}::uuid, ${filter.mode}, ${filter.topic ?? null},
                                           ${filter.q ?? null}, ${at?.key ?? null},
                                           ${at?.id ?? null}::uuid, 21)`;
      });
      return [...new Set(notes.join('\n').match(/idx_[a-z_]+/g) ?? [])].sort();
    };
    const nextOf = (mode: string): Position =>
      mode === 'near'
        ? { ...after, key: '1000' }
        : mode === 'mine'
          ? { ...after, key: String(Date.now() * 1000) }
          : after;
    const seen: Record<string, string[][]> = {};
    try {
      for (const filter of [
        { mode: 'browse' },
        { mode: 'topic', topic: 'music' },
        { mode: 'search', q: word },
        { mode: 'near' },
        { mode: 'mine' },
      ] as GroupListFilter[]) {
        seen[filter.mode] = [await plan(filter), await plan(filter, nextOf(filter.mode))];
      }
    } finally {
      await probe.end();
    }
    const each = (mode: string, index: string | string[]) =>
      seen[mode]!.every((names) =>
        (Array.isArray(index) ? index : [index]).some((name) => names.includes(name)),
      );
    expect({
      browse: each('browse', 'idx_groups_city'),
      // topic: either city-led discover index serves it (both carry city_id first).
      topic: each('topic', ['idx_groups_topic', 'idx_groups_city']),
      search: each('search', 'idx_groups_search'),
      near: each('near', 'idx_groups_discover'),
      mine: each('mine', 'idx_group_members_user'),
      plans: seen,
    }).toMatchObject({ browse: true, topic: true, search: true, near: true, mine: true });
  });

  test('parity with 0135: every row list_groups returns is readable by the member under row security, and mine is their own memberships', async () => {
    const town = await city();
    const me = await member(town, 0);
    const host = await member(town);
    const blocker = await member(town);
    await owner`INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${blocker}, ${me}, 'group')`;
    const kinds = [
      { name: `Open ${word}`, km: 1 },
      { name: `Ask ${word}`, joinRule: 'ask', km: 1 },
      { name: `Invite ${word}`, joinRule: 'invite', km: 1 },
      { name: `Paused ${word}`, status: 'paused', km: 1 },
      { name: `Removed ${word}`, status: 'removed', km: 1 },
      { name: `Deleted ${word}`, deleted: true, km: 1 },
      { name: `Review ${word}`, status: 'pending_review', km: 1 },
    ];
    const ids: string[] = [];
    for (const kind of kinds) ids.push(await group(host, { city: town, ...kind }));
    ids.push(await group(blocker, { city: town, name: `Blocker ${word}`, km: 1 }));
    // Memberships: active in some, pending in one, left in another.
    await owner`
      INSERT INTO group_members (group_id, user_id, role, status, joined_at, requested_at, left_at)
      VALUES (${ids[0]!}, ${me}, 'member', 'active', now(), NULL, NULL),
             (${ids[2]!}, ${me}, 'member', 'active', now(), NULL, NULL),
             (${ids[3]!}, ${me}, 'member', 'active', now(), NULL, NULL),
             (${ids[4]!}, ${me}, 'member', 'active', now(), NULL, NULL),
             (${ids[1]!}, ${me}, 'member', 'pending_approval', NULL, now(), NULL),
             (${ids[6]!}, ${me}, 'member', 'left', now(), NULL, now())`;
    const listed = new Set<string>();
    const reader = postgresGroupsReader(database);
    for (const filter of [
      { mode: 'browse' },
      { mode: 'topic', topic: 'other' },
      { mode: 'search', q: word },
      { mode: 'near' },
      { mode: 'mine' },
    ] as GroupListFilter[]) {
      for (const row of await reader.list(me, filter, undefined, 50)) listed.add(row.id);
    }
    const ours = [...listed].filter((id) => ids.includes(id));
    const readable = await withMemberTx(database, me, async (tx) =>
      (
        (await tx.execute(
          sql`SELECT id::text AS id FROM groups WHERE id = ANY(${`{${ours.join(',')}}`}::uuid[])`,
        )) as unknown as { id: string }[]
      ).map((r) => r.id),
    );
    const mine = (await reader.list(me, { mode: 'mine' }, undefined, 50)).map((r) => r.id).sort();
    const ownRows = await withMemberTx(database, me, async (tx) =>
      (
        (await tx.execute(
          sql`SELECT gm.group_id::text AS id FROM group_members gm JOIN groups g ON g.id = gm.group_id
             WHERE gm.user_id = ${me}::uuid AND gm.status = 'active'
               AND g.status <> 'removed' AND g.deleted_at IS NULL AND NOT is_blocked_pair(${me}::uuid, g.owner_id)`,
        )) as unknown as { id: string }[]
      )
        .map((r) => r.id)
        .sort(),
    );
    expect({
      unreadable: ours.filter((id) => !readable.includes(id)),
      listedKinds: ids.map((id) => listed.has(id)),
      mine,
    }).toEqual({
      unreadable: [],
      // Open, Ask; Invite and Paused only through mine; never Removed, Deleted, Review (not mine)
      // or the blocker's group.
      listedKinds: [true, true, true, true, false, false, false, false],
      mine: ownRows,
    });
  });

  test('list_groups: only for the calling member, a known mode, a whole position, a capped page', async () => {
    const town = await city();
    const me = await member(town);
    const other = await member(town);
    const call = (
      who: string,
      args: { mode?: string; key?: string | null; id?: string | null; limit?: number },
    ) =>
      withMemberTx(
        database,
        me,
        async (tx) =>
          (
            (await tx.execute(
              sql`SELECT count(*)::int AS n FROM list_groups(${who}::uuid, ${args.mode ?? 'browse'}, NULL, NULL,
                                                         ${args.key ?? null}, ${args.id ?? null}::uuid, ${args.limit ?? 21})`,
            )) as unknown as { n: number }[]
          )[0]!.n,
      ).then(
        (n) => n,
        (error: { code?: string; cause?: { code?: string } }) => error.cause?.code ?? error.code,
      );
    for (let i = 0; i < 60; i += 1)
      await group(other, {
        city: town,
        name: `Many ${word} ${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}`,
      });
    expect({
      someoneElse: await call(other, {}),
      unknownMode: await call(me, { mode: 'everything' }),
      halfPosition: await call(me, { key: '5' }),
      capped: await call(me, { limit: 1000 }),
    }).toEqual({ someoneElse: '42501', unknownMode: '22023', halfPosition: '22023', capped: 51 });
  });

  test('review: list_groups for the caller only and app_api only; mine hides deleted groups and blocked owners; search pages once each; the read refuses removed and deleted groups', async () => {
    const town = await city();
    const me = await member(town, 0);
    const other = await member(town, 0);
    const host = await member(town);
    const blocker = await member(town);
    await owner`INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${me}, ${blocker}, 'group')`;
    // 1. Another member's list: the 0007 guard.
    const someoneElse = await withMemberTx(database, me, (tx) =>
      tx
        .transaction((sp) =>
          sp.execute(
            sql`SELECT * FROM list_groups(${other}::uuid, 'mine', NULL, NULL, NULL, NULL, 21)`,
          ),
        )
        .then(
          () => 'ok',
          (error: { code?: string; cause?: { code?: string } }) => error.cause?.code ?? error.code,
        ),
    );
    // 2, 3. mine: a soft-deleted group and a blocked owner's group are not listed.
    const kept = await group(host, { city: town, name: `Kept ${word}` });
    const gone = await group(host, { city: town, name: `Gone ${word}`, deleted: true });
    const theirs = await group(blocker, { city: town, name: `Theirs ${word}` });
    const removed = await group(me, { city: town, name: `Mine out ${word}`, status: 'removed' });
    for (const id of [kept, gone, theirs]) {
      await owner`
        INSERT INTO group_members (group_id, user_id, role, status, joined_at)
        VALUES (${id}, ${me}, 'member', 'active', now())`;
    }
    const mine = (await reads().list(me, { mine: true })).items.map((g) => g.id);
    // 4. search: 25 groups with one count, two pages, each once.
    const tag = `${word}s`;
    const made: string[] = [];
    for (let i = 0; i < GROUPS_PAGE_SIZE + 5; i += 1) {
      made.push(
        await group(host, {
          city: town,
          name: `Search ${tag} ${String.fromCharCode(97 + i)}`,
          members: 4,
        }),
      );
    }
    const first = await reads().list(other, { q: tag });
    const second = await reads().list(other, { q: tag, cursor: first.next_cursor ?? undefined });
    const pages = [...first.items, ...second.items].map((g) => g.id);
    // 5, 6. The read: a removed group for its owner, a deleted group for its member.
    const read = (who: string, id: string) =>
      reads()
        .detail(who, id)
        .then(
          () => 'ok',
          (error: { code?: string }) => error.code,
        );
    // 7. Only the member API may call list_groups.
    const roles = ['app_api', 'app_admin_api', 'app_worker', 'app_readonly', 'public'];
    const grants = await owner<{ role: string; ok: boolean }[]>`
      SELECT r AS role,
             has_function_privilege(r, 'list_groups(uuid, text, text, text, text, uuid, int)', 'EXECUTE') AS ok
        FROM unnest(${roles}::text[]) AS r`;
    expect({
      someoneElse,
      mine: { kept: mine.includes(kept), gone: mine.includes(gone), theirs: mine.includes(theirs) },
      search: {
        sizes: [first.items.length, second.items.length],
        repeated: pages.length - new Set(pages).size,
        all: made.every((id) => pages.includes(id)),
      },
      removedForOwner: await read(me, removed),
      deletedForMember: await read(me, gone),
      grants: grants.filter((g) => g.ok).map((g) => g.role),
    }).toEqual({
      someoneElse: '42501',
      mine: { kept: true, gone: false, theirs: false },
      search: { sizes: [GROUPS_PAGE_SIZE, 5], repeated: 0, all: true },
      removedForOwner: 'not_found',
      deletedForMember: 'not_found',
      grants: ['app_api'],
    });
  });
});
