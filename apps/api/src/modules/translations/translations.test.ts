import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import {
  adminAuditLog,
  adminMfaFactors,
  adminRolePermissions,
  adminRoles,
  adminUserRoles,
  adminUsers,
  i18nPublishes,
  i18nStrings,
} from '@1minitman/db/schema';
import { and, desc, eq, inArray, like } from 'drizzle-orm';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { adminI18nPublishRoute, publicI18nCatalogueRoute } from '@1minitman/contracts/routes';
import { createApp } from '../../app';
import { expectContract } from '../../surfaces/contract-response.test-support';
import {
  BUNDLE_DIR,
  directoryBundleFiles,
  runI18nBundle,
  runI18nBundleFromEnv,
  type BundleFiles,
} from '../../cli/i18n-bundle';
import { createAdminGuards } from '../../platform/auth';
import { createMemoryIdempotencyStore } from '../../platform/idempotency';
import { testAppDeps } from '../../platform/observability/test-support';
import { hashPassword } from '../../platform/passwords';
import { adminCookieName, createAdminAccess } from '../admin-access';
import {
  CATALOGUE_CACHE_MS,
  createMemorySnapshotStore,
  createTranslations,
  createTranslationsModule,
  createTranslationsRepository,
  type Translations,
  unwiredTranslations,
} from './index';

// MOD-02-API-08 on PostgreSQL (TRX-129): A25 save, review, list and publish under `i18n.manage`,
// and the published catalogue on /v1 and /public/v1. Publishes use `fr`, which nothing seeds,
// so the English seed rows and other suites' `en` publishes are never touched. Every key this
// file writes starts with `t<run>.`.

const adminUrl = process.env.ADMIN_DATABASE_URL;
const memberUrl = process.env.DATABASE_URL;

