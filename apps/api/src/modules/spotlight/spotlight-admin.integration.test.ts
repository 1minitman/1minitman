import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import {
  adminMfaFactors,
  adminRolePermissions,
  adminRoles,
  adminSessions,
  adminUserRoles,
  adminUsers,
} from '@1minitman/db/schema';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { testAppDeps } from '../../platform/observability/test-support';
import { adminScopes, createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import { postgresSpotlightAdmin, SPOTLIGHT_PERMISSION } from './index';

// MOD-07-API-08 (P-0434) through the real admin pipeline: an admin who holds `spotlight.manage`
// for one city only reaches that city's week (and only the week asked for) and its turns, and gets
// 404 for another city's list or turn (MOD-01 rule 2). Rows this file makes carry the run id and
// are removed afterwards.

const adminUrl = process.env.ADMIN_DATABASE_URL;
const run = crypto.randomUUID().slice(0, 8);
const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
const WEEK = '2026-12-14';
const NEXT_WEEK = '2026-12-21';

describe.skipIf(!adminUrl)('Spotlight admin routes through the pipeline (MOD-07-API-08)', () => {
  let database: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  let cookie = '';
  const roleIds: string[] = [];
  const admins: string[] = [];
  const members: string[] = [];
  const cities: number[] = [];

  const newCity = async () => {
    const [row] = await database.db.execute<{ id: number }>(sql`
      INSERT INTO cities (country, name, ascii_name, centroid, timezone)
      VALUES ('NG', ${`Spot ${run}`}, ${`spot-admin-${run}-${cities.length}`},
              ST_SetSRID(ST_MakePoint(3.4, 6.5), 4326)::geography, 'Africa/Lagos')
      RETURNING id`);
    cities.push(Number(row!.id));
    return Number(row!.id);
  };
  const newTurn = async (city: number, week: string, turnNo = 1) => {
    const [member] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, status, onboarding_step)
      VALUES (${`spot-admin-${run}-${members.length}@example.invalid`}, 'Synthetic', 'active', 10)
      RETURNING id::text AS id`);
    members.push(member!.id);
    const [turn] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO spotlight_rotations (user_id, week_start, turn_no, city_id, starts_at, ends_at)
      VALUES (${member!.id}::uuid, ${week}::date, ${turnNo}, ${city},
              now() + interval '1 day', now() + interval '1 day 30 minutes')
      RETURNING id::text AS id`);
    return turn!.id;
  };

  let mine = 0;
  let other = 0;

  beforeAll(async () => {
    database = createDatabase({ url: adminUrl ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    access = createAdminAccess({ appEnv: 'local', database });
    mine = await newCity();
    other = await newCity();
    const adminId = await withAdminTx(database, async (tx) => {
      const [role] = await tx
        .insert(adminRoles)
        .values({
          key: `s_city_${letters}`,
          name: 'Test Spotlight city',
          description: 'spotlight test role',
        })
        .returning({ id: adminRoles.id });
      roleIds.push(role!.id);
      await tx
        .insert(adminRolePermissions)
        .values({ roleId: role!.id, permissionKey: SPOTLIGHT_PERMISSION });
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `spot-city.${run}@1minit.com`,
          fullName: 'Synthetic Spotlight Admin',
          displayName: 'spot-city',
          status: 'active',
          passwordHash: 'synthetic-not-a-real-hash',
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      // The permission in one city's scope only.
      await tx.insert(adminUserRoles).values({
        adminId: user!.id,
        roleId: role!.id,
        scopeKind: 'city',
        scopeValue: String(mine),
      });
      await tx.insert(adminMfaFactors).values({
        adminId: user!.id,
        kind: 'totp',
        label: 'test',
        totpSecretEnc: new Uint8Array([1]),
        confirmedAt: new Date(),
      });
      return user!.id;
    });
    admins.push(adminId);
    const [factor] = await database.db
      .select({ id: adminMfaFactors.id })
      .from(adminMfaFactors)
      .where(eq(adminMfaFactors.adminId, adminId));
    const issued = await access.sessions.issue({
      adminId,
      mfaFactorId: factor!.id,
      idleMinutes: 30,
    });
    await withAdminTx(database, (tx) =>
      tx
        .update(adminSessions)
        .set({ reauthAt: new Date() })
        .where(eq(adminSessions.id, issued.sessionId)),
    );
    cookie =
      sessionCookie('local', issued.token, new Date(Date.now() + 3_600_000)).split(';')[0] ?? '';
    const base = testAppDeps();
    app = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe },
        spotlight: {
          admin: postgresSpotlightAdmin(database),
          scopesOf: (id: string) => adminScopes(database, id, SPOTLIGHT_PERMISSION),
        },
      },
    });
  });

  afterAll(async () => {
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
          if (members.length > 0) await tx.execute(sql`DELETE FROM users WHERE id IN ${members}`);
          if (cities.length > 0) await tx.execute(sql`DELETE FROM cities WHERE id IN ${cities}`);
          await tx.delete(adminUserRoles).where(inArray(adminUserRoles.roleId, roleIds));
          await tx
            .delete(adminRolePermissions)
            .where(inArray(adminRolePermissions.roleId, roleIds));
          await tx.delete(adminRoles).where(inArray(adminRoles.id, roleIds));
          await tx
            .update(adminSessions)
            .set({ revokedAt: new Date(), revokeReason: 'test_cleanup' })
            .where(and(inArray(adminSessions.adminId, admins), isNull(adminSessions.revokedAt)));
        }),
      adminUrl!,
    );
    await database.close();
  });

  const call = (method: string, path: string, body?: unknown) =>
    app.request(`/admin/v1${path}`, {
      method,
      headers: {
        cookie,
        'cf-connecting-ip': '203.0.113.9',
        ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  /** P-0787: gives a turn's member a profile and, optionally, an approved main photo. */
  const dressMember = async (turnId: string, withPhoto: boolean) => {
    const [row] = await database.db.execute<{ user_id: string }>(
      sql`SELECT user_id::text AS user_id FROM spotlight_rotations WHERE id = ${turnId}::uuid`,
    );
    const userId = row!.user_id;
    await database.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
      VALUES (${userId}::uuid, 'Spotty', DATE '1995-01-01', 'woman', 'men', 'long_term')`);
    if (!withPhoto) return { userId, mediaId: null };
    const [media] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status, face_match,
                                moderation_status, variants)
      VALUES (${userId}::uuid, 'photo', ${`s/${run}/${userId}/main`}, 'image/jpeg', 100, 'active',
              'match', 'approved', '{"review": {"key": "k", "mime": "image/jpeg"}}'::jsonb)
      RETURNING id::text AS id`);
    await database.db.execute(sql`
      INSERT INTO profile_media (user_id, media_id, kind, position, is_main)
      VALUES (${userId}::uuid, ${media!.id}::uuid, 'photo', 1, true)`);
    return { userId, mediaId: media!.id };
  };
  const signed: { userId: string; mediaId: string; audience: string }[] = [];
  const consoleSigner = {
    sign: (input: { userId: string; mediaId: string; audience: 'member' | 'admin' }) => {
      signed.push({ userId: input.userId, mediaId: input.mediaId, audience: input.audience });
      return Promise.resolve({
        url: `https://media.test/${input.mediaId}`,
        mime_type: 'image/jpeg',
        expires_at: '2026-12-21T12:05:00.000Z',
      });
    },
  };

  test('P-0787: each turn shows its member’s nickname and main photo signed for the console; a deleted member shows neither', async () => {
    const week = '2027-02-01';
    const shown = await newTurn(mine, week, 1);
    const plain = await newTurn(mine, week, 2);
    const gone = await newTurn(mine, week, 3);
    const a = await dressMember(shown, true);
    await dressMember(plain, false);
    const g = await dressMember(gone, true);
    await database.db.execute(sql`
      UPDATE users SET status = 'deleted', deleted_at = now() WHERE id = ${g.userId}::uuid`);
    const store = postgresSpotlightAdmin(database, { signer: consoleSigner });
    const turns = await store.list(week, mine);
    const byId = new Map(turns.map((turn) => [turn.id, turn]));
    expect(byId.get(shown)).toMatchObject({
      nickname: 'Spotty',
      photo: {
        url: `https://media.test/${a.mediaId}`,
        url_expires_at: '2026-12-21T12:05:00.000Z',
      },
    });
    expect(byId.get(plain)).toMatchObject({
      nickname: 'Spotty',
      photo: { url: null, url_expires_at: null },
    });
    expect(byId.get(gone)).toMatchObject({
      nickname: null,
      photo: { url: null, url_expires_at: null },
    });
    expect(signed).toEqual([{ userId: a.userId, mediaId: a.mediaId!, audience: 'admin' }]);
    // Without storage the photo is null, never an unsigned link.
    const unsigned = await postgresSpotlightAdmin(database).list(week, mine);
    expect(unsigned.find((turn) => turn.id === shown)?.photo).toEqual({
      url: null,
      url_expires_at: null,
    });
  });

  test('P-0787 (review): a main photo not yet active (pending moderation) signs to nothing', async () => {
    const week = '2027-02-15';
    const turn = await newTurn(mine, week, 1);
    const { userId } = await dressMember(turn, false);
    const [media] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status, face_match,
                                moderation_status, variants)
      VALUES (${userId}::uuid, 'photo', ${`s/${run}/${userId}/pending`}, 'image/jpeg', 100,
              'processing', 'pending', 'pending',
              '{"review": {"key": "k", "mime": "image/jpeg"}}'::jsonb)
      RETURNING id::text AS id`);
    await database.db.execute(sql`
      INSERT INTO profile_media (user_id, media_id, kind, position, is_main)
      VALUES (${userId}::uuid, ${media!.id}::uuid, 'photo', 1, true)`);
    const [listed] = await postgresSpotlightAdmin(database, { signer: consoleSigner }).list(
      week,
      mine,
    );
    expect(listed?.photo).toEqual({ url: null, url_expires_at: null });
  });

  test('P-0787 (review): the database itself refuses a hidden main photo and an active photo not approved, so the query’s two filters can never be the last line', async () => {
    const week = '2027-02-22';
    const turn = await newTurn(mine, week, 1);
    const { userId, mediaId } = await dressMember(turn, true);
    const codeOf = async (run: () => Promise<unknown>) => {
      try {
        await run();
        return 'ok';
      } catch (error) {
        for (let e: unknown = error; e; e = (e as { cause?: unknown }).cause) {
          const code = (e as { code?: unknown }).code;
          if (typeof code === 'string') return code;
        }
        return 'error';
      }
    };
    // profile_media: a main photo is never hidden (CHECK NOT is_main OR … hidden_reason IS NULL).
    expect(
      await codeOf(() =>
        database.db.execute(sql`
          UPDATE profile_media SET hidden_reason = 'moderation'
           WHERE user_id = ${userId}::uuid AND media_id = ${mediaId}::uuid`),
      ),
    ).toBe('23514');
    // media_assets: an active photo is approved (CHECK … status <> 'active' OR … approved).
    expect(
      await codeOf(() =>
        database.db.execute(sql`
          UPDATE media_assets SET moderation_status = 'rejected' WHERE id = ${mediaId}::uuid`),
      ),
    ).toBe('23514');
  });

  test('P-0787: a skipped turn answers with its member too; the route carries the new fields', async () => {
    const week = '2027-02-08';
    const turn = await newTurn(mine, week, 1);
    await dressMember(turn, false);
    const listed = await call('GET', `/spotlight?week=${week}&city_id=${mine}`);
    const body = (await listed.json()) as { items: { id: string; nickname: string | null }[] };
    expect(body.items.find((item) => item.id === turn)?.nickname).toBe('Spotty');
    const skipped = await call('POST', `/spotlight/${turn}/skip`, { reason: 'Synthetic skip' });
    expect(skipped.status).toBe(200);
    expect(await skipped.json()).toMatchObject({ nickname: 'Spotty', photo: { url: null } });
  });

  test('a city-scoped admin reads its own city’s week only, and gets 404 for another city', async () => {
    const thisWeek = await newTurn(mine, WEEK, 1);
    await newTurn(mine, NEXT_WEEK, 1);
    await newTurn(other, WEEK, 1);
    const own = await call('GET', `/spotlight?week=${WEEK}&city_id=${mine}`);
    expect(own.status).toBe(200);
    const body = (await own.json()) as { items: { id: string; week_start: string }[] };
    expect(body.items.map((turn) => [turn.id, turn.week_start])).toEqual([[thisWeek, WEEK]]);
    expect((await call('GET', `/spotlight?week=${WEEK}&city_id=${other}`)).status).toBe(404);
  });

  test('a city-scoped admin skips its own city’s turn and gets 404 for another city’s', async () => {
    const own = await newTurn(mine, WEEK, 2);
    const foreign = await newTurn(other, WEEK, 2);
    const skipped = await call('POST', `/spotlight/${own}/skip`, { reason: 'Synthetic skip' });
    expect(skipped.status).toBe(200);
    expect(await skipped.json()).toMatchObject({ id: own, status: 'skipped' });
    expect(
      (await call('POST', `/spotlight/${foreign}/cancel`, { reason: 'Synthetic cancel' })).status,
    ).toBe(404);
    const [row] = await database.db.execute<{ status: string }>(
      sql`SELECT status FROM spotlight_rotations WHERE id = ${foreign}::uuid`,
    );
    expect(row?.status).toBe('scheduled');
  });
});
