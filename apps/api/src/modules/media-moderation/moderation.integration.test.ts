import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, outsideTransaction, withAdminTx, type Database } from '@1minitman/db';
import { CASE_PRIORITY } from '@1minitman/db/schema';
import { withSharedTablesLock } from '@1minitman/db/test-support';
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
import { createAdminGuards } from '../../platform/auth';
import { testAppDeps } from '../../platform/observability/test-support';
import { adminScopes, createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import type { MemberNotifier } from './application/ports';
import { createModerationModule } from './index';
import {
  endPlacementForTest,
  placeMemberForTest,
} from '../member-identity/member-location.test-support';

/** P-1055: a fixed id for fixture keys, so they have the layout media.process writes. */
const KEYED = '0190a000-0000-7000-8000-0000000000a1';

// MOD-04-API-05 on PostgreSQL: A13 (rules 16–21) and the shared claim rules (TRX-206). Every row
// is synthetic and this run's own (its members, media and cases), removed after; assertions read
// only those rows.

const url = process.env.ADMIN_DATABASE_URL;

type Who = { adminId: string; cookie: string };
type Json = Record<string, unknown>;

describe.skipIf(!url)('A13 moderation on PostgreSQL', () => {
  let database: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  /** What the member was told (P-0646); production sends nothing yet (GAP-MOD04-13). */
  const notices: Parameters<MemberNotifier>[0][] = [];
  let prodApp: ReturnType<typeof createApp>;
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const admins: string[] = [];
  const roleIds: string[] = [];
  const members: string[] = [];
  const published: { type: string; data: unknown }[] = [];
  /** The life of each preview link signed (P-0995: `storage.download_url_seconds`, set to 150). */
  const linkSeconds: (number | undefined)[] = [];
  let global: Who;
  let other: Who;
  let ghana: Who;
  let faceQueue: Who;
  let n = 0;
  // P-1007: the detail's history length, set by the test that reads it.
  let historyMax = 50;

  const makeAdmin = async (
    label: string,
    scope: { kind: string; value?: string },
    /** P-0985: a second role, of another permission, in its own scope. */
    extra?: { permission: string; scope: { kind: string; value?: string } },
  ): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [role] = await tx
        .insert(adminRoles)
        .values({
          key: `t_mod_${label}_${letters}`,
          name: `Test ${label}`,
          description: 'A13 moderation test role',
        })
        .returning({ id: adminRoles.id });
      roleIds.push(role!.id);
      await tx
        .insert(adminRolePermissions)
        .values({ roleId: role!.id, permissionKey: 'media.moderate' });
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `${label}.${run}@1minit.com`,
          fullName: 'Synthetic Moderator',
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
      if (extra) {
        const [second] = await tx
          .insert(adminRoles)
          .values({
            key: `t_mod_${label}_x_${letters}`,
            name: `Test ${label} other`,
            description: 'A13 moderation test role (another permission)',
          })
          .returning({ id: adminRoles.id });
        roleIds.push(second!.id);
        await tx
          .insert(adminRolePermissions)
          .values({ roleId: second!.id, permissionKey: extra.permission });
        await tx.insert(adminUserRoles).values({
          adminId: user!.id,
          roleId: second!.id,
          scopeKind: extra.scope.kind as 'global',
          ...(extra.scope.value ? { scopeValue: extra.scope.value } : {}),
        });
      }
      await tx.insert(adminMfaFactors).values({
        adminId: user!.id,
        kind: 'totp',
        label: 'test',
        totpSecretEnc: new Uint8Array([1]),
        confirmedAt: new Date(),
      });
      return user!.id;
    });
    const [factor] = await database.db
      .select({ id: adminMfaFactors.id })
      .from(adminMfaFactors)
      .where(eq(adminMfaFactors.adminId, adminId));
    const issued = await access.sessions.issue({
      adminId,
      mfaFactorId: factor!.id,
      idleMinutes: 30,
    });
    admins.push(adminId);
    return {
      adminId,
      cookie: sessionCookie('local', issued.token, new Date(Date.now() + 3_600_000)).split(';')[0]!,
    };
  };

  const member = async (country = 'NG') => {
    n += 1;
    const [row] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO users (email) VALUES (${`mod.${run}.${n}@example.test`})
      RETURNING id::text AS id`);
    await database.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
      VALUES (${row!.id}::uuid, ${`Mod${n}`}, DATE '1995-01-01', 'woman', 'men', 'long_term')`);
    // P-0952: the country is set by the location write, as a real member's is.
    await placeMemberForTest(row!.id, country);
    members.push(row!.id);
    return row!.id;
  };

  /** A photo waiting for review, as WRK-01 leaves it, with its cases and (maybe) its slot. */
  const waiting = async (
    options: {
      kind?: string;
      cases?: string[];
      faceMatch?: string;
      moderation?: string;
      colour?: boolean;
      slot?: 'main' | 'hidden' | null;
      country?: string;
      userId?: string;
      /** `media_assets.variants`; by default one `review` rendition. */
      variants?: Record<string, { key: string; mime: string; bytes?: number }>;
    } = {},
  ) => {
    const userId = options.userId ?? (await member(options.country));
    n += 1;
    const kind = options.kind ?? 'photo';
    const audio = kind.startsWith('voice');
    const [media] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, duration_ms, status,
                                face_match, moderation_status, colour_filter_detected, variants)
      VALUES (${userId}::uuid, ${kind}::media_kind_t, ${`t/${run}/${n}`},
              ${audio ? 'audio/ogg' : 'image/jpeg'}, 1000, ${audio ? 5000 : null}, 'processing',
              ${options.faceMatch ?? (audio ? 'not_required' : 'match')}::face_match_t,
              ${options.moderation ?? 'flagged'}::moderation_status_t, ${options.colour ?? false},
              ${JSON.stringify(options.variants ?? { review: { key: `u/${userId}/${KEYED}/original.jpg`, mime: 'image/jpeg' } })}::jsonb)
      RETURNING id::text AS id`);
    const mediaId = media!.id;
    if (options.slot) {
      await database.db.execute(sql`
        INSERT INTO profile_media (user_id, media_id, kind, position, is_main, hidden_reason)
        VALUES (${userId}::uuid, ${mediaId}::uuid, 'photo', 1, ${options.slot === 'main'},
                ${options.slot === 'hidden' ? 'moderation' : null})`);
    }
    for (const caseKind of options.cases ?? ['media_review']) {
      await database.db.execute(sql`
        INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, country,
                                      sla_due_at)
        VALUES (${caseKind}::case_kind_t, ${userId}::uuid, 'media_assets', ${mediaId}::uuid,
                ${options.country ?? 'NG'}, now() + interval '24 hours')`);
    }
    return { userId, mediaId };
  };

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 6 });
    access = createAdminAccess({ appEnv: 'local', database });
    global = await makeAdmin('global', { kind: 'global' });
    other = await makeAdmin('other', { kind: 'global' });
    ghana = await makeAdmin('ghana', { kind: 'country', value: 'GH' });
    faceQueue = await makeAdmin('face', { kind: 'queue', value: 'face_mismatch_review' });
    const base = testAppDeps();
    const config = {
      getOr: (key: string, fallback: unknown) =>
        Promise.resolve(
          key === 'media.bulk_decide_max'
            ? 3
            : key === 'storage.download_url_seconds'
              ? 150
              : fallback,
        ),
    } as never;
    const hub = {
      publishToAll: (event: { type: string; data: unknown }) => {
        published.push({ type: event.type, data: event.data });
        return Promise.resolve(1);
      },
    } as never;
    const storage = {
      presignDownload: (
        ref: { bucket: string; key: string },
        options?: { expiresInSeconds?: number },
      ) => {
        linkSeconds.push(options?.expiresInSeconds);
        return {
          url: `https://signed.example.test/${ref.bucket}/${ref.key}`,
          expiresAt: new Date(Date.now() + 300_000),
        };
      },
    };
    const surfaces = (appEnv: string) => ({
      ...base.surfaces,
      auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
      adminAccess: { readMe: access.readMe },
      mediaModeration: {
        moderation: createModerationModule({
          database,
          config,
          appEnv,
          adminStream: hub,
          storage,
          logger: base.logger,
          historyMax: () => historyMax,
          notify: (n) => {
            notices.push(n);
            return Promise.resolve();
          },
        }),
        scopesOf: (adminId: string, permission: string) =>
          adminScopes(database, adminId, permission),
      },
    });
    app = createApp({ ...base, surfaces: surfaces('local') });
    prodApp = createApp({ ...base, surfaces: surfaces('production') });
  });

  afterAll(async () => {
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
          // `moderation_actions` is append-only (its trigger refuses even the ON DELETE SET NULL
          // of a deleted case or member), so rows the ledger points at stay, synthetic and unread.
          const ids = sql`${`{${members.join(',')}}`}::uuid[]`;
          await tx.execute(sql`
            DELETE FROM moderation_cases c WHERE c.subject_user_id = ANY(${ids})
               AND NOT EXISTS (SELECT 1 FROM moderation_actions a WHERE a.case_id = c.id)`);
          await tx.execute(sql`
            DELETE FROM users u WHERE u.id = ANY(${ids})
               AND NOT EXISTS (SELECT 1 FROM moderation_actions a WHERE a.target_user_id = u.id)
               AND NOT EXISTS (SELECT 1 FROM moderation_cases c WHERE c.subject_user_id = u.id)`);
          await tx.delete(adminUserRoles).where(inArray(adminUserRoles.adminId, admins));
          await tx
            .delete(adminRolePermissions)
            .where(inArray(adminRolePermissions.roleId, roleIds));
          await tx.delete(adminRoles).where(inArray(adminRoles.id, roleIds));
          await tx
            .update(adminSessions)
            .set({ revokedAt: new Date(), revokeReason: 'test_cleanup' })
            .where(and(inArray(adminSessions.adminId, admins), isNull(adminSessions.revokedAt)));
        }),
      url,
    );
    await database.close();
    // P-0952: last, once the file's members are gone.
    await endPlacementForTest();
  });

  const call = (who: Who, method: string, path: string, body?: unknown, on = app) =>
    on.request(`/admin/v1${path}`, {
      method,
      headers: {
        cookie: who.cookie,
        'cf-connecting-ip': '203.0.113.9',
        ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const json = async (res: Response) => (await res.json()) as Json;
  const reason = 'checked against the photo rules';
  const auditOf = async (targetId: string) =>
    (
      await database.db.execute<{ action: string }>(sql`
        SELECT action FROM admin_audit_log WHERE target_id = ${targetId} ORDER BY id`)
    ).map((row) => row.action);
  const actionsOf = async (targetId: string) =>
    (
      await database.db.execute<{ action: string; reason_code: string }>(sql`
        SELECT action::text AS action, reason_code FROM moderation_actions
         WHERE target_id = ${targetId}::uuid ORDER BY created_at, id`)
    ).map((row) => [row.action, row.reason_code]);
  const casesOf = async (mediaId: string) =>
    database.db.execute<{ kind: string; status: string; priority: number; escalated: boolean }>(sql`
      SELECT kind::text AS kind, status::text AS status, priority, escalated_at IS NOT NULL AS escalated
        FROM moderation_cases WHERE source_id = ${mediaId}::uuid ORDER BY kind`);
  const mediaOf = async (mediaId: string) => {
    const [row] = await database.db.execute<Json>(sql`
      SELECT status::text AS status, moderation_status::text AS moderation_status,
             face_match::text AS face_match FROM media_assets WHERE id = ${mediaId}::uuid`);
    return row!;
  };
  const queueIds = async (who: Who, query: string) => {
    const res = await call(who, 'GET', `/media/queue?${query}&limit=100`);
    expect(res.status).toBe(200);
    return ((await json(res)).items as Json[]).map((item) => item.media_id ?? item.answer_id);
  };

  test('the queue: each tab, in scope only', async () => {
    const both = await waiting({
      cases: ['media_review', 'face_mismatch_review'],
      faceMatch: 'manual_review',
    });
    const ghanaian = await waiting({ country: 'GH' });
    expect(await queueIds(global, 'tab=media')).toEqual(
      expect.arrayContaining([both.mediaId, ghanaian.mediaId]),
    );
    expect(await queueIds(global, 'tab=face_match')).toContain(both.mediaId);
    // A country scope sees its country's cases only; a queue scope its queue only.
    const seenByGhana = await queueIds(ghana, 'tab=media');
    expect(seenByGhana).toContain(ghanaian.mediaId);
    expect(seenByGhana).not.toContain(both.mediaId);
    expect(await queueIds(faceQueue, 'tab=media')).toEqual([]);
    expect(await queueIds(faceQueue, 'tab=face_match')).toContain(both.mediaId);
    // Filters.
    expect(await queueIds(global, `tab=media&country=GH`)).not.toContain(both.mediaId);
    expect(await queueIds(global, 'tab=media&kind=clip')).not.toContain(both.mediaId);
    expect(await queueIds(global, 'tab=group_avatars')).toEqual([]);
    const page = await json(await call(global, 'GET', '/media/queue?tab=face_match&limit=25'));
    expect((page.items as Json[]).find((item) => item.media_id === both.mediaId)).toMatchObject({
      type: 'media',
      kind: 'face_mismatch_review',
      case_status: 'queued',
      status: 'processing',
      face_match: 'manual_review',
    });
  });

  describe('P-1211: the queue pages in CASE_QUEUE_ORDER (GAP-MOD04-26)', () => {
    /** Base64url JSON in the cursor's own shape, for cursors this API no longer issues. */
    const forged = (payload: Json) => Buffer.from(JSON.stringify(payload)).toString('base64url');
    /** The members whose seeded cases are removed after each test. */
    const seededMembers: string[] = [];
    // The seeds outrank other tests' cases (priority 4 and 5, earlier SLAs), so they are removed
    // before the next test reads the queue's first page.
    afterEach(async () => {
      const ids = sql`${`{${seededMembers.splice(0).join(',')}}`}::uuid[]`;
      // A case is all the queue reads; the media rows go with the members in afterAll.
      await withAdminTx(database, (tx) =>
        tx.execute(sql`DELETE FROM moderation_cases WHERE subject_user_id = ANY(${ids})`),
      );
    });
    /**
     * 55 media cases of one member under this seed's own label (the `label` filter lists only
     * them): every priority 1–5, SLAs on an 11-slot grid from 2.5 hours overdue, so ties in
     * priority and SLA (broken by the case id) are common and SLA order differs from queue order.
     */
    const seedQueue = async () => {
      const userId = await member();
      seededMembers.push(userId);
      n += 1;
      const label = `p1211-${run}-${n}`;
      const seeded = await database.db.execute<{ id: string }>(sql`
        WITH m AS (
          INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status, face_match,
                                    moderation_status, moderation_labels)
          SELECT ${userId}::uuid, 'photo', ${`t/${run}/${label}/`} || i, 'image/jpeg', 1000,
                 'processing', 'match', 'flagged', ${JSON.stringify({ [label]: 0.9 })}::jsonb
            FROM generate_series(0, 54) AS i
          RETURNING id, storage_key)
        INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, country,
                                      priority, sla_due_at)
        SELECT 'media_review', ${userId}::uuid, 'media_assets', m.id, 'NG',
               1 + (i * 7) % 5,
               date_trunc('minute', now()) + ((i * 13) % 11 - 5) * interval '30 minutes'
          FROM m, LATERAL (SELECT split_part(m.storage_key, '/', 4)::int AS i) k
        RETURNING id::text AS id`);
      const ordered = await database.db.execute<{ id: string; priority: number }>(sql`
        SELECT id::text AS id, priority FROM moderation_cases
         WHERE id = ANY(${`{${seeded.map((row) => row.id).join(',')}}`}::uuid[])
         ORDER BY priority DESC, sla_due_at ASC, id ASC`);
      return {
        label,
        expected: ordered.map((row) => row.id),
        priorities: ordered.map((row) => row.priority),
      };
    };
    const caseIdsOf = (page: Json) => (page.items as Json[]).map((item) => item.case_id as string);

    /** Walks every page forwards, then back from the last page; returns both, page by page. */
    const walk = async (
      pageOf: (query: string) => Promise<Json>,
      idsOf: (page: Json) => string[],
    ) => {
      const forward: string[][] = [];
      let page = await pageOf('limit=25');
      forward.push(idsOf(page));
      while (page.next_cursor) {
        page = await pageOf(`limit=25&cursor=${page.next_cursor as string}`);
        forward.push(idsOf(page));
      }
      const backward: string[][] = [];
      while (page.prev_cursor) {
        page = await pageOf(`limit=25&cursor=${page.prev_cursor as string}`);
        backward.unshift(idsOf(page));
      }
      return { forward, backward };
    };

    test('priority first, then SLA, then the case id; an overdue low-priority case waits', async () => {
      const { label, expected, priorities } = await seedQueue();
      const res = await call(global, 'GET', `/media/queue?tab=media&label=${label}&limit=100`);
      expect(res.status).toBe(200);
      const page = await json(res);
      expect(caseIdsOf(page)).toEqual(expected);
      const items = page.items as Json[];
      expect(items.map((item) => item.priority)).toEqual(priorities);
      expect(priorities[0]).toBe(5);
      expect(priorities.at(-1)).toBe(1);
      // The most overdue case at priority 1 comes after every priority-5 case due later.
      const due = (item: Json) => Date.parse(item.sla_due_at as string);
      const late = items.filter((item) => item.priority === 1);
      expect(Math.min(...late.map(due))).toBeLessThan(Math.max(...items.slice(0, 5).map(due)));
      expect(page.has_more).toBe(false);
    });

    test('pages of 25 cross priority boundaries forwards and backwards, each case once', async () => {
      const { label, expected, priorities } = await seedQueue();
      const pageOf = async (query: string) => {
        const res = await call(global, 'GET', `/media/queue?tab=media&label=${label}&${query}`);
        expect(res.status).toBe(200);
        return json(res);
      };
      const { forward, backward } = await walk(pageOf, caseIdsOf);
      expect(forward.map((ids) => ids.length)).toEqual([25, 25, 5]);
      expect(forward.flat()).toEqual(expected);
      expect(new Set(forward.flat()).size).toBe(55);
      expect(backward).toEqual(forward.slice(0, -1));
      // The pages break inside runs of one priority and cross from one priority to the next.
      expect(new Set(priorities.slice(20, 30)).size).toBeGreaterThan(1);
    });

    test('a cursor of the old SLA-only order, or a malformed queue key, is a 422 and never a page', async () => {
      const { label } = await seedQueue();
      const first = await json(
        await call(global, 'GET', `/media/queue?tab=media&label=${label}&limit=25`),
      );
      const issued = JSON.parse(
        Buffer.from(first.next_cursor as string, 'base64url').toString('utf8'),
      ) as Json;
      // The key carries both: `<priority>,<sla microseconds>`.
      expect(issued).toMatchObject({ l: 'admin.media_queue', s: 'queue' });
      expect(issued.k).toMatch(/^[1-5],-?\d+$/);
      const sla = String(issued.k).split(',')[1];
      const old = forged({ ...issued, s: 'oldest', k: sla });
      const bareKey = forged({ ...issued, k: sla });
      const badLead = forged({ ...issued, k: `x,${sla}` });
      for (const cursor of [old, bareKey, badLead]) {
        const res = await call(
          global,
          'GET',
          `/media/queue?tab=media&label=${label}&limit=25&cursor=${cursor}`,
        );
        expect(res.status).toBe(422);
        expect((await json(res)).errors).toEqual([expect.objectContaining({ path: 'cursor' })]);
      }
    });
  });

  test('queue cards carry a 5-minute thumbnail: the smallest kept rendition, never the blurred one (P-0891)', async () => {
    const sized = await waiting({
      variants: {
        review: { key: `u/${KEYED}/${KEYED}/review.jpg`, mime: 'image/jpeg', bytes: 90_000 },
        w320: { key: `u/${KEYED}/${KEYED}/w320.jpg`, mime: 'image/jpeg', bytes: 12_000 },
        blurred: { key: `u/${KEYED}/${KEYED}/blurred.jpg`, mime: 'image/jpeg', bytes: 2_000 },
      },
    });
    const unsized = await waiting();
    const processing = await waiting({ variants: {} });
    // P-1055 (TRX-831): a key outside the layout media.process writes is never signed.
    const odd = await waiting({
      variants: { review: { key: 'u/elsewhere/review.jpg', mime: 'image/jpeg' } },
    });
    linkSeconds.length = 0;
    const page = await json(await call(global, 'GET', '/media/queue?tab=media&limit=100'));
    // Each thumbnail lives `storage.download_url_seconds` (P-0995).
    expect(linkSeconds.length).toBeGreaterThan(0);
    expect(new Set(linkSeconds)).toEqual(new Set([150]));
    const card = (mediaId: string) =>
      (page.items as Json[]).find((item) => item.media_id === mediaId)!;
    expect(card(sized.mediaId).preview_url).toBe(
      `https://signed.example.test/variants/u/${KEYED}/${KEYED}/w320.jpg`,
    );
    const expires = Date.parse(card(sized.mediaId).preview_expires_at as string) - Date.now();
    expect(expires).toBeGreaterThan(0);
    expect(expires).toBeLessThanOrEqual(300_000);
    // No stored sizes: the review rendition.
    expect(card(unsized.mediaId).preview_url).toBe(
      `https://signed.example.test/variants/u/${unsized.userId}/${KEYED}/original.jpg`,
    );
    // Nothing processed yet: no link.
    expect(card(processing.mediaId)).toMatchObject({ preview_url: null, preview_expires_at: null });
    expect(card(odd.mediaId)).toMatchObject({ preview_url: null, preview_expires_at: null });
  });

  test('the prompts tab lists answers waiting for moderation, in scope', async () => {
    const userId = await member();
    const [answer] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO prompt_answers (user_id, prompt_id, position, kind, text_answer, moderation_status)
      VALUES (${userId}::uuid, (SELECT id FROM prompts ORDER BY sort LIMIT 1), 1, 'text',
              'Market runs', 'flagged')
      RETURNING id::text AS id`);
    expect(await queueIds(global, 'tab=prompts')).toContain(answer!.id);
    expect(await queueIds(ghana, 'tab=prompts')).not.toContain(answer!.id);
  });

  test('detail: the media, its cases, a preview of the reviewed rendition; 404 out of scope', async () => {
    const { mediaId, userId } = await waiting();
    const res = await call(global, 'GET', `/media/${mediaId}`);
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body).toMatchObject({ media_id: mediaId, member: { user_id: userId, country: 'NG' } });
    expect((body.preview as Json).url).toBe(
      `https://signed.example.test/variants/u/${userId}/${KEYED}/original.jpg`,
    );
    expect(body.cases as Json[]).toHaveLength(1);
    // P-1042 (TRX-818): opening the item writes member.view for its owner, under media.moderate.
    const views = async () =>
      (
        await database.db.execute<{ action: string; target_type: string; permission_key: string }>(
          sql`SELECT action, target_type, permission_key FROM admin_audit_log
               WHERE target_id = ${userId} ORDER BY id`,
        )
      ).map((r) => ({ ...r }));
    const view = { action: 'member.view', target_type: 'users', permission_key: 'media.moderate' };
    expect(await views()).toEqual([view]);
    expect(await auditOf(mediaId)).toEqual([]);
    expect((await call(ghana, 'GET', `/media/${mediaId}`)).status).toBe(404);
    expect((await call(global, 'GET', `/media/${crypto.randomUUID()}`)).status).toBe(404);
    // A refusal (out of scope) writes nothing.
    expect(await views()).toEqual([view]);
  });

  test('detail: the media’s newest media.history_max actions, read per request (P-1007)', async () => {
    const { mediaId, userId } = await waiting();
    const acted = async (action: string, seconds: number) =>
      (
        await database.db.execute<{ id: string }>(sql`
          INSERT INTO moderation_actions (actor_kind, admin_id, target_user_id, target_type,
                                          target_id, action, reason_code, created_at)
          VALUES ('admin', ${global.adminId}::uuid, ${userId}::uuid, 'media_asset',
                  ${mediaId}::uuid, ${action}::moderation_action_t, 'nudity',
                  now() - make_interval(secs => ${seconds}))
          RETURNING id::text AS id`)
      )[0]!.id;
    const older = await acted('reject_media', 20);
    const newer = await acted('approve_media', 10);
    const actions = async () =>
      ((await json(await call(global, 'GET', `/media/${mediaId}`))).actions as Json[]).map(
        (a) => a.id,
      );
    try {
      historyMax = 1;
      expect(await actions()).toEqual([newer]);
      historyMax = 2;
      expect(await actions()).toEqual([newer, older]);
    } finally {
      historyMax = 50;
    }
  });

  test('reject reasons: the active media_reject codes in sort order, for any scope (P-0891)', async () => {
    // An inactive reason is never offered (a reject refuses it too).
    const retired = `t_mr_${letters}`;
    await database.db.execute(sql`
      INSERT INTO decision_reasons (domain, code, label_key, member_message_key, is_active, sort)
      VALUES ('media_reject', ${retired}, 'reason.media_reject.nudity', NULL, false, 0)`);
    try {
      const res = await call(global, 'GET', '/media/reject-reasons');
      expect(res.status).toBe(200);
      const items = (await json(res)).items as Json[];
      expect(items.map((item) => item.code)).toEqual([
        'contact_details_in_image',
        'nudity',
        'not_you',
        'colour_filter',
        'other_person_main',
      ]);
      expect(items[1]).toEqual({
        code: 'nudity',
        label_key: 'reason.media_reject.nudity',
        member_message_key: 'media.reject.nudity',
        sort: 2,
      });
      // Reasons are not scoped: a queue or a country reviewer picks from the same list.
      for (const who of [faceQueue, ghana]) {
        const scoped = await call(who, 'GET', '/media/reject-reasons');
        expect(scoped.status).toBe(200);
        expect((await json(scoped)).items).toEqual(items);
      }
    } finally {
      await database.db.execute(sql`
        DELETE FROM decision_reasons WHERE domain = 'media_reject' AND code = ${retired}`);
    }
  });

  test('claim takes every open case; another reviewer is refused; a stale claim may be taken', async () => {
    const { mediaId } = await waiting({
      cases: ['media_review', 'face_mismatch_review'],
      faceMatch: 'manual_review',
    });
    const claimed = await call(global, 'POST', `/media/${mediaId}/claim`);
    expect(claimed.status).toBe(200);
    expect(((await json(claimed)).cases as Json[]).map((c) => c.claimed_by)).toEqual([
      global.adminId,
      global.adminId,
    ]);
    expect(await auditOf(mediaId)).toEqual(['media.claim']);
    expect(published.some((e) => e.type === 'case.claimed')).toBe(true);
    const refused = await call(other, 'POST', `/media/${mediaId}/claim`);
    expect(refused.status).toBe(409);
    expect((await json(refused)).type).toContain('already_claimed');
    // Idle past cases.claim_timeout_minutes (30): another reviewer may take it.
    await database.db.execute(sql`
      UPDATE moderation_cases SET claimed_at = now() - interval '31 minutes'
       WHERE source_id = ${mediaId}::uuid`);
    expect((await call(other, 'POST', `/media/${mediaId}/claim`)).status).toBe(200);
    expect((await call(ghana, 'POST', `/media/${mediaId}/claim`)).status).toBe(404);
  });

  test('a media still in the pipeline cannot be claimed (409 media_not_ready)', async () => {
    const { mediaId } = await waiting({ cases: [] });
    const res = await call(global, 'POST', `/media/${mediaId}/claim`);
    expect(res.status).toBe(409);
    expect((await json(res)).type).toContain('media_not_ready');
  });

  test("release: the caller's claim goes back; someone else's or none is refused", async () => {
    const { mediaId } = await waiting();
    expect((await call(global, 'POST', `/media/${mediaId}/release`, {})).status).toBe(409);
    await call(global, 'POST', `/media/${mediaId}/claim`);
    expect((await call(other, 'POST', `/media/${mediaId}/release`, {})).status).toBe(409);
    const released = await call(global, 'POST', `/media/${mediaId}/release`, { reason });
    expect(released.status).toBe(200);
    expect((await casesOf(mediaId))[0]).toMatchObject({ status: 'queued' });
    expect(await auditOf(mediaId)).toEqual(['media.claim', 'media.release']);
  });

  test('approve: a manual face review needs a face decision; then live, slot shown, cases closed (rule 16)', async () => {
    const { mediaId, userId } = await waiting({
      cases: ['face_mismatch_review'],
      faceMatch: 'manual_review',
      moderation: 'pending',
      slot: 'hidden',
    });
    const missing = await call(global, 'POST', `/media/${mediaId}/decide`, {
      decision: 'approve',
      reason,
    });
    expect(missing.status).toBe(422);
    const res = await call(global, 'POST', `/media/${mediaId}/decide`, {
      decision: 'approve',
      face_match: 'match',
      reason,
    });
    expect(res.status).toBe(200);
    expect(await mediaOf(mediaId)).toEqual({
      status: 'active',
      moderation_status: 'approved',
      face_match: 'match',
    });
    const [slot] = await database.db.execute<{ hidden_reason: string | null }>(sql`
      SELECT hidden_reason FROM profile_media WHERE media_id = ${mediaId}::uuid`);
    expect(slot!.hidden_reason).toBeNull();
    expect((await casesOf(mediaId))[0]).toMatchObject({ status: 'decided' });
    expect(await actionsOf(mediaId)).toEqual([['approve_media', 'approve_media']]);
    expect(await auditOf(mediaId)).toEqual(['media.approve']);
    expect(published.some((e) => e.type === 'queue.counts')).toBe(true);
    // Profile strength recomputed in the same transaction: the shown photo now counts.
    const [profile] = await database.db.execute<{ strength: number }>(sql`
      SELECT profile_strength::int AS strength FROM profiles WHERE user_id = ${userId}::uuid`);
    expect(profile!.strength).toBeGreaterThan(0);
  });

  // P-1054 (TRX-830, M2): the purge a decision schedules or cancels.
  test('reject and hide schedule a purge; approve cancels it', async () => {
    const purgeOf = async (mediaId: string) => {
      const [row] = await database.db.execute<{ reason: string | null; days: number | null }>(sql`
        SELECT purge_reason AS reason,
               round(extract(epoch FROM purge_after - now()) / 86400)::int AS days
          FROM media_assets WHERE id = ${mediaId}::uuid`);
      return { ...row! };
    };
    const rejected = await waiting({ slot: 'hidden' });
    expect(
      (
        await call(global, 'POST', `/media/${rejected.mediaId}/decide`, {
          decision: 'reject',
          reason_code: 'nudity',
          reason,
        })
      ).status,
    ).toBe(200);
    expect(await purgeOf(rejected.mediaId)).toEqual({ reason: 'moderation_rejected', days: 180 });

    const hidden = await waiting({ moderation: 'approved' });
    expect(
      (await call(global, 'POST', `/media/${hidden.mediaId}/decide`, { decision: 'hide', reason }))
        .status,
    ).toBe(200);
    expect(await purgeOf(hidden.mediaId)).toEqual({ reason: 'moderation_hidden', days: 180 });

    // A face the pipeline found not matching was scheduled; the member asked for a review, and a
    // reviewer finds it does match: the purge is cancelled.
    const reviewed = await waiting({
      cases: ['face_mismatch_review'],
      faceMatch: 'manual_review',
      moderation: 'approved',
    });
    await database.db.execute(sql`
      UPDATE media_assets SET purge_reason = 'face_no_match', purge_after = now() + interval '30 days'
       WHERE id = ${reviewed.mediaId}::uuid`);
    expect(
      (
        await call(global, 'POST', `/media/${reviewed.mediaId}/decide`, {
          decision: 'approve',
          face_match: 'match',
          reason,
        })
      ).status,
    ).toBe(200);
    expect(await purgeOf(reviewed.mediaId)).toEqual({ reason: null, days: null });
  });

  test('approve a colour-filtered photo: a readable 409, nothing written', async () => {
    const { mediaId } = await waiting({ colour: true });
    const res = await call(global, 'POST', `/media/${mediaId}/decide`, {
      decision: 'approve',
      reason,
    });
    expect(res.status).toBe(409);
    expect(String((await json(res)).detail)).toContain('colour filter');
    expect((await mediaOf(mediaId)).status).toBe('processing');
    expect(await auditOf(mediaId)).toEqual([]);
  });

  test('reject needs a known media_reject reason; the slot is freed (rule 17)', async () => {
    const { mediaId } = await waiting({ slot: 'hidden' });
    expect(
      (await call(global, 'POST', `/media/${mediaId}/decide`, { decision: 'reject', reason }))
        .status,
    ).toBe(422);
    expect(
      (
        await call(global, 'POST', `/media/${mediaId}/decide`, {
          decision: 'reject',
          reason_code: 'not_a_reason',
          reason,
        })
      ).status,
    ).toBe(422);
    const res = await call(global, 'POST', `/media/${mediaId}/decide`, {
      decision: 'reject',
      reason_code: 'nudity',
      reason,
    });
    expect(res.status).toBe(200);
    expect(await mediaOf(mediaId)).toMatchObject({
      status: 'rejected',
      moderation_status: 'rejected',
    });
    const slots = await database.db.execute(sql`
      SELECT 1 FROM profile_media WHERE media_id = ${mediaId}::uuid`);
    expect(slots).toHaveLength(0);
    expect(await actionsOf(mediaId)).toEqual([['reject_media', 'nudity']]);
    expect(await auditOf(mediaId)).toEqual(['media.reject']);
  });

  test("rule 17: the member's notice carries the reason's member_message_key (P-0646)", async () => {
    const { mediaId, userId } = await waiting({ slot: 'hidden' });
    const [seeded] = await database.db.execute<{ member_message_key: string }>(sql`
      SELECT member_message_key FROM decision_reasons
       WHERE domain = 'media_reject' AND code = 'nudity'`);
    expect(seeded?.member_message_key).toBeTruthy();
    const res = await call(global, 'POST', `/media/${mediaId}/decide`, {
      decision: 'reject',
      reason_code: 'nudity',
      reason,
    });
    expect(res.status).toBe(200);
    expect(notices.filter((n) => n.memberId === userId)).toEqual([
      {
        kind: 'media_rejected',
        memberId: userId,
        reasonCode: 'nudity',
        memberMessageKey: seeded!.member_message_key,
      },
    ]);
  });

  test('hide: a main photo hides the profile instead; another photo hides its slot (rule 18)', async () => {
    const main = await waiting({ slot: 'main' });
    expect(
      (await call(global, 'POST', `/media/${main.mediaId}/decide`, { decision: 'hide', reason }))
        .status,
    ).toBe(200);
    const [profile] = await database.db.execute<{ is_hidden: boolean; hidden_reason: string }>(sql`
      SELECT is_hidden, hidden_reason FROM profiles WHERE user_id = ${main.userId}::uuid`);
    expect(profile).toEqual({ is_hidden: true, hidden_reason: 'main_photo' });
    expect(await auditOf(main.mediaId)).toEqual(['media.hide']);

    const extra = await waiting({ moderation: 'approved' });
    await database.db.execute(sql`
      INSERT INTO profile_media (user_id, media_id, kind, position)
      VALUES (${extra.userId}::uuid, ${extra.mediaId}::uuid, 'photo', 2)`);
    await call(global, 'POST', `/media/${extra.mediaId}/decide`, { decision: 'hide', reason });
    const [slot] = await database.db.execute<{ hidden_reason: string }>(sql`
      SELECT hidden_reason FROM profile_media WHERE media_id = ${extra.mediaId}::uuid`);
    expect(slot!.hidden_reason).toBe('moderation');
    expect((await mediaOf(extra.mediaId)).status).toBe('hidden');
  });

  const holders = async (mediaId: string) =>
    (
      await database.db.execute<{ claimed_by: string | null }>(sql`
        SELECT claimed_by FROM moderation_cases WHERE source_id = ${mediaId}::uuid ORDER BY kind`)
    ).map((row) => row.claimed_by);

  test("another reviewer's fresh claim holds against claim and decide; after the timeout it may be taken", async () => {
    const { mediaId } = await waiting({
      cases: ['media_review', 'face_mismatch_review'],
      faceMatch: 'manual_review',
    });
    expect((await call(other, 'POST', `/media/${mediaId}/claim`)).status).toBe(200);
    expect((await call(global, 'POST', `/media/${mediaId}/claim`)).status).toBe(409);
    const decide = await call(global, 'POST', `/media/${mediaId}/decide`, {
      decision: 'approve',
      face_match: 'match',
      reason,
    });
    expect(decide.status).toBe(409);
    expect((await json(decide)).type).toContain('already_claimed');
    expect(await holders(mediaId)).toEqual([other.adminId, other.adminId]);
    expect((await mediaOf(mediaId)).status).toBe('processing');
    await database.db.execute(sql`
      UPDATE moderation_cases SET claimed_at = now() - interval '31 minutes'
       WHERE source_id = ${mediaId}::uuid`);
    expect(
      (
        await call(global, 'POST', `/media/${mediaId}/decide`, {
          decision: 'approve',
          face_match: 'match',
          reason,
        })
      ).status,
    ).toBe(200);
  });

  test("a non-holder's release changes nothing: the holder keeps the claim", async () => {
    const { mediaId } = await waiting();
    await call(global, 'POST', `/media/${mediaId}/claim`);
    const refused = await call(other, 'POST', `/media/${mediaId}/release`, { reason });
    expect(refused.status).toBe(409);
    expect(await holders(mediaId)).toEqual([global.adminId]);
    expect((await casesOf(mediaId))[0]).toMatchObject({ status: 'claimed' });
  });

  test('approve shows only a slot hidden for review; a lapsed-plan or pending-upgrade slot stays hidden', async () => {
    for (const reasonHidden of ['plan_lapsed', 'pending_upgrade']) {
      const { mediaId, userId } = await waiting();
      await database.db.execute(sql`
        INSERT INTO profile_media (user_id, media_id, kind, position, hidden_reason)
        VALUES (${userId}::uuid, ${mediaId}::uuid, 'photo', 2, ${reasonHidden})`);
      expect(
        (await call(global, 'POST', `/media/${mediaId}/decide`, { decision: 'approve', reason }))
          .status,
      ).toBe(200);
      const [slot] = await database.db.execute<{ hidden_reason: string }>(sql`
        SELECT hidden_reason FROM profile_media WHERE media_id = ${mediaId}::uuid`);
      expect(slot!.hidden_reason).toBe(reasonHidden);
    }
  });

  test('rejecting the main photo frees the slot and hides the profile (rules 17, 18)', async () => {
    const main = await waiting({ slot: 'main' });
    expect(
      (
        await call(global, 'POST', `/media/${main.mediaId}/decide`, {
          decision: 'reject',
          reason_code: 'nudity',
          reason,
        })
      ).status,
    ).toBe(200);
    const slots = await database.db.execute(sql`
      SELECT 1 FROM profile_media WHERE media_id = ${main.mediaId}::uuid`);
    expect(slots).toHaveLength(0);
    expect(await profileOf(main.userId)).toEqual({ is_hidden: true, hidden_reason: 'main_photo' });
  });

  const profileOf = async (userId: string) => {
    const [row] = await database.db.execute<{
      is_hidden: boolean;
      hidden_reason: string | null;
    }>(sql`
      SELECT is_hidden, hidden_reason FROM profiles WHERE user_id = ${userId}::uuid`);
    return row!;
  };
  /** A new main photo for the member, waiting for review, in the main slot. */
  const newMain = async (userId: string) => {
    await database.db.execute(
      sql`DELETE FROM profile_media WHERE user_id = ${userId}::uuid AND is_main`,
    );
    return waiting({ userId, slot: 'main' });
  };

  test('a new main photo that passes lifts the main-photo hide (rule 18, TRX-212)', async () => {
    const main = await waiting({ slot: 'main' });
    await call(global, 'POST', `/media/${main.mediaId}/decide`, { decision: 'hide', reason });
    expect(await profileOf(main.userId)).toEqual({ is_hidden: true, hidden_reason: 'main_photo' });
    // Approving a photo that is not the main one changes nothing.
    const extra = await waiting({ userId: main.userId });
    await call(global, 'POST', `/media/${extra.mediaId}/decide`, { decision: 'approve', reason });
    expect(await profileOf(main.userId)).toEqual({ is_hidden: true, hidden_reason: 'main_photo' });
    const next = await newMain(main.userId);
    expect(
      (await call(global, 'POST', `/media/${next.mediaId}/decide`, { decision: 'approve', reason }))
        .status,
    ).toBe(200);
    expect(await profileOf(main.userId)).toEqual({ is_hidden: false, hidden_reason: null });
  });

  test("a sanction's restricted hide is never lifted by the main-photo path, in either order", async () => {
    // Sanction first: hiding the main photo keeps `restricted`; a new main photo lifts nothing.
    const first = await waiting({ slot: 'main' });
    await database.db.execute(sql`
      UPDATE profiles SET is_hidden = true, hidden_reason = 'restricted'
       WHERE user_id = ${first.userId}::uuid`);
    await call(global, 'POST', `/media/${first.mediaId}/decide`, { decision: 'hide', reason });
    expect(await profileOf(first.userId)).toEqual({ is_hidden: true, hidden_reason: 'restricted' });
    const firstNext = await newMain(first.userId);
    await call(global, 'POST', `/media/${firstNext.mediaId}/decide`, {
      decision: 'approve',
      reason,
    });
    expect(await profileOf(first.userId)).toEqual({ is_hidden: true, hidden_reason: 'restricted' });

    // Main-photo hide first, then a sanction (MOD-05 replaces the reason): still never lifted.
    const second = await waiting({ slot: 'main' });
    await call(global, 'POST', `/media/${second.mediaId}/decide`, { decision: 'hide', reason });
    await database.db.execute(sql`
      UPDATE profiles SET hidden_reason = 'restricted' WHERE user_id = ${second.userId}::uuid`);
    const secondNext = await newMain(second.userId);
    await call(global, 'POST', `/media/${secondNext.mediaId}/decide`, {
      decision: 'approve',
      reason,
    });
    expect(await profileOf(second.userId)).toEqual({
      is_hidden: true,
      hidden_reason: 'restricted',
    });
  });

  // Every decision takes the member's media lock first (#385's rule), so a member reorder never
  // interleaves with it. Racing requests does not overlap reliably, so the lock is held from another
  // connection: a decision and a bulk decision must both wait for it, then go through.
  test("a decision and a bulk decision wait for the member's media lock, then go through", async () => {
    const single = await waiting();
    const bulk = await waiting();
    const settled = { single: false, bulk: false };
    let pending: Promise<Response[]> | undefined;
    await database.db.transaction(async (tx) => {
      await tx.execute(sql`
        SELECT pg_advisory_xact_lock(hashtextextended(${`media:${single.userId}`}, 0)),
               pg_advisory_xact_lock(hashtextextended(${`media:${bulk.userId}`}, 0))`);
      const track = async (which: 'single' | 'bulk', request: Response | Promise<Response>) => {
        const res = await request;
        settled[which] = true;
        return res;
      };
      // Two second actors on purpose (P-1411): both must wait for the locks held here.
      pending = outsideTransaction(() =>
        Promise.all([
          track(
            'single',
            call(global, 'POST', `/media/${single.mediaId}/decide`, {
              decision: 'approve',
              reason,
            }),
          ),
          track(
            'bulk',
            call(global, 'POST', '/media/bulk-decide', {
              decision: 'approve',
              media_ids: [bulk.mediaId],
              reason,
            }),
          ),
        ]),
      );
      await Bun.sleep(750);
      expect(settled).toEqual({ single: false, bulk: false });
    });
    const [one, many] = await pending!;
    expect([one!.status, many!.status]).toEqual([200, 200]);
    expect((await mediaOf(single.mediaId)).status).toBe('active');
    expect((await mediaOf(bulk.mediaId)).status).toBe('active');
  });

  test('escalate: back to the queue at the highest priority, the media unchanged', async () => {
    const { mediaId } = await waiting();
    await call(global, 'POST', `/media/${mediaId}/claim`);
    const res = await call(global, 'POST', `/media/${mediaId}/decide`, {
      decision: 'escalate',
      reason,
    });
    expect(res.status).toBe(200);
    expect((await casesOf(mediaId))[0]).toMatchObject({
      status: 'queued',
      priority: CASE_PRIORITY.highest,
      escalated: true,
    });
    expect((await mediaOf(mediaId)).status).toBe('processing');
    expect(await auditOf(mediaId)).toEqual(['media.claim', 'media.escalate']);
  });

  test("a decision on someone else's live claim is refused; out of scope is 404 (rule 21)", async () => {
    const { mediaId } = await waiting();
    await call(other, 'POST', `/media/${mediaId}/claim`);
    expect(
      (await call(global, 'POST', `/media/${mediaId}/decide`, { decision: 'approve', reason }))
        .status,
    ).toBe(409);
    expect(
      (await call(ghana, 'POST', `/media/${mediaId}/decide`, { decision: 'approve', reason }))
        .status,
    ).toBe(404);
  });

  test('bulk: media only, within the limit, one ledger row each and one audit row (rule 20)', async () => {
    const one = await waiting();
    const two = await waiting();
    const res = await call(global, 'POST', '/media/bulk-decide', {
      decision: 'reject',
      media_ids: [one.mediaId, two.mediaId],
      reason_code: 'nudity',
      reason,
    });
    expect(res.status).toBe(200);
    expect((await json(res)).decided).toBe(2);
    expect(await actionsOf(one.mediaId)).toEqual([['reject_media', 'nudity']]);
    expect(await actionsOf(two.mediaId)).toEqual([['reject_media', 'nudity']]);
    const [bulk] = await database.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM admin_audit_log
       WHERE action = 'media.bulk_decide' AND after::text LIKE ${`%${one.mediaId}%`}`);
    expect(bulk!.n).toBe(1);
    expect(await auditOf(one.mediaId)).toEqual([]);

    // An unknown reason is refused before anything is decided.
    const third = await waiting();
    const unknown = await call(global, 'POST', '/media/bulk-decide', {
      decision: 'reject',
      media_ids: [third.mediaId],
      reason_code: 'not_a_reason',
      reason,
    });
    expect(unknown.status).toBe(422);
    expect((await mediaOf(third.mediaId)).status).toBe('processing');

    const voice = await waiting({ kind: 'voice_prompt' });
    const photo = await waiting();
    const withVoice = await call(global, 'POST', '/media/bulk-decide', {
      decision: 'approve',
      media_ids: [photo.mediaId, voice.mediaId],
      reason,
    });
    expect(withVoice.status).toBe(422);
    // All or nothing: the photo was not decided either.
    expect((await mediaOf(photo.mediaId)).status).toBe('processing');
    // `media.bulk_decide_max` is 3 here.
    const four = Array.from({ length: 4 }, () => crypto.randomUUID());
    expect(
      (
        await call(global, 'POST', '/media/bulk-decide', {
          decision: 'approve',
          media_ids: four,
          reason,
        })
      ).status,
    ).toBe(422);
    const fiftyOne = Array.from({ length: 51 }, () => crypto.randomUUID());
    expect(
      (
        await call(global, 'POST', '/media/bulk-decide', {
          decision: 'approve',
          media_ids: fiftyOne,
          reason,
        })
      ).status,
    ).toBe(422);
  });

  test('prompts: approve, or remove with no Undo; refused in production until GAP-MOD04-12 (rule 19)', async () => {
    const userId = await member();
    const insert = async (position: number) => {
      const [row] = await database.db.execute<{ id: string }>(sql`
        INSERT INTO prompt_answers (user_id, prompt_id, position, kind, text_answer, moderation_status)
        VALUES (${userId}::uuid, (SELECT id FROM prompts ORDER BY sort OFFSET ${position} LIMIT 1),
                ${position}, 'text', 'Beach days', 'flagged')
        RETURNING id::text AS id`);
      return row!.id;
    };
    const kept = await insert(1);
    const approved = await call(global, 'POST', `/prompts/${kept}/decide`, {
      decision: 'approve',
      reason,
    });
    expect(approved.status).toBe(200);
    expect(await json(approved)).toMatchObject({ moderation_status: 'approved', removed_at: null });
    expect(await auditOf(kept)).toEqual(['prompt.approve']);

    const gone = await insert(2);
    expect(
      (await call(global, 'POST', `/prompts/${gone}/decide`, { decision: 'remove', reason }))
        .status,
    ).toBe(422);
    const prod = await call(
      global,
      'POST',
      `/prompts/${gone}/decide`,
      { decision: 'remove', reason_code: 'contact_details', reason },
      prodApp,
    );
    expect(prod.status).toBe(409);
    const removed = await call(global, 'POST', `/prompts/${gone}/decide`, {
      decision: 'remove',
      reason_code: 'contact_details',
      reason,
    });
    expect(removed.status).toBe(200);
    const [row] = await database.db.execute<Json>(sql`
      SELECT removed_by_kind::text AS by, undo_until, removed_reason_code
        FROM prompt_answers WHERE id = ${gone}::uuid`);
    expect(row).toEqual({ by: 'admin', undo_until: null, removed_reason_code: 'contact_details' });
    expect(await actionsOf(gone)).toEqual([['remove_content', 'contact_details']]);
    expect(await auditOf(gone)).toEqual(['prompt.remove']);
    expect(
      (await call(global, 'POST', `/prompts/${gone}/decide`, { decision: 'approve', reason }))
        .status,
    ).toBe(409);
    expect(
      (await call(ghana, 'POST', `/prompts/${kept}/decide`, { decision: 'approve', reason }))
        .status,
    ).toBe(404);
  });
  test('P-0985: the face-match state and the upload range filter the media tabs (GAP-MOD04-55)', async () => {
    const manual = await waiting({ faceMatch: 'manual_review' });
    const older = await waiting({ faceMatch: 'match' });
    await database.db.execute(sql`
      UPDATE media_assets SET created_at = timestamptz '2026-11-01 23:30:00+00'
       WHERE id = ${older.mediaId}::uuid`);
    const byState = await queueIds(global, 'tab=media&face_match=manual_review');
    expect(byState).toContain(manual.mediaId);
    expect(byState).not.toContain(older.mediaId);
    // Whole UTC days, both included: 1 Nov 23:30 UTC is in 1 Nov.
    const day = await queueIds(global, 'tab=media&uploaded_from=2026-11-01&uploaded_to=2026-11-01');
    expect(day).toContain(older.mediaId);
    expect(day).not.toContain(manual.mediaId);
    expect(await queueIds(global, 'tab=media&uploaded_to=2026-10-31')).not.toContain(older.mediaId);
    expect(await queueIds(global, 'tab=media&uploaded_from=2026-11-02')).not.toContain(
      older.mediaId,
    );
    // The filters stay inside the scope.
    expect(await queueIds(ghana, 'tab=media&face_match=match')).not.toContain(older.mediaId);
    // Refused: a range that ends before it starts; a face-match state on the prompts tab.
    const backwards = await call(
      global,
      'GET',
      '/media/queue?tab=media&uploaded_from=2026-11-02&uploaded_to=2026-11-01',
    );
    expect(backwards.status).toBe(422);
    expect((await call(global, 'GET', '/media/queue?tab=prompts&face_match=match')).status).toBe(
      422,
    );
  });

  test('P-0985: the upload range filters the prompts tab by when the answer was written', async () => {
    const userId = await member();
    const [answer] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO prompt_answers (user_id, prompt_id, position, kind, text_answer,
                                  moderation_status, created_at)
      VALUES (${userId}::uuid, (SELECT id FROM prompts ORDER BY sort LIMIT 1), 1, 'text',
              'Old answer', 'flagged', timestamptz '2026-11-05 10:00:00+00')
      RETURNING id::text AS id`);
    expect(
      await queueIds(global, 'tab=prompts&uploaded_from=2026-11-05&uploaded_to=2026-11-05'),
    ).toContain(answer!.id);
    expect(await queueIds(global, 'tab=prompts&uploaded_from=2026-11-06')).not.toContain(
      answer!.id,
    );
  });

  test("P-0985: a voice answer's recording is readable by whom the prompts tab shows it, only under media.moderate (GAP-MOD04-54)", async () => {
    const promptsQueue = await makeAdmin('promptsq', { kind: 'queue', value: 'prompts' });
    const mediaQueue = await makeAdmin('mediaq', { kind: 'queue', value: 'media_review' });
    // media.moderate in Ghana only; the prompts queue under another permission does not count.
    const elsewhere = await makeAdmin(
      'elsewhere',
      { kind: 'country', value: 'GH' },
      { permission: 'cases.read', scope: { kind: 'queue', value: 'prompts' } },
    );
    const { mediaId, userId } = await waiting({
      kind: 'voice_prompt',
      cases: [],
      moderation: 'pending',
      variants: { review: { key: `u/${KEYED}/${KEYED}/review.ogg`, mime: 'audio/ogg' } },
    });
    const [answer] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO prompt_answers (user_id, prompt_id, position, kind, media_id, voice_duration_ms,
                                  moderation_status)
      VALUES (${userId}::uuid, (SELECT id FROM prompts ORDER BY sort LIMIT 1), 1, 'voice',
              ${mediaId}::uuid, 5000, 'pending')
      RETURNING id::text AS id`);
    // The tab lists a voice answer by its recording's id.
    expect(await queueIds(promptsQueue, 'tab=prompts')).toContain(mediaId);
    expect((await call(promptsQueue, 'GET', `/media/${mediaId}`)).status).toBe(200);
    expect((await call(global, 'GET', `/media/${mediaId}`)).status).toBe(200);
    expect((await call(mediaQueue, 'GET', `/media/${mediaId}`)).status).toBe(404);
    expect((await call(ghana, 'GET', `/media/${mediaId}`)).status).toBe(404);
    expect((await call(elsewhere, 'GET', `/media/${mediaId}`)).status).toBe(404);
    // Reading only: the prompts-queue reviewer still cannot claim the recording.
    expect((await call(promptsQueue, 'POST', `/media/${mediaId}/claim`, {})).status).toBe(404);
    // A recording with a media case of its own is scoped by that case, as any media: the prompts
    // queue does not reach it.
    const cased = await waiting({
      kind: 'voice_prompt',
      cases: ['media_review'],
      moderation: 'flagged',
      variants: { review: { key: `u/${KEYED}/${KEYED}/cased.ogg`, mime: 'audio/ogg' } },
    });
    await database.db.execute(sql`
      INSERT INTO prompt_answers (user_id, prompt_id, position, kind, media_id, voice_duration_ms,
                                  moderation_status)
      VALUES (${cased.userId}::uuid, (SELECT id FROM prompts ORDER BY sort LIMIT 1), 1, 'voice',
              ${cased.mediaId}::uuid, 5000, 'pending')`);
    expect((await call(promptsQueue, 'GET', `/media/${cased.mediaId}`)).status).toBe(404);
    expect((await call(mediaQueue, 'GET', `/media/${cased.mediaId}`)).status).toBe(200);
    // A removed answer's recording is out of reach again.
    await database.db.execute(sql`
      UPDATE prompt_answers SET removed_at = now() WHERE id = ${answer!.id}::uuid`);
    expect((await call(promptsQueue, 'GET', `/media/${mediaId}`)).status).toBe(404);
  });
});
