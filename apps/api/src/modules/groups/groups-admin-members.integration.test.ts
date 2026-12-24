import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { AdminGroupMembersPageSchema } from '@1minitman/contracts';
import { createDatabase, type Database } from '@1minitman/db';
import { setMemberRoleForTest } from '@1minitman/db/test-support';
import postgres from 'postgres';
import { ProblemError } from '../../platform/errors';
import { postgresGroupsAdminStore, type GroupsAdminActor } from './index';

// MOD-12-ADM-02 (P-0896; TRX-671) on PostgreSQL through the admin API login: A18's member list
// (`GET /admin/v1/groups/:id/members`). Owner first, then admins, then members, each oldest
// first (a request by its request time); filters by group role and membership status (the
// transfer picker asks for active admins); the member's nickname (null without a profile), tier
// and join time, and nothing they wrote (rule 22); keyset pages of 50 that neither skip nor repeat;
// the group's scope as the detail's (404 outside it, rule 21).

const adminUrl = process.env.ADMIN_DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const run = crypto.randomUUID().slice(0, 8);
const letters = (text: string) => text.replace(/[0-9]/g, (d) => 'abcdefghij'[Number(d)]!);
const ITEM_KEYS = ['joined_at', 'nickname', 'role', 'status', 'tier', 'user_id'];

