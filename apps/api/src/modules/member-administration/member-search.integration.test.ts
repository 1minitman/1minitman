import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { adminRolePermissions, adminRoles, adminUserRoles, adminUsers } from '@1minitman/db/schema';
import { inArray, sql } from 'drizzle-orm';
import { IDENTIFIER_SEARCH_ACTION, memberSearchProvider } from './index';

// A04 global search's members (MOD-00-ADM-03, P-0893; coordinator, 24 Dec 2026) on PostgreSQL:
// a nickname prefix or an id's last 8 through the directory's own scope and where-clause; an
// email or phone finds nobody and writes no audit row. Every row is this run's own.

const url = process.env.ADMIN_DATABASE_URL;

describe.skipIf(!url)('the member search provider (P-0893)', () => {
  let database: Database;
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const admins: string[] = [];
  const roleIds: string[] = [];
  const members: string[] = [];
  let global: string;
  let ghana: string;
  let nigerian: string;
  let ghanaian: string;

  const makeAdmin = async (label: string, scope: { kind: string; value?: string }) =>
    withAdminTx(database, async (tx) => {
      const [role] = await tx
        .insert(adminRoles)
        .values({
          key: `t_ms_${label}_${letters}`,
          name: `Test ${label}`,
          description: 'A04 member search test role',
        })
        .returning({ id: adminRoles.id });
      roleIds.push(role!.id);
      await tx
        .insert(adminRolePermissions)
        .values({ roleId: role!.id, permissionKey: 'users.read' });
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `ms.${label}.${run}@1minit.com`,
          fullName: 'Synthetic Searcher',
          displayName: label,
          status: 'active',
          passwordHash: 'synthetic-not-a-real-hash',
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      await tx.insert(adminUserRoles).values({
        adminId: user!.id,
        roleId: role!.id,
        scopeKind: scope.kind as 'global',
        ...(scope.value ? { scopeValue: scope.value } : {}),
      });
      admins.push(user!.id);
      return user!.id;
    });

  const member = async (nickname: string, country: string) => {
    const [row] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, country) VALUES (${`${nickname.toLowerCase()}.${run}@example.test`}, ${country})
      RETURNING id::text AS id`);
    await database.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
      VALUES (${row!.id}::uuid, ${nickname}, DATE '1995-01-01', 'woman', 'men', 'long_term')`);
    members.push(row!.id);
    return row!.id;
  };

  const audits = async () => {
    const [row] = await database.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM admin_audit_log
       WHERE action = ${IDENTIFIER_SEARCH_ACTION} AND admin_id = ANY(${`{${admins.join(',')}}`}::uuid[])`);
    return row!.n;
  };

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 2 });
    global = await makeAdmin('global', { kind: 'global' });
    ghana = await makeAdmin('ghana', { kind: 'country', value: 'GH' });
    nigerian = await member(`Zq${letters}ada`, 'NG');
    ghanaian = await member(`Zq${letters}efua`, 'GH');
  });

  afterAll(async () => {
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
          const ids = sql`${`{${members.join(',')}}`}::uuid[]`;
          await tx.execute(sql`DELETE FROM profiles WHERE user_id = ANY(${ids})`);
          await tx.execute(sql`DELETE FROM users WHERE id = ANY(${ids})`);
          await tx.delete(adminUserRoles).where(inArray(adminUserRoles.adminId, admins));
          await tx
            .delete(adminRolePermissions)
            .where(inArray(adminRolePermissions.roleId, roleIds));
          await tx.delete(adminRoles).where(inArray(adminRoles.id, roleIds));
        }),
      url,
    );
    await database.close();
  });

  const search = (adminId: string, q: string) =>
    memberSearchProvider(database).search({ q, limit: 5, admin: { adminId } });

  test('is the members type under users.read', () => {
    const provider = memberSearchProvider(database);
    expect(provider.type).toBe('members');
    expect(provider.permission).toBe('users.read');
  });

  test('a nickname prefix and an id suffix find the member: nickname, …last 8 and country', async () => {
    const found = await search(global, `zq${letters}`);
    expect(found.map((item) => item.id).sort()).toEqual([nigerian, ghanaian].sort());
    expect(found.find((item) => item.id === nigerian)).toEqual({
      id: nigerian,
      title: `Zq${letters}ada`,
      subtitle: `…${nigerian.slice(-8)} · NG`,
      link: `/members/${nigerian}`,
    });
    const bySuffix = await search(global, ghanaian.slice(-8));
    expect(bySuffix.map((item) => item.id)).toContain(ghanaian);
  });

  test("the directory's own scope: a country holder finds only that country's members", async () => {
    expect((await search(ghana, `zq${letters}`)).map((item) => item.id)).toEqual([ghanaian]);
  });

  test('an email or a phone finds nobody and writes no audit row', async () => {
    const before = await audits();
    expect(await search(global, `Zq${letters}ada.${run}@example.test`)).toEqual([]);
    expect(await search(global, '+234 803 000 0123')).toEqual([]);
    expect(await audits()).toBe(before);
  });

  test('blank finds nobody', async () => {
    expect(await search(global, '   ')).toEqual([]);
  });
});
