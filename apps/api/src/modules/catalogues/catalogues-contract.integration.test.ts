import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { catalogueRouteSet } from '@1minitman/contracts/routes';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import { TEST_CATALOGUE_KEY_PREFIX } from '@1minitman/db/test-support';
import {
  adminMfaFactors,
  adminRolePermissions,
  adminRoles,
  adminSessions,
  adminUserRoles,
  adminUsers,
} from '@1minitman/db/schema';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { createApp } from '../../app';
import { createAdminGuards, createMemberGuards } from '../../platform/auth';
import { testAppDeps } from '../../platform/observability/test-support';
import { expectContract } from '../../surfaces/contract-response.test-support';
import { createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import { createCatalogueRepository, createMemberOptionsSource } from './index';

// MOD-19-QA-followup-route-coverage-2 (P-0613; TRX-398; GAP-MOD19-10): the 14 admin catalogue
// operations the contract freeze still listed, each against its contract (#596's expectContract):
// success; 401 without a session; 403 for an admin without `catalogues.manage`; 404 for a row that
// does not exist; each declared 4xx the operation can reach; 503 unwired. Real admin sessions, one
// holding only `catalogues.manage` (as #587's enumeration makes them). Every row is synthetic,
// carries the run id and goes afterwards. Each request names its whole path, so the contract
// freeze's scan reads it.

const adminUrl = process.env.ADMIN_DATABASE_URL;
const memberUrl = process.env.DATABASE_URL;

describe.skipIf(!adminUrl || !memberUrl)(
  'admin catalogue operations against their contract',
  () => {
    let database: Database;
    let memberDatabase: Database;
    let access: AdminAccess;
    let app: ReturnType<typeof createApp>;
    let unwiredApp: ReturnType<typeof createApp>;
    const run = crypto.randomUUID().slice(0, 8);
    const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
    /** Keys carry the db test marker, so the seeds test leaves these rows out (P-0185). */
    const effectKey = `${TEST_CATALOGUE_KEY_PREFIX}${letters}`;
    const optionKey = `${TEST_CATALOGUE_KEY_PREFIX}c${letters}`;
    const slug = `t-${letters}`;
    const admins: string[] = [];
    const roleIds: string[] = [];
    const reason = 'a synthetic catalogue change for the contract test';

    interface Who {
      adminId: string;
      cookie: string;
    }
    let manager: Who;
    let bare: Who;
    const nobody: Who = { adminId: '', cookie: '' };

    const makeAdmin = async (label: string, permissions: string[]): Promise<Who> => {
      const adminId = await withAdminTx(database, async (tx) => {
        const [user] = await tx
          .insert(adminUsers)
          .values({
            email: `${label}.${run}@1minit.com`,
            fullName: 'Synthetic Contract Admin',
            displayName: label,
            status: 'active',
            passwordHash: 'synthetic-not-a-real-hash',
            passwordSetAt: new Date(),
          })
          .returning({ id: adminUsers.id });
        const id = user?.id ?? '';
        if (permissions.length > 0) {
          const [role] = await tx
            .insert(adminRoles)
            .values({
              key: `cc_${label}_${letters}`,
              name: `Test ${label}`,
              description: 'catalogue contract test role',
            })
            .returning({ id: adminRoles.id });
          roleIds.push(role?.id ?? '');
          for (const permissionKey of permissions) {
            await tx.insert(adminRolePermissions).values({ roleId: role?.id ?? '', permissionKey });
          }
          await tx
            .insert(adminUserRoles)
            .values({ adminId: id, roleId: role?.id ?? '', scopeKind: 'global' });
        }
        await tx.insert(adminMfaFactors).values({
          adminId: id,
          kind: 'totp',
          label: 'test',
          totpSecretEnc: new Uint8Array([1]),
          confirmedAt: new Date(),
        });
        return id;
      });
      const [factor] = await database.db
        .select({ id: adminMfaFactors.id })
        .from(adminMfaFactors)
        .where(eq(adminMfaFactors.adminId, adminId));
      const issued = await access.sessions.issue({
        adminId,
        mfaFactorId: factor?.id ?? '',
        idleMinutes: 30,
      });
      await withAdminTx(database, (tx) =>
        tx
          .update(adminSessions)
          .set({ reauthAt: new Date() })
          .where(eq(adminSessions.id, issued.sessionId)),
      );
      admins.push(adminId);
      const cookie =
        sessionCookie('local', issued.token, new Date(Date.now() + 3_600_000)).split(';')[0] ?? '';
      return { adminId, cookie };
    };

    beforeAll(async () => {
      database = createDatabase({ url: adminUrl ?? '', surface: 'admin', appEnv: 'local', max: 4 });
      memberDatabase = createDatabase({
        url: memberUrl ?? '',
        surface: 'member',
        appEnv: 'local',
        max: 2,
      });
      access = createAdminAccess({ appEnv: 'local', database });
      manager = await makeAdmin('manager', ['catalogues.manage']);
      bare = await makeAdmin('bare', []);
      const base = testAppDeps();
      const memberGuards = createMemberGuards({
        tokens: { verify: () => Promise.resolve(null) },
        denyList: { isDenied: () => Promise.resolve(false) },
        recentAuth: { isRecent: () => Promise.resolve(false) },
        accountStatus: { statusOf: () => Promise.resolve('active') },
      });
      const auth = { member: memberGuards, admin: createAdminGuards(access.ports) };
      app = createApp({
        ...base,
        surfaces: {
          ...base.surfaces,
          auth,
          adminAccess: { readMe: access.readMe, approvals: access.approvals },
          catalogues: {
            repository: createCatalogueRepository(database),
            memberOptions: createMemberOptionsSource(memberDatabase),
          },
        },
      });
      unwiredApp = createApp({ ...base, surfaces: { ...base.surfaces, auth } });
    });

    afterAll(async () => {
      await withAdminTx(database, async (tx) => {
        await tx.execute(sql`DELETE FROM message_effects WHERE key = ${effectKey}`);
        await tx.execute(sql`DELETE FROM options WHERE key = ${optionKey}`);
        await tx.execute(sql`DELETE FROM vibe_tags WHERE slug = ${slug}`);
        await tx.execute(sql`DELETE FROM industries WHERE slug = ${slug}`);
        await tx.delete(adminUserRoles).where(inArray(adminUserRoles.roleId, roleIds));
        await tx.delete(adminRolePermissions).where(inArray(adminRolePermissions.roleId, roleIds));
        await tx.delete(adminRoles).where(inArray(adminRoles.id, roleIds));
        await tx
          .update(adminSessions)
          .set({ revokedAt: new Date(), revokeReason: 'test_cleanup' })
          .where(and(inArray(adminSessions.adminId, admins), isNull(adminSessions.revokedAt)));
      });
      await Promise.all([database.close(), memberDatabase.close()]);
    });

    /**
     * One admin request. `who.cookie` empty sends no session. A write gets a fresh Idempotency-Key
     * unless `headers` names one (or sets it to '' to leave it out).
     */
    const request = (
      who: Who,
      method: 'GET' | 'POST' | 'PATCH',
      path: string,
      body?: unknown,
      headers: Record<string, string> = {},
      target = app,
    ) => {
      const all: Record<string, string> = {
        'cf-connecting-ip': '203.0.113.9',
        ...(who.cookie ? { cookie: who.cookie } : {}),
        ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      };
      for (const [name, value] of Object.entries(all)) if (value === '') delete all[name];
      return target.request(path, {
        method,
        headers: all,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    };

    const R = catalogueRouteSet;

    describe('lists: effects, industries, report reasons, vibes', () => {
      test('200 with catalogues.manage, 401 without a session, 403 without the permission, 503 unwired', async () => {
        for (const [route, path] of [
          [R.effects.list, '/admin/v1/catalogues/effects'],
          [R.industries.list, '/admin/v1/catalogues/industries'],
          [R['report-reasons'].list, '/admin/v1/catalogues/report-reasons'],
          [R.vibes.list, '/admin/v1/catalogues/vibes'],
        ] as const) {
          expect(`/admin/v1${route.path}`).toBe(path);
        }
        await expectContract(
          R.effects.list,
          await request(manager, 'GET', '/admin/v1/catalogues/effects'),
          200,
        );
        await expectContract(
          R.effects.list,
          await request(nobody, 'GET', '/admin/v1/catalogues/effects'),
          401,
        );
        await expectContract(
          R.effects.list,
          await request(bare, 'GET', '/admin/v1/catalogues/effects'),
          403,
        );
        await expectContract(
          R.effects.list,
          await request(manager, 'GET', '/admin/v1/catalogues/effects', undefined, {}, unwiredApp),
          503,
        );
        await expectContract(
          R.industries.list,
          await request(manager, 'GET', '/admin/v1/catalogues/industries'),
          200,
        );
        await expectContract(
          R.industries.list,
          await request(nobody, 'GET', '/admin/v1/catalogues/industries'),
          401,
        );
        await expectContract(
          R.industries.list,
          await request(bare, 'GET', '/admin/v1/catalogues/industries'),
          403,
        );
        await expectContract(
          R.industries.list,
          await request(
            manager,
            'GET',
            '/admin/v1/catalogues/industries',
            undefined,
            {},
            unwiredApp,
          ),
          503,
        );
        const reasons = R['report-reasons'].list;
        await expectContract(
          reasons,
          await request(manager, 'GET', '/admin/v1/catalogues/report-reasons'),
          200,
        );
        await expectContract(
          reasons,
          await request(nobody, 'GET', '/admin/v1/catalogues/report-reasons'),
          401,
        );
        await expectContract(
          reasons,
          await request(bare, 'GET', '/admin/v1/catalogues/report-reasons'),
          403,
        );
        await expectContract(
          reasons,
          await request(
            manager,
            'GET',
            '/admin/v1/catalogues/report-reasons',
            undefined,
            {},
            unwiredApp,
          ),
          503,
        );
        await expectContract(
          R.vibes.list,
          await request(manager, 'GET', '/admin/v1/catalogues/vibes'),
          200,
        );
        await expectContract(
          R.vibes.list,
          await request(nobody, 'GET', '/admin/v1/catalogues/vibes'),
          401,
        );
        await expectContract(
          R.vibes.list,
          await request(bare, 'GET', '/admin/v1/catalogues/vibes'),
          403,
        );
        await expectContract(
          R.vibes.list,
          await request(manager, 'GET', '/admin/v1/catalogues/vibes', undefined, {}, unwiredApp),
          503,
        );
      });
    });

    describe('effects: create, then read one', () => {
      const body = () => ({
        key: effectKey,
        label_key: `effect.${effectKey}`,
        animation_ref: 'synthetic/animation.json',
        min_role: 'CLASSIC',
        plays_once: true,
        reason,
      });

      test('POST: 201, then 409 duplicate, 422, 400 without Idempotency-Key, 401, 403, 503', async () => {
        const create = R.effects.create;
        await expectContract(
          create,
          await request(nobody, 'POST', '/admin/v1/catalogues/effects', body()),
          401,
        );
        await expectContract(
          create,
          await request(bare, 'POST', '/admin/v1/catalogues/effects', body()),
          403,
        );
        await expectContract(
          create,
          await request(manager, 'POST', '/admin/v1/catalogues/effects', body(), {
            'idempotency-key': '',
          }),
          400,
        );
        await expectContract(
          create,
          await request(manager, 'POST', '/admin/v1/catalogues/effects', {
            ...body(),
            min_role: 'BASIC',
          }),
          422,
        );
        const made = (await expectContract(
          create,
          await request(manager, 'POST', '/admin/v1/catalogues/effects', body()),
          201,
        )) as { key: string };
        expect(made.key).toBe(effectKey);
        await expectContract(
          create,
          await request(manager, 'POST', '/admin/v1/catalogues/effects', body()),
          409,
        );
        await expectContract(
          create,
          await request(manager, 'POST', '/admin/v1/catalogues/effects', body(), {}, unwiredApp),
          503,
        );
      });

      test('GET one: 200, 404 unknown, 422 malformed, 401, 403, 503', async () => {
        const get = R.effects.get;
        await expectContract(
          get,
          await request(manager, 'GET', `/admin/v1/catalogues/effects/${effectKey}`),
          200,
        );
        await expectContract(
          get,
          await request(manager, 'GET', `/admin/v1/catalogues/effects/${effectKey}x`),
          404,
        );
        await expectContract(
          get,
          await request(manager, 'GET', `/admin/v1/catalogues/effects/${'x'.repeat(41)}`),
          422,
        );
        await expectContract(
          get,
          await request(nobody, 'GET', `/admin/v1/catalogues/effects/${effectKey}`),
          401,
        );
        await expectContract(
          get,
          await request(bare, 'GET', `/admin/v1/catalogues/effects/${effectKey}`),
          403,
        );
        await expectContract(
          get,
          await request(
            manager,
            'GET',
            `/admin/v1/catalogues/effects/${effectKey}`,
            undefined,
            {},
            unwiredApp,
          ),
          503,
        );
      });
    });

    /** Industries and vibes share their shape: slug create, integer id, read, change with If-Match. */
    for (const kind of ['industries', 'vibes'] as const) {
      describe(`${kind}: create, read one, change`, () => {
        let id = 0;
        let etag = '';
        const body = () =>
          kind === 'industries'
            ? { slug, label_key: `industry.${letters}`, reason }
            : { slug, category: 'lifestyle', label_key: `vibe.${letters}`, reason };
        const post = (
          who: Who,
          payload: unknown,
          headers: Record<string, string> = {},
          target = app,
        ) =>
          kind === 'industries'
            ? request(who, 'POST', '/admin/v1/catalogues/industries', payload, headers, target)
            : request(who, 'POST', '/admin/v1/catalogues/vibes', payload, headers, target);
        const get = (who: Who, at: string | number, target = app) =>
          kind === 'industries'
            ? request(who, 'GET', `/admin/v1/catalogues/industries/${at}`, undefined, {}, target)
            : request(who, 'GET', `/admin/v1/catalogues/vibes/${at}`, undefined, {}, target);
        const patch = (
          who: Who,
          at: string | number,
          payload: unknown,
          headers: Record<string, string> = {},
          target = app,
        ) =>
          kind === 'industries'
            ? request(
                who,
                'PATCH',
                `/admin/v1/catalogues/industries/${at}`,
                payload,
                headers,
                target,
              )
            : request(who, 'PATCH', `/admin/v1/catalogues/vibes/${at}`, payload, headers, target);

        test('POST: 201, then 409 duplicate, 422, 400 without Idempotency-Key, 401, 403, 503', async () => {
          const create = R[kind].create;
          await expectContract(create, await post(nobody, body()), 401);
          await expectContract(create, await post(bare, body()), 403);
          await expectContract(create, await post(manager, body(), { 'idempotency-key': '' }), 400);
          await expectContract(create, await post(manager, { ...body(), slug: 'Not A Slug' }), 422);
          const made = (await expectContract(create, await post(manager, body()), 201)) as {
            id: number;
            etag: string;
          };
          id = made.id;
          etag = made.etag;
          await expectContract(create, await post(manager, body()), 409);
          await expectContract(create, await post(manager, body(), {}, unwiredApp), 503);
        });

        test('GET one: 200, 404 unknown, 422 malformed, 401, 403, 503', async () => {
          const one = R[kind].get;
          await expectContract(one, await get(manager, id), 200);
          await expectContract(one, await get(manager, 32767), 404);
          await expectContract(one, await get(manager, 'abc'), 422);
          await expectContract(one, await get(nobody, id), 401);
          await expectContract(one, await get(bare, id), 403);
          await expectContract(one, await get(manager, id, unwiredApp), 503);
        });

        test('PATCH: 200 with If-Match, 428 without, 412 stale, 422 empty, 404, 401, 403, 503', async () => {
          const change = R[kind].patch;
          const aliases = { aliases: ['synthetic'], reason };
          await expectContract(change, await patch(manager, id, aliases), 428);
          await expectContract(
            change,
            await patch(manager, id, aliases, { 'if-match': '"stale"' }),
            412,
          );
          await expectContract(
            change,
            await patch(manager, id, { reason }, { 'if-match': `"${etag}"` }),
            422,
          );
          await expectContract(
            change,
            await patch(manager, 32767, aliases, { 'if-match': `"${etag}"` }),
            404,
          );
          await expectContract(
            change,
            await patch(nobody, id, aliases, { 'if-match': `"${etag}"` }),
            401,
          );
          await expectContract(
            change,
            await patch(bare, id, aliases, { 'if-match': `"${etag}"` }),
            403,
          );
          await expectContract(
            change,
            await patch(manager, id, aliases, { 'if-match': `"${etag}"` }, unwiredApp),
            503,
          );
          const changed = (await expectContract(
            change,
            await patch(manager, id, aliases, { 'if-match': `"${etag}"` }),
            200,
          )) as { aliases: string[] };
          expect(changed.aliases).toEqual(['synthetic']);
        });
      });
    }

    describe('options: read one, change', () => {
      let id = 0;
      let etag = '';

      beforeAll(async () => {
        const sets = (await (
          await request(manager, 'GET', '/admin/v1/catalogues/option-sets')
        ).json()) as { items: { key: string }[] };
        const res = await request(manager, 'POST', '/admin/v1/catalogues/options', {
          key: optionKey,
          set_key: sets.items[0]?.key ?? '',
          label_key: `option.${optionKey}`,
          sort: 999,
          reason,
        });
        const row = (await res.json()) as { id: number; etag: string };
        id = row.id;
        etag = row.etag;
      });

      test('GET one: 200, 404 unknown, 422 malformed, 401, 403, 503', async () => {
        const one = R.options.get;
        await expectContract(
          one,
          await request(manager, 'GET', `/admin/v1/catalogues/options/${id}`),
          200,
        );
        await expectContract(
          one,
          await request(manager, 'GET', '/admin/v1/catalogues/options/32767'),
          404,
        );
        await expectContract(
          one,
          await request(manager, 'GET', '/admin/v1/catalogues/options/abc'),
          422,
        );
        await expectContract(
          one,
          await request(nobody, 'GET', `/admin/v1/catalogues/options/${id}`),
          401,
        );
        await expectContract(
          one,
          await request(bare, 'GET', `/admin/v1/catalogues/options/${id}`),
          403,
        );
        await expectContract(
          one,
          await request(
            manager,
            'GET',
            `/admin/v1/catalogues/options/${id}`,
            undefined,
            {},
            unwiredApp,
          ),
          503,
        );
      });

      test('PATCH: 200 with If-Match, 428 without, 412 stale, 422 empty, 404, 401, 403, 503', async () => {
        const change = R.options.patch;
        const sort = { sort: 998, reason };
        const at = (
          who: Who,
          path: string,
          payload: unknown,
          headers: Record<string, string> = {},
          target = app,
        ) => request(who, 'PATCH', path, payload, headers, target);
        await expectContract(
          change,
          await at(manager, `/admin/v1/catalogues/options/${id}`, sort),
          428,
        );
        await expectContract(
          change,
          await at(manager, `/admin/v1/catalogues/options/${id}`, sort, { 'if-match': '"stale"' }),
          412,
        );
        await expectContract(
          change,
          await at(
            manager,
            `/admin/v1/catalogues/options/${id}`,
            { reason },
            { 'if-match': `"${etag}"` },
          ),
          422,
        );
        await expectContract(
          change,
          await at(manager, '/admin/v1/catalogues/options/32767', sort, {
            'if-match': `"${etag}"`,
          }),
          404,
        );
        await expectContract(
          change,
          await at(nobody, `/admin/v1/catalogues/options/${id}`, sort, { 'if-match': `"${etag}"` }),
          401,
        );
        await expectContract(
          change,
          await at(bare, `/admin/v1/catalogues/options/${id}`, sort, { 'if-match': `"${etag}"` }),
          403,
        );
        await expectContract(
          change,
          await at(
            manager,
            `/admin/v1/catalogues/options/${id}`,
            sort,
            { 'if-match': `"${etag}"` },
            unwiredApp,
          ),
          503,
        );
        const changed = (await expectContract(
          change,
          await request(manager, 'PATCH', `/admin/v1/catalogues/options/${id}`, sort, {
            'if-match': `"${etag}"`,
          }),
          200,
        )) as { sort: number };
        expect(changed.sort).toBe(998);
      });
    });
  },
);