describe.skipIf(!adminUrl || !ownerUrl)("A18 a group's members (P-0896)", () => {
  let database: Database;
  let owner: postgres.Sql;
  const users: string[] = [];
  let adminId = '';
  let n = 0;
  let ngCity = 0;

  const actorOf = (scopes: GroupsAdminActor['scopes']): GroupsAdminActor => ({
    context: { actorKind: 'admin', adminId, permissionKey: 'groups.moderate' },
    adminId,
    scopes,
  });
  const global = () => actorOf([{ kind: 'global', value: null }]);
  const store = () => postgresGroupsAdminStore(database);

  beforeAll(async () => {
    database = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local', max: 2 });
    owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
    const [admin] = await owner<{ id: string }[]>`
      INSERT INTO admin_users (email, full_name, display_name, status, password_hash, password_set_at)
      VALUES (${`gmembers.${run}@1minit.com`}, 'Synthetic Moderator', 'Groups mod', 'active',
              'synthetic-not-a-real-hash', now())
      RETURNING id::text AS id`;
    adminId = admin!.id;
    const [city] = await owner<{ id: number }[]>`
      SELECT id FROM cities WHERE country = 'NG' ORDER BY id LIMIT 1`;
    ngCity = city!.id;
  });

  afterAll(async () => {
    if (users.length > 0) {
      const groups = owner`SELECT id FROM groups WHERE owner_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM group_members WHERE group_id IN (${groups})`;
      await owner`DELETE FROM groups WHERE owner_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM profiles WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM entitlement_grants WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM role_history WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM users WHERE id = ANY(${users}::uuid[])
                   AND NOT EXISTS (SELECT 1 FROM moderation_cases c WHERE c.subject_user_id = users.id)`;
    }
    await owner`DELETE FROM admin_users WHERE id = ${adminId}::uuid`;
    await owner.end();
    await database.close();
  });

  /** A member; `tier` sets their own role; no profile leaves the nickname null. */
  const person = async (options: { tier?: 'ACTIVE' | 'CLASSIC'; profile?: boolean } = {}) => {
    n += 1;
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO users (email, country, status, first_name)
      VALUES (${`gmembers.${run}.${n}@example.test`}, 'NG', 'active', 'Ivy')
      RETURNING id::text AS id`;
    users.push(row!.id);
    if (options.profile ?? true) {
      await owner`
        INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
        VALUES (${row!.id}, ${`Gm${letters(run).slice(0, 6)}${letters(String(n))}`},
                DATE '1995-01-01', 'woman', 'men', 'long_term')`;
    }
    if (options.tier) {
      await setMemberRoleForTest(
        row!.id,
        options.tier === 'ACTIVE'
          ? { role: 'ACTIVE', grant: { source: 'badge' } }
          : { role: 'CLASSIC', plan: 'premium', verified: true },
        ownerUrl,
      );
    }
    return row!.id;
  };
  const nickname = async (id: string) =>
    (await owner<{ nickname: string }[]>`SELECT nickname FROM profiles WHERE user_id = ${id}`)[0]
      ?.nickname ?? null;

  const group = async (ownerId: string, city: number | null = ngCity) => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO groups (owner_id, name, status, join_rule, city_id, guidelines_accepted_at)
      VALUES (${ownerId}, ${letters(`Members ${run} ${n}`)}, 'active', 'public', ${city}, now())
      RETURNING id::text AS id`;
    await owner`
      INSERT INTO group_members (group_id, user_id, role, status, joined_at)
      VALUES (${row!.id}, ${ownerId}, 'owner', 'active', now() - interval '30 days')`;
    return row!.id;
  };
  /** A membership; `daysAgo` is when they joined (or asked, for a request). */
  const add = async (
    groupId: string,
    userId: string,
    role: 'admin' | 'member',
    status: 'active' | 'pending_approval' | 'left',
    daysAgo: number,
  ) => {
    const at = owner`now() - make_interval(days => ${daysAgo})`;
    if (status === 'pending_approval') {
      await owner`
        INSERT INTO group_members (group_id, user_id, role, status, requested_at)
        VALUES (${groupId}, ${userId}, ${role}, 'pending_approval', ${at})`;
    } else {
      await owner`
        INSERT INTO group_members (group_id, user_id, role, status, joined_at, left_at)
        VALUES (${groupId}, ${userId}, ${role}, ${status}, ${at},
                ${status === 'left' ? owner`now()` : null})`;
    }
  };
  const code = (pending: Promise<unknown>) =>
    pending.then(
      () => 'ok',
      (error: unknown) => (error instanceof ProblemError ? error.code : 'thrown'),
    );
  type Page = { items: Record<string, unknown>[]; next_cursor: string | null; has_more: boolean };
  const members = async (
    groupId: string,
    query: { role?: 'owner' | 'admin' | 'member'; status?: 'active'; cursor?: string } = {},
    actor = global(),
  ) => (await store().members(actor, groupId, query)) as Page;

  test('owner, then admins, then members, oldest first; nickname, tier and join time; no words', async () => {
    const ownerId = await person({ tier: 'CLASSIC' });
    const g = await group(ownerId);
    const [oldAdmin, newAdmin, oldMember, newMember, asking, gone, deleted] = [
      await person(),
      await person({ tier: 'ACTIVE' }),
      await person(),
      await person(),
      await person(),
      await person(),
      await person({ profile: false }),
    ];
    // Added out of order, so the order comes from the query.
    await add(g, newMember, 'member', 'active', 1);
    await add(g, newAdmin, 'admin', 'active', 2);
    await add(g, deleted, 'member', 'active', 3);
    await add(g, asking, 'member', 'pending_approval', 4);
    await add(g, oldAdmin, 'admin', 'active', 20);
    await add(g, gone, 'member', 'left', 10);
    await add(g, oldMember, 'member', 'active', 15);

    const page = await members(g);
    expect(AdminGroupMembersPageSchema.safeParse(page).success).toBe(true);
    expect(page.items.map((m) => [m.user_id, m.role, m.status])).toEqual([
      [ownerId, 'owner', 'active'],
      [oldAdmin, 'admin', 'active'],
      [newAdmin, 'admin', 'active'],
      [oldMember, 'member', 'active'],
      [gone, 'member', 'left'],
      [asking, 'member', 'pending_approval'],
      [deleted, 'member', 'active'],
      [newMember, 'member', 'active'],
    ]);
    expect(page).toMatchObject({ next_cursor: null, has_more: false });
    const byId = Object.fromEntries(page.items.map((m) => [m.user_id as string, m]));
    expect(byId[ownerId]).toMatchObject({ tier: 'CLASSIC', nickname: await nickname(ownerId) });
    expect(byId[newAdmin]!.tier).toBe('ACTIVE');
    expect(byId[deleted]!.nickname).toBeNull();
    expect(byId[asking]!.joined_at).toBeNull();
    expect(byId[oldMember]!.joined_at).toEqual(expect.stringMatching(/Z$/));
    for (const item of page.items) expect(Object.keys(item).sort()).toEqual(ITEM_KEYS);
  });

  test('the transfer picker: active admins only; each filter alone', async () => {
    const ownerId = await person();
    const g = await group(ownerId);
    const [admin, leftAdmin, member] = [await person(), await person(), await person()];
    await add(g, admin, 'admin', 'active', 5);
    await add(g, leftAdmin, 'admin', 'left', 6);
    await add(g, member, 'member', 'active', 7);
    expect(
      (await members(g, { role: 'admin', status: 'active' })).items.map((m) => m.user_id),
    ).toEqual([admin]);
    expect((await members(g, { role: 'admin' })).items.map((m) => m.user_id)).toEqual([
      leftAdmin,
      admin,
    ]);
    expect((await members(g, { status: 'active' })).items.map((m) => m.user_id)).toEqual([
      ownerId,
      admin,
      member,
    ]);
    expect((await members(g, { role: 'owner' })).items.map((m) => m.user_id)).toEqual([ownerId]);
  });

  test('pages of 50 that neither skip nor repeat; a cursor of another list is refused', async () => {
    const ownerId = await person();
    const g = await group(ownerId);
    const made = await owner<{ id: string }[]>`
      INSERT INTO users (email, country, status, first_name)
      SELECT ${`gmembers.${run}.bulk.`} || i || '@example.test', 'NG', 'active', 'Ivy'
        FROM generate_series(1, 54) AS i
      RETURNING id::text AS id`;
    users.push(...made.map((row) => row.id));
    // Every one joined at the same moment: the id alone orders them.
    await owner`
      INSERT INTO group_members (group_id, user_id, role, status, joined_at)
      SELECT ${g}::uuid, u.id, 'member', 'active', timestamptz '2026-12-01T10:00:00Z'
        FROM users u WHERE u.id = ANY(${made.map((row) => row.id)}::uuid[])`;
    const first = await members(g);
    expect(first.items).toHaveLength(50);
    expect(first.has_more).toBe(true);
    const second = await members(g, { cursor: first.next_cursor! });
    expect(second.items).toHaveLength(5);
    expect(second).toMatchObject({ next_cursor: null, has_more: false });
    const ids = [...first.items, ...second.items].map((m) => m.user_id as string);
    expect(new Set(ids).size).toBe(55);
    expect(ids[0]).toBe(ownerId);
    const bulk = ids.slice(1);
    expect(bulk).toEqual([...bulk].sort());
    const listCursor = Buffer.from(
      JSON.stringify({ v: 1, l: 'admin.groups', s: 'created_at:asc', t: 'n', k: '1', i: g }),
    ).toString('base64url');
    expect(await code(members(g, { cursor: listCursor }))).toBe('validation');
  });

  test("the detail's scope: a country or city that covers the group; 404 outside it or unknown", async () => {
    const ownerId = await person();
    const g = await group(ownerId);
    expect(await code(members(g, {}, actorOf([{ kind: 'country', value: 'NG' }])))).toBe('ok');
    expect(await code(members(g, {}, actorOf([{ kind: 'city', value: String(ngCity) }])))).toBe(
      'ok',
    );
    expect(await code(members(g, {}, actorOf([{ kind: 'country', value: 'GH' }])))).toBe(
      'not_found',
    );
    expect(await code(members(g, {}, actorOf([])))).toBe('not_found');
    expect(await code(members(crypto.randomUUID()))).toBe('not_found');
  });
});