describe.skipIf(!adminUrl || !memberUrl)('translations on PostgreSQL (MOD-02-API-08)', () => {
  let database: Database;
  let member: Database;
  let app: ReturnType<typeof createApp>;
  let access: ReturnType<typeof createAdminAccess>;
  let translations: Translations;
  let clock = Date.now();
  const snapshots = createMemorySnapshotStore();
  const run = `t${crypto.randomUUID().slice(0, 8)}`;
  const k = (name: string) => `${run}.${name}`;
  const roles: string[] = [];
  let passwordHash = '';
  let ip = 0;
  let publishesBefore: string[] = [];

  const makeAdmin = async (label: string, permissions: string[]) => {
    const made = await withAdminTx(database, async (tx) => {
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `${label}.${run}@1minit.com`,
          fullName: 'Synthetic Translation Admin',
          displayName: `${label} ${run}`,
          status: 'active',
          passwordHash,
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      const [factor] = await tx
        .insert(adminMfaFactors)
        .values({
          adminId: user!.id,
          kind: 'totp',
          label: 'Phone',
          totpSecretEnc: new Uint8Array(48),
          confirmedAt: new Date(),
        })
        .returning({ id: adminMfaFactors.id });
      if (permissions.length > 0) {
        const [role] = await tx
          .insert(adminRoles)
          .values({
            key: `t_i18n_${label}_${run}`.replace(/[^a-z_]/g, (ch) =>
              /[0-9]/.test(ch) ? String.fromCharCode(97 + Number(ch)) : '_',
            ),
            name: 'Test translations',
            description: 'Synthetic role for translation tests',
          })
          .returning({ id: adminRoles.id });
        roles.push(role!.id);
        await tx
          .insert(adminRolePermissions)
          .values(permissions.map((permissionKey) => ({ roleId: role!.id, permissionKey })));
        await tx.insert(adminUserRoles).values({ adminId: user!.id, roleId: role!.id });
      }
      return { adminId: user!.id, factorId: factor!.id };
    });
    const issued = await access.sessions.issue({
      adminId: made.adminId,
      mfaFactorId: made.factorId,
      idleMinutes: 30,
      verified: true,
    });
    return { adminId: made.adminId, cookie: `${adminCookieName('local')}=${issued.token}` };
  };

  const call = (
    method: string,
    path: string,
    cookie: string,
    body?: Record<string, unknown>,
    headers: Record<string, string> = {},
  ) =>
    app.request(path, {
      method,
      headers: {
        'cf-connecting-ip': `198.51.100.${(++ip % 250) + 1}`,
        cookie,
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
        ...headers,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const save = (cookie: string, key: string, locale: string, body: Record<string, unknown>) =>
    call('PUT', `/admin/v1/i18n/${key}/${locale}`, cookie, { reason: 'Copy update', ...body });
  const review = (cookie: string, key: string, locale: string) =>
    call('POST', `/admin/v1/i18n/${key}/${locale}/review`, cookie, { reason: 'Checked by me' });
  const publish = (cookie: string, locale: string) =>
    call('POST', '/admin/v1/i18n/publish', cookie, { locale, reason: 'Release copy' });
  const json = async <T>(res: Response) => (await res.json()) as T;
  type Problem = {
    reason: string;
    cause?: string;
    errors?: { path: string; code: string; message: string }[];
  };
  type Item = {
    key: string;
    locale: string;
    value: string;
    status: string;
    updated_by: string | null;
    reviewed_by: string | null;
    max_length: number | null;
    is_icu: boolean;
    description: string | null;
  };

  let editor: { adminId: string; cookie: string };
  let reviewer: { adminId: string; cookie: string };
  let outsider: { adminId: string; cookie: string };

  beforeAll(async () => {
    database = createDatabase({ url: adminUrl ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    member = createDatabase({ url: memberUrl ?? '', surface: 'member', appEnv: 'local', max: 2 });
    access = createAdminAccess({ appEnv: 'local', database });
    translations = createTranslations({
      repository: createTranslationsRepository({ admin: database, member }),
      snapshots,
      now: () => clock,
    });
    passwordHash = await hashPassword('a long synthetic passphrase');
    const base = testAppDeps();
    app = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        idempotency: createMemoryIdempotencyStore(),
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe },
        translations,
      },
    });
    editor = await makeAdmin('editor', ['i18n.manage']);
    reviewer = await makeAdmin('reviewer', ['i18n.manage']);
    outsider = await makeAdmin('outsider', []);
    publishesBefore = (await database.db.select({ id: i18nPublishes.id }).from(i18nPublishes)).map(
      (row) => row.id,
    );
  });

  afterAll(async () => {
    await withAdminTx(database, async (tx) => {
      await tx.delete(i18nStrings).where(like(i18nStrings.key, `${run}.%`));
      const made = await tx.select({ id: i18nPublishes.id }).from(i18nPublishes);
      const mine = made.map((row) => row.id).filter((id) => !publishesBefore.includes(id));
      if (mine.length > 0) await tx.delete(i18nPublishes).where(inArray(i18nPublishes.id, mine));
      await tx.delete(adminUserRoles).where(inArray(adminUserRoles.roleId, roles));
      await tx.delete(adminRolePermissions).where(inArray(adminRolePermissions.roleId, roles));
      await tx.delete(adminRoles).where(inArray(adminRoles.id, roles));
    });
    // The admins stay: their audit rows reference them, and the log cannot be deleted.
    await Promise.all([database.close(), member.close()]);
  });

  const auditOf = async (action: string, targetId: string) => {
    const [row] = await database.db
      .select({
        adminId: adminAuditLog.adminId,
        permission: adminAuditLog.permissionKey,
        reason: adminAuditLog.reason,
        before: adminAuditLog.before,
        after: adminAuditLog.after,
      })
      .from(adminAuditLog)
      .where(and(eq(adminAuditLog.action, action), eq(adminAuditLog.targetId, targetId)))
      .orderBy(desc(adminAuditLog.id))
      .limit(1);
    return row;
  };

  test('save: a new row is a draft by its editor, audited as i18n.update with its reason', async () => {
    const res = await save(editor.cookie, k('greeting'), 'fr', {
      value: 'Bonjour {name}',
      description: 'Home greeting',
      max_length: 40,
    });
    expect(res.status).toBe(200);
    expect(await json<Item>(res)).toMatchObject({
      key: k('greeting'),
      locale: 'fr',
      value: 'Bonjour {name}',
      status: 'draft',
      is_icu: true,
      max_length: 40,
      description: 'Home greeting',
      updated_by: editor.adminId,
      reviewed_by: null,
    });
    const audit = await auditOf('i18n.update', `${k('greeting')}:fr`);
    expect(audit).toMatchObject({
      adminId: editor.adminId,
      permission: 'i18n.manage',
      reason: 'Copy update',
      before: null,
    });
    expect(audit?.after).toMatchObject({ value: 'Bonjour {name}', status: 'draft' });
  });

  test('save keeps stored settings that are left out, and refuses bad values on `value`', async () => {
    const kept = await save(editor.cookie, k('greeting'), 'fr', { value: 'Salut {name}' });
    expect(await json<Item>(kept)).toMatchObject({ max_length: 40, description: 'Home greeting' });

    const icu = await save(editor.cookie, k('greeting'), 'fr', { value: 'Salut {name' });
    expect(icu.status).toBe(422);
    expect(await json<Problem>(icu)).toMatchObject({
      reason: 'validation',
      errors: [
        {
          path: 'value',
          code: 'invalid_format',
          message: 'expect argument closing brace at line 1, column 7',
        },
      ],
    });
    const long = await save(editor.cookie, k('greeting'), 'fr', { value: 'x'.repeat(41) });
    expect((await json<Problem>(long)).errors?.[0]).toMatchObject({ code: 'too_long' });
    const brand = await save(editor.cookie, 'brand.slogan', 'fr', {
      value: 'Ne perds pas mon temps.',
    });
    expect((await json<Problem>(brand)).errors?.[0]).toMatchObject({ code: 'not_allowed' });
    const plain = await save(editor.cookie, k('plain'), 'fr', {
      value: 'Salut {name',
      is_icu: false,
    });
    expect(plain.status).toBe(200);

    // Nothing refused was written.
    const [row] = await database.db
      .select({ value: i18nStrings.value })
      .from(i18nStrings)
      .where(and(eq(i18nStrings.key, k('greeting')), eq(i18nStrings.locale, 'fr')));
    expect(row?.value).toBe('Salut {name}');
  });

  test('the permission, the reason and the Idempotency-Key are required', async () => {
    expect((await save(outsider.cookie, k('x'), 'fr', { value: 'x' })).status).toBe(403);
    const noReason = await call('PUT', `/admin/v1/i18n/${k('x')}/fr`, editor.cookie, {
      value: 'x',
    });
    expect(noReason.status).toBe(422);
    const noKey = await app.request(`/admin/v1/i18n/${k('x')}/fr`, {
      method: 'PUT',
      headers: { cookie: editor.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ value: 'x', reason: 'Copy update' }),
    });
    expect(await json<Problem>(noKey)).toMatchObject({ reason: 'idempotency_key_required' });
    expect((await save(editor.cookie, 'a b', 'fr', { value: 'x' })).status).toBe(422);
    expect((await save(editor.cookie, k('x'), 'de', { value: 'x' })).status).toBe(422);
  });

  test('review: never by the last editor, only a draft, and a missing row is not_found', async () => {
    const own = await review(editor.cookie, k('greeting'), 'fr');
    expect(own.status).toBe(409);
    expect(await json<Problem>(own)).toMatchObject({ reason: 'illegal_state', cause: 'own_edit' });

    const ok = await review(reviewer.cookie, k('greeting'), 'fr');
    expect(ok.status).toBe(200);
    expect(await json<Item>(ok)).toMatchObject({
      status: 'reviewed',
      updated_by: editor.adminId,
      reviewed_by: reviewer.adminId,
    });
    expect(await auditOf('i18n.review', `${k('greeting')}:fr`)).toMatchObject({
      adminId: reviewer.adminId,
      reason: 'Checked by me',
    });

    const again = await review(reviewer.cookie, k('greeting'), 'fr');
    expect(await json<Problem>(again)).toMatchObject({ cause: 'not_reviewable' });
    expect((await review(reviewer.cookie, k('nothing'), 'fr')).status).toBe(404);
  });

  test('list: by key then locale, with prefix, locale, status and missing filters and a cursor', async () => {
    await withAdminTx(database, (tx) =>
      tx.insert(i18nStrings).values([
        ...Array.from({ length: 26 }, (_, i) => ({
          key: k(`row${String(i).padStart(2, '0')}`),
          locale: 'en' as const,
          value: `Row ${i}`,
          status: 'published' as const,
        })),
        { key: k('row00'), locale: 'pcm' as const, value: 'Row 0 na', status: 'draft' as const },
      ]),
    );
    type Page = { items: Item[]; next_cursor: string | null; has_more: boolean };
    const list = (query: string, cookie = editor.cookie) =>
      call('GET', `/admin/v1/i18n?key_prefix=${run}.row&${query}`, cookie);

    const first = await json<Page>(await list('limit=25'));
    expect(first.items.map((item) => `${item.key}:${item.locale}`).slice(0, 3)).toEqual([
      `${k('row00')}:en`,
      `${k('row00')}:pcm`,
      `${k('row01')}:en`,
    ]);
    expect(first.has_more).toBe(true);
    const second = await json<Page>(await list(`limit=25&cursor=${first.next_cursor}`));
    expect(second.items.map((item) => item.key)).toEqual([k('row24'), k('row25')]);
    expect(second).toMatchObject({ has_more: false, next_cursor: null });

    const drafts = await json<Page>(await list('status=draft&locale=pcm'));
    expect(drafts.items.map((item) => item.key)).toEqual([k('row00')]);
    const missing = await json<Page>(await list('missing=pcm&limit=100'));
    expect(missing.items).toHaveLength(25);
    expect(missing.items.every((item) => item.locale === 'en' && item.key !== k('row00'))).toBe(
      true,
    );
    expect((await list('cursor=bogus')).status).toBe(422);
    expect((await list('limit=7')).status).toBe(422);
    expect((await list('', outsider.cookie)).status).toBe(403);
  });

  test('list by exact key: that key only, never a longer key that starts the same; not with key_prefix', async () => {
    await withAdminTx(database, (tx) =>
      tx.insert(i18nStrings).values([
        {
          key: k('exact.body'),
          locale: 'en' as const,
          value: 'Body',
          status: 'published' as const,
        },
        {
          key: k('exact.body'),
          locale: 'pcm' as const,
          value: 'Body na',
          status: 'draft' as const,
        },
        {
          key: k('exact.body.x'),
          locale: 'en' as const,
          value: 'Spill',
          status: 'published' as const,
        },
        {
          key: k('exact.bodyx'),
          locale: 'en' as const,
          value: 'Spill',
          status: 'published' as const,
        },
      ]),
    );
    type Page = { items: Item[]; has_more: boolean };
    const get = (query: string) => call('GET', `/admin/v1/i18n?${query}`, editor.cookie);

    const exact = await json<Page>(await get(`key=${k('exact.body')}&limit=25`));
    expect(exact.items.map((item) => `${item.key}:${item.locale}`)).toEqual([
      `${k('exact.body')}:en`,
      `${k('exact.body')}:pcm`,
    ]);
    expect(exact.has_more).toBe(false);
    const oneLocale = await json<Page>(await get(`key=${k('exact.body')}&locale=pcm&limit=25`));
    expect(oneLocale.items.map((item) => item.value)).toEqual(['Body na']);
    expect((await json<Page>(await get(`key=${k('exact.none')}&limit=25`))).items).toEqual([]);

    const prefix = await json<Page>(await get(`key_prefix=${k('exact.body')}&limit=25`));
    expect(prefix.items).toHaveLength(4);

    const both = await get(`key=${k('exact.body')}&key_prefix=${k('exact')}&limit=25`);
    expect(both.status).toBe(422);
    expect((await get('key=x&limit=25')).status).toBe(422);
  });

  test('publish: the reviewed set becomes the next version; the catalogue serves it with a tag', async () => {
    const before = await translations.catalogue('fr');
    const res = await publish(editor.cookie, 'fr');
    expect(res.status).toBe(200);
    const result = await json<{
      version: number;
      changed: number;
      strings_count: number;
      sha256: string;
    }>(res);
    expect(result.version).toBe(before.version + 1);
    expect(result.changed).toBeGreaterThanOrEqual(1);
    expect(result.sha256).toMatch(/^[0-9a-f]{64}$/);

    const [row] = await database.db
      .select({ status: i18nStrings.status })
      .from(i18nStrings)
      .where(and(eq(i18nStrings.key, k('greeting')), eq(i18nStrings.locale, 'fr')));
    expect(row?.status).toBe('published');
    const [record] = await database.db
      .select({
        id: i18nPublishes.id,
        by: i18nPublishes.publishedBy,
        count: i18nPublishes.stringsCount,
      })
      .from(i18nPublishes)
      .where(and(eq(i18nPublishes.locale, 'fr'), eq(i18nPublishes.version, result.version)));
    expect(record).toMatchObject({ by: editor.adminId, count: result.strings_count });
    expect(await auditOf('i18n.publish', record!.id)).toMatchObject({ reason: 'Release copy' });

    clock += CATALOGUE_CACHE_MS;
    for (const path of ['/v1/i18n/fr', '/public/v1/i18n/fr']) {
      const served = await app.request(path);
      expect(served.status).toBe(200);
      const etag = served.headers.get('etag');
      expect(etag).toBe(`"fr-${result.version}-${result.sha256.slice(0, 16)}"`);
      expect(served.headers.get('cache-control')).toContain('max-age=60');
      const body = await json<{ locale: string; version: number; strings: Record<string, string> }>(
        served,
      );
      expect(body).toMatchObject({ locale: 'fr', version: result.version });
      expect(body.strings[k('greeting')]).toBe('Salut {name}');
      expect(body.strings[k('plain')]).toBeUndefined();
      const again = await app.request(path, { headers: { 'if-none-match': etag ?? '' } });
      expect(again.status).toBe(304);
    }
    expect((await app.request('/v1/i18n/de')).status).toBe(422);
    // MOD-19-QA-followup-route-coverage-1 (P-0603, TRX-388): the public catalogue against its
    // contract: 200 (the body parses as the declared catalogue), 304 with the tag, 422 for a locale
    // the site does not serve.
    const published = await app.request('/public/v1/i18n/fr');
    const tag = published.headers.get('etag') ?? '';
    await expectContract(publicI18nCatalogueRoute, published, 200);
    await expectContract(
      publicI18nCatalogueRoute,
      await app.request('/public/v1/i18n/fr', { headers: { 'if-none-match': tag } }),
      304,
    );
    await expectContract(publicI18nCatalogueRoute, await app.request('/public/v1/i18n/de'), 422);
  });

  test('an edit after publishing changes nothing live until the next publish', async () => {
    await save(editor.cookie, k('greeting'), 'fr', { value: 'Coucou {name}' });
    clock += CATALOGUE_CACHE_MS;
    const live = JSON.parse((await translations.catalogue('fr')).body) as {
      strings: Record<string, string>;
    };
    expect(live.strings[k('greeting')]).toBe('Salut {name}');

    const nothing = await publish(editor.cookie, 'fr');
    expect(nothing.status).toBe(409);
    expect(await json<Problem>(nothing)).toMatchObject({ cause: 'nothing_to_publish' });

    await review(reviewer.cookie, k('greeting'), 'fr');
    const next = await json<{ version: number; changed: number }>(
      await publish(editor.cookie, 'fr'),
    );
    expect(next.changed).toBe(1);
    clock += CATALOGUE_CACHE_MS;
    const served = await translations.catalogue('fr');
    expect(served.version).toBe(next.version);
    const body = JSON.parse(served.body) as { strings: Record<string, string> };
    expect(body.strings[k('greeting')]).toBe('Coucou {name}');
  });

  test('a snapshot that is gone or altered is a 503, never served', async () => {
    const [latest] = await database.db
      .select({ key: i18nPublishes.storageKey })
      .from(i18nPublishes)
      .where(eq(i18nPublishes.locale, 'fr'))
      .orderBy(desc(i18nPublishes.version))
      .limit(1);
    const original = snapshots.files.get(latest!.key)!;
    // A fresh service has no copy in memory, so it reads the store.
    const fresh = createTranslations({
      repository: createTranslationsRepository({ admin: database, member }),
      snapshots,
    });
    snapshots.files.set(latest!.key, original.replace('Coucou', 'Hacked'));
    await expect(fresh.catalogue('fr')).rejects.toMatchObject({ code: 'dependency_unavailable' });
    snapshots.files.delete(latest!.key);
    await expect(fresh.catalogue('fr')).rejects.toMatchObject({ code: 'dependency_unavailable' });
    // A publish on top of an unreadable snapshot is refused too, and writes nothing.
    await save(editor.cookie, k('later'), 'fr', { value: 'Plus tard' });
    await review(reviewer.cookie, k('later'), 'fr');
    expect((await publish(editor.cookie, 'fr')).status).toBe(503);
    snapshots.files.set(latest!.key, original);
    expect((await publish(editor.cookie, 'fr')).status).toBe(200);
  });

  test('a key whose row is gone leaves the next publish; more than 50 at once needs the flag (P-1095)', async () => {
    const insertPublished = (keys: string[]) =>
      withAdminTx(database, async (tx) => {
        await tx.insert(i18nStrings).values(
          keys.map((key) => ({
            key,
            locale: 'fr' as const,
            value: 'X',
            status: 'published' as const,
          })),
        );
      });
    const deleteRows = (keys: string[]) =>
      withAdminTx(database, async (tx) => {
        await tx.delete(i18nStrings).where(inArray(i18nStrings.key, keys));
      });
    const latestPublishId = async () => {
      const [latest] = await database.db
        .select({ id: i18nPublishes.id })
        .from(i18nPublishes)
        .where(eq(i18nPublishes.locale, 'fr'))
        .orderBy(desc(i18nPublishes.version))
        .limit(1);
      return latest!.id;
    };
    const servedKeys = async () => {
      clock += CATALOGUE_CACHE_MS;
      const served = JSON.parse((await translations.catalogue('fr')).body) as {
        strings: Record<string, string>;
      };
      return served.strings;
    };

    // One retired key: dropped by the next publish, counted as a change.
    const one = [k('retired.one')];
    await insertPublished(one);
    expect((await publish(editor.cookie, 'fr')).status).toBe(200);
    expect(Object.hasOwn(await servedKeys(), one[0]!)).toBe(true);
    await deleteRows(one);
    const dropOne = await publish(editor.cookie, 'fr');
    expect(dropOne.status).toBe(200);
    expect((await json<{ changed: number }>(dropOne)).changed).toBe(1);
    // The audit says what left: the count and the key; no override was needed.
    const smallAudit = (await auditOf('i18n.publish', await latestPublishId()))?.after as Record<
      string,
      unknown
    >;
    expect(smallAudit).toMatchObject({ dropped: 1, dropped_keys: one });
    expect(smallAudit).not.toHaveProperty('mass_drop_allowed');
    expect(Object.hasOwn(await servedKeys(), one[0]!)).toBe(false);

    // 51 at once: refused without the flag, nothing recorded; then allowed with it.
    const many = Array.from({ length: 51 }, (_, index) => k(`retired.many${index}`));
    await insertPublished(many);
    expect((await publish(editor.cookie, 'fr')).status).toBe(200);
    await deleteRows(many);
    clock += CATALOGUE_CACHE_MS;
    const versionBefore = (await translations.catalogue('fr')).version;
    const refused = await publish(editor.cookie, 'fr');
    expect(refused.status).toBe(409);
    expect(await json<Problem>(refused)).toMatchObject({ cause: 'mass_drop' });
    clock += CATALOGUE_CACHE_MS;
    expect((await translations.catalogue('fr')).version).toBe(versionBefore);
    const allowed = await call('POST', '/admin/v1/i18n/publish', editor.cookie, {
      locale: 'fr',
      reason: 'Retire keys',
      allow_mass_drop: true,
    });
    expect(allowed.status).toBe(200);
    await expectContract(adminI18nPublishRoute, allowed, 200);
    // The override is on the record, with the exact count and the keys.
    const massAudit = (await auditOf('i18n.publish', await latestPublishId()))?.after as Record<
      string,
      unknown
    >;
    expect(massAudit).toMatchObject({ dropped: 51, mass_drop_allowed: true });
    expect([...(massAudit.dropped_keys as string[])].sort()).toEqual([...many].sort());
    const left = await servedKeys();
    expect(many.some((key) => Object.hasOwn(left, key))).toBe(false);
  });

  test('a snapshot that cannot be written fails the publish and records nothing', async () => {
    const failing = createTranslations({
      repository: createTranslationsRepository({ admin: database, member }),
      snapshots: {
        durable: true,
        get: (key) => snapshots.get(key),
        put: () => Promise.reject(new Error('disk full')),
      },
    });
    await save(editor.cookie, k('unwritten'), 'fr', { value: 'Jamais' });
    await review(reviewer.cookie, k('unwritten'), 'fr');
    const count = async () => (await database.db.select().from(i18nPublishes)).length;
    const before = await count();
    await expect(
      failing.publish({ actorKind: 'system', reason: 'Test publish' }, editor.adminId, 'fr'),
    ).rejects.toMatchObject({ code: 'dependency_unavailable' });
    expect(await count()).toBe(before);
  });

  test('before any publish, the catalogue is the rows seeded as published (version 0)', async () => {
    const empty = createTranslations({
      repository: {
        ...createTranslationsRepository({ admin: database, member }),
        latestPublish: () => Promise.resolve(null),
      },
      snapshots,
    });
    const served = await empty.catalogue('en');
    expect(served.version).toBe(0);
    const body = JSON.parse(served.body) as { strings: Record<string, string> };
    expect(body.strings['lang.en']).toBe('English');
    expect(body.strings[k('row00')]).toBe('Row 0');
    expect(served.etag).toMatch(/^"en-0-[0-9a-f]{16}"$/);
  });

  test('before any publish, a published row cannot be edited (publish_first); others can', async () => {
    const unpublished = createTranslations({
      repository: {
        ...createTranslationsRepository({ admin: database, member }),
        latestPublish: () => Promise.resolve(null),
      },
      snapshots,
    });
    const context = { actorKind: 'system' as const, reason: 'Test save' };
    await expect(
      unpublished.save(context, editor.adminId, { key: k('row00'), locale: 'en', value: 'Gone' }),
    ).rejects.toMatchObject({ code: 'illegal_state', details: { cause: 'publish_first' } });
    const [kept] = await database.db
      .select({ value: i18nStrings.value, status: i18nStrings.status })
      .from(i18nStrings)
      .where(and(eq(i18nStrings.key, k('row00')), eq(i18nStrings.locale, 'en')));
    expect(kept).toEqual({ value: 'Row 0', status: 'published' });
    // A new row, and a row that is not published, are still saved as drafts.
    const fresh = await unpublished.save(context, editor.adminId, {
      key: k('unpublished'),
      locale: 'en',
      value: 'New',
    });
    expect(fresh.status).toBe('draft');
    const again = await unpublished.save(context, editor.adminId, {
      key: k('unpublished'),
      locale: 'en',
      value: 'Newer',
    });
    expect(again).toMatchObject({ status: 'draft', value: 'Newer' });
  });

  test('without a durable snapshot store, publish is a 503 and records nothing', async () => {
    const hosted = createTranslations({
      repository: createTranslationsRepository({ admin: database, member }),
      // The suite's own store, so the previous snapshot is readable: only durability differs.
      snapshots: {
        durable: false,
        get: (key) => snapshots.get(key),
        put: (key, body) => snapshots.put(key, body),
      },
    });
    await save(editor.cookie, k('nowhere'), 'fr', { value: 'Nulle part' });
    await review(reviewer.cookie, k('nowhere'), 'fr');
    const count = async () => (await database.db.select().from(i18nPublishes)).length;
    const before = await count();
    await expect(
      hosted.publish({ actorKind: 'system', reason: 'Test publish' }, editor.adminId, 'fr'),
    ).rejects.toMatchObject({ code: 'dependency_unavailable' });
    expect(await count()).toBe(before);
    const [row] = await database.db
      .select({ status: i18nStrings.status })
      .from(i18nStrings)
      .where(and(eq(i18nStrings.key, k('nowhere')), eq(i18nStrings.locale, 'fr')));
    expect(row?.status).toBe('reviewed');
  });

  test('the bundle import inserts only what is missing, audited by the system', async () => {
    const system = { actorKind: 'system' as const, reason: 'Test import' };
    const bundle = { [k('imported')]: 'Imported', [k('row00')]: 'Not overwritten' };
    expect(await translations.importBundle(system, 'en', bundle)).toEqual({
      ok: true,
      offered: 2,
      inserted: 1,
    });
    expect(await translations.importBundle(system, 'en', bundle)).toMatchObject({ inserted: 0 });
    const rows = await database.db
      .select({ key: i18nStrings.key, value: i18nStrings.value, status: i18nStrings.status })
      .from(i18nStrings)
      .where(
        and(inArray(i18nStrings.key, [k('imported'), k('row00')]), eq(i18nStrings.locale, 'en')),
      )
      .orderBy(i18nStrings.key);
    expect(rows).toEqual([
      { key: k('imported'), value: 'Imported', status: 'published' },
      { key: k('row00'), value: 'Row 0', status: 'published' },
    ]);
    const drafts = await translations.importBundle(system, 'pcm', { [k('imported')]: 'Na im' });
    expect(drafts).toMatchObject({ inserted: 1 });
    expect(await translations.importBundle(system, 'fr', { [k('bad')]: '{' })).toEqual({
      ok: false,
      problems: [`${k('bad')}: expect argument closing brace at line 1, column 1`],
    });
  });

  test('the i18n-bundle command: import, export, --check and usage', async () => {
    const files: Record<string, Record<string, string>> = {
      en: { [k('cli')]: 'From the bundle' },
      pcm: {},
      fr: { 'kept.only.here': 'x' },
    };
    const written: string[] = [];
    const bundleFiles: BundleFiles = {
      read: (locale) => Promise.resolve({ ...files[locale] }),
      write: (locale, text) => {
        written.push(locale);
        files[locale] = JSON.parse(text) as Record<string, string>;
        return Promise.resolve();
      },
    };
    const out: string[] = [];
    const err: string[] = [];
    const io = { out: (line: string) => out.push(line), err: (line: string) => err.push(line) };
    const deps = { translations, files: bundleFiles, io };

    expect(await runI18nBundle(['import', '--locale', 'en'], deps)).toBe(0);
    expect(out).toEqual(['en: 1 of 1 inserted']);

    clock += CATALOGUE_CACHE_MS;
    expect(await runI18nBundle(['export', '--check', '--locale', 'fr'], deps)).toBe(1);
    expect(err.at(-1)).toMatch(/^fr: \d+ key\(s\) differ from version \d+$/);
    expect(written).toEqual([]);
    expect(await runI18nBundle(['export', '--locale', 'fr'], deps)).toBe(0);
    expect(written).toEqual(['fr']);
    expect(files.fr?.[k('greeting')]).toBe('Coucou {name}');
    expect(files.fr?.['kept.only.here']).toBe('x');
    expect(await runI18nBundle(['export', '--check', '--locale', 'fr'], deps)).toBe(0);
    expect(out.at(-1)).toMatch(/^fr: up to date with version \d+$/);

    files.pcm = { [k('cli')]: '{' };
    expect(await runI18nBundle(['import', '--locale', 'pcm'], deps)).toBe(1);
    expect(err.slice(-2)).toEqual([
      'pcm: refused, nothing written',
      `  ${k('cli')}: expect argument closing brace at line 1, column 1`,
    ]);

    for (const argv of [
      [],
      ['sync'],
      ['import', '--check'],
      ['export', '--locale', 'de'],
      ['export', '--x'],
    ]) {
      expect(await runI18nBundle(argv, deps)).toBe(2);
    }
  });

  test('from the shell: the settings, the pools and the bundle files on disk', async () => {
    const root = await mkdtemp(join(tmpdir(), 'i18n-bundle-'));
    try {
      await writeFile(join(root, 'pcm.json'), `{"${k('disk')}": "Na disk"}\n`);
      const lines: string[] = [];
      const io = {
        out: (line: string) => lines.push(line),
        err: (line: string) => lines.push(line),
      };
      const files = directoryBundleFiles(root);
      const code = await runI18nBundleFromEnv(['import', '--locale', 'pcm'], {
        files,
        io,
        source: { ...process.env, I18N_SNAPSHOT_DIR: root },
      });
      expect(code).toBe(0);
      expect(lines).toEqual(['pcm: 1 of 1 inserted']);
      await files.write('pcm', '{}\n');
      expect(await files.read('pcm')).toEqual({});
      expect(BUNDLE_DIR.endsWith('/packages/i18n/src/locales/')).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('the module factory serves the same catalogue as the service it wraps', async () => {
    const module = createTranslationsModule({
      adminDatabase: database,
      memberDatabase: member,
      snapshots,
    });
    clock += CATALOGUE_CACHE_MS;
    expect((await module.catalogue('fr')).etag).toBe((await translations.catalogue('fr')).etag);
  });

  test("versions: each locale's newest published version, 0 before any, kept for the cache window", async () => {
    const newest = async (locale: 'en' | 'pcm' | 'fr') => {
      const [row] = await database.db
        .select({ version: i18nPublishes.version })
        .from(i18nPublishes)
        .where(eq(i18nPublishes.locale, locale))
        .orderBy(desc(i18nPublishes.version))
        .limit(1);
      return row?.version ?? 0;
    };
    clock += CATALOGUE_CACHE_MS;
    const before = await translations.versions();
    expect(before).toEqual({
      en: await newest('en'),
      pcm: await newest('pcm'),
      fr: await newest('fr'),
    });
    expect(before.fr).toBeGreaterThan(0);

    await save(editor.cookie, k('greeting'), 'fr', { value: 'Bonjour {name}' });
    await review(reviewer.cookie, k('greeting'), 'fr');
    const next = await json<{ version: number }>(await publish(editor.cookie, 'fr'));
    expect(next.version).toBe(before.fr + 1);
    // Inside the window the bootstrap still reads the versions it read; after it, the new one.
    expect(await translations.versions()).toEqual(before);
    clock += CATALOGUE_CACHE_MS;
    expect(await translations.versions()).toEqual({ ...before, fr: next.version });

    // A locale with no publish reads 0, and no snapshot is ever read for a version.
    const none = createTranslations({
      repository: {
        ...createTranslationsRepository({ admin: database, member }),
        latestPublish: () => Promise.resolve(null),
      },
      snapshots: createMemorySnapshotStore(),
    });
    expect(await none.versions()).toEqual({ en: 0, pcm: 0, fr: 0 });
    const unreadable = createTranslations({
      repository: createTranslationsRepository({ admin: database, member }),
      snapshots: { durable: true, get: () => Promise.resolve(null), put: () => Promise.resolve() },
    });
    expect((await unreadable.versions()).fr).toBe(next.version);
  });

  // P-1273 (TRX-1047): the console offers a publish when a locale's count is above 0, a first
  // publish after an import included. The suite's database holds other rows, so the counts are
  // read relative to a publish.
  test('P-1273: pending counts what a publish would change; 0 right after one; an imported row counts', async () => {
    const pending = async (cookie = editor.cookie) =>
      json<Record<string, number | null>>(await call('GET', '/admin/v1/i18n/pending', cookie));
    const first = await pending();
    expect(Object.keys(first).sort()).toEqual(['en', 'fr', 'pcm']);
    expect((await call('GET', '/admin/v1/i18n/pending', outsider.cookie)).status).toBe(403);

    // A reviewed row counts; publish it, and nothing is left for French.
    // A draft does not count until it is reviewed.
    await save(editor.cookie, k('pending'), 'fr', { value: 'En attente' });
    expect((await pending()).fr).toBe(first.fr);
    await review(reviewer.cookie, k('pending'), 'fr');
    expect((await pending()).fr).toBe((first.fr ?? 0) + 1);
    expect((await publish(editor.cookie, 'fr')).status).toBe(200);
    expect((await pending()).fr).toBe(0);

    // An imported row (written `published`, as `i18n:import` does) is not in the live snapshot:
    // it counts, and a publish takes it, though nothing was reviewed.
    await withAdminTx(database, (tx) =>
      tx.insert(i18nStrings).values({
        key: k('imported'),
        locale: 'fr',
        value: 'Importé',
        status: 'published',
      }),
    );
    expect((await pending()).fr).toBe(1);
    const res = await publish(editor.cookie, 'fr');
    expect(res.status).toBe(200);
    expect((await json<{ changed: number }>(res)).changed).toBe(1);
    expect((await pending()).fr).toBe(0);
    // With nothing pending, a publish is refused, as the count said.
    expect((await json<Problem>(await publish(editor.cookie, 'fr'))).cause).toBe(
      'nothing_to_publish',
    );
  });

  test('unwired, versions refuse like every other operation', async () => {
    await expect(unwiredTranslations.versions()).rejects.toMatchObject({
      code: 'dependency_unavailable',
    });
  });
});

describe('GET /public/v1/i18n/{locale} without the module (P-0603)', () => {
  test('answers 503 dependency_unavailable, as declared', async () => {
    const app = createApp(testAppDeps());
    await expectContract(publicI18nCatalogueRoute, await app.request('/public/v1/i18n/fr'), 503);
  });
});
