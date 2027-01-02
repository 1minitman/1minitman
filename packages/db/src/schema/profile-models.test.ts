import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { getTableName, sql } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import postgres from 'postgres';
import { createDatabase, type Database } from '../client';
import { databaseReady } from '../test-env';
import { type Tx, withAdminTx } from '../transactions';
import {
  faceTemplates,
  mediaAssets,
  partnerPreferenceLanguages,
  partnerPreferenceOptions,
  partnerPreferences,
  partnerPreferenceSections,
  profileAnswers,
  profileLanguages,
  profileMedia,
  profiles,
  promptAnswers,
  upgradeProgress,
  users,
} from './index';

// MOD-04-DB-01 (P-0382): the profile, media and prompt models read their tables on PostgreSQL
// 16, and the database keeps plan §3.1's rules: main photo, slots, active media, colour filter,
// prompt slots, six languages and the nickname contact check. Migration 0048 (TRX-068) lets a
// slot be hidden as `pending_upgrade`. TRX-199: the API roles cannot read the biometric template
// column. Every row is synthetic and written in a transaction that is rolled back; each refused
// write runs in a savepoint, so the transaction goes on.
const url = process.env.ADMIN_DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const ready = databaseReady({ ADMIN_DATABASE_URL: url, DATABASE_MIGRATION_URL: ownerUrl });

const TABLES: PgTable[] = [
  profileLanguages,
  profileAnswers,
  promptAnswers,
  mediaAssets,
  profileMedia,
  partnerPreferences,
  partnerPreferenceOptions,
  partnerPreferenceSections,
  partnerPreferenceLanguages,
  upgradeProgress,
];

/** The SQLSTATE of a refused write: 23514 a CHECK or trigger, 23505 a unique index. */
const codeOf = (error: unknown): string | undefined => {
  const own = (error as { code?: unknown } | null)?.code;
  if (typeof own === 'string') return own;
  const cause = (error as { cause?: unknown } | null)?.cause;
  return cause ? codeOf(cause) : undefined;
};

describe.skipIf(!ready)('MOD-04 profile models on PostgreSQL', () => {
  let admin: Database;
  let owner: postgres.Sql;

  class Rollback<T> extends Error {
    constructor(readonly value: T) {
      super('roll back the test rows');
    }
  }
  const rolledBack = <T>(fn: (tx: Tx) => Promise<T>): Promise<T> =>
    withAdminTx(admin, async (tx) => {
      throw new Rollback(await fn(tx));
    }).catch((e: unknown) => {
      if (e instanceof Rollback) return e.value as T;
      throw e;
    });

  /** The SQLSTATE a write is refused with, or 'ok'; in a savepoint, so the test goes on. */
  const attempt = async (tx: Tx, write: (inner: Tx) => Promise<unknown>): Promise<string> => {
    try {
      await tx.transaction(async (inner) => {
        await write(inner);
        // Deferred constraint triggers (the six languages) fire here, inside the savepoint.
        await inner.execute(sql`SET CONSTRAINTS ALL IMMEDIATE`);
      });
      return 'ok';
    } catch (error) {
      return codeOf(error) ?? 'unknown';
    }
  };

  const member = async (tx: Tx) => {
    const [user] = await tx
      .insert(users)
      .values({ email: `db-mod04-${crypto.randomUUID().slice(0, 8)}@example.com` })
      .returning({ id: users.id });
    return user!.id;
  };

  let sequence = 0;
  const asset = async (
    tx: Tx,
    userId: string,
    values: Partial<typeof mediaAssets.$inferInsert> = {},
  ) => {
    sequence += 1;
    const [row] = await tx
      .insert(mediaAssets)
      .values({
        userId,
        kind: 'photo',
        storageKey: `test/mod04/${crypto.randomUUID()}-${sequence}`,
        mimeType: 'image/jpeg',
        bytes: 1024,
        ...values,
      })
      .returning({ id: mediaAssets.id });
    return row!.id;
  };

  beforeAll(() => {
    admin = createDatabase({
      url: url ?? '',
      surface: 'admin',
      appEnv: 'staging',
      max: 1,
      applicationName: 'db-tests',
    });
    owner = postgres(ownerUrl ?? '', { max: 1, onnotice: () => {} });
  });
  afterAll(async () => {
    await admin.close();
    await owner.end();
  });

  test.each(TABLES.map((table) => [getTableName(table), table] as const))(
    '%s: every model column can be selected',
    async (_name, table) => {
      expect(await admin.db.select().from(table).limit(0)).toEqual([]);
    },
  );

  test('profile_media: the main photo is a photo in slot 1, shown; slots are one per kind', async () => {
    const seen = await rolledBack(async (tx) => {
      const userId = await member(tx);
      const photo = await asset(tx, userId);
      const second = await asset(tx, userId);
      const clip = await asset(tx, userId, {
        kind: 'clip',
        mimeType: 'video/mp4',
        durationMs: 5000,
      });
      const slot = (mediaId: string, values: Partial<typeof profileMedia.$inferInsert>) =>
        attempt(tx, (inner) =>
          inner
            .insert(profileMedia)
            .values({ userId, mediaId, kind: 'photo', position: 1, ...values }),
        );
      return {
        mainInSlot2: await slot(photo, { position: 2, isMain: true }),
        mainClip: await slot(clip, { kind: 'clip', isMain: true }),
        mainHidden: await slot(photo, { isMain: true, hiddenReason: 'member' }),
        main: await slot(photo, { isMain: true }),
        samePhotoSlot: await slot(second, { position: 1 }),
        clipSlot1: await slot(clip, { kind: 'clip', position: 1 }),
        slot21: await slot(second, { position: 21 }),
      };
    });
    expect(seen).toEqual({
      mainInSlot2: '23514',
      mainClip: '23514',
      mainHidden: '23514',
      main: 'ok',
      samePhotoSlot: '23505',
      clipSlot1: 'ok',
      slot21: '23514',
    });
  });

  test('profile_media: a slot can be held back as pending_upgrade (migration 0048, TRX-068)', async () => {
    const seen = await rolledBack(async (tx) => {
      const userId = await member(tx);
      const reasons = ['plan_lapsed', 'moderation', 'member', 'pending_upgrade', 'other'] as const;
      const out: Record<string, string> = {};
      for (const [index, reason] of reasons.entries()) {
        const mediaId = await asset(tx, userId);
        out[reason] = await attempt(tx, (inner) =>
          inner.insert(profileMedia).values({
            userId,
            mediaId,
            kind: 'photo',
            position: index + 2,
            hiddenReason: reason as never,
          }),
        );
      }
      return out;
    });
    expect(seen).toEqual({
      plan_lapsed: 'ok',
      moderation: 'ok',
      member: 'ok',
      pending_upgrade: 'ok',
      other: '23514',
    });
  });

  test('media_assets: active only when matched and approved; no active photo with a colour filter', async () => {
    const seen = await rolledBack(async (tx) => {
      const userId = await member(tx);
      const write = (values: Partial<typeof mediaAssets.$inferInsert>) =>
        attempt(tx, (inner) => asset(inner, userId, values));
      const live = { status: 'active', faceMatch: 'match', moderationStatus: 'approved' } as const;
      return {
        activePending: await write({ status: 'active' }),
        activeNoMatch: await write({ ...live, faceMatch: 'no_match' }),
        activeFlagged: await write({ ...live, moderationStatus: 'flagged' }),
        active: await write(live),
        activeNotRequired: await write({ ...live, faceMatch: 'not_required' }),
        colourFilter: await write({ ...live, colourFilterDetected: true }),
        colourFilterHidden: await write({ status: 'hidden', colourFilterDetected: true }),
        clipLong: await write({ kind: 'clip', mimeType: 'video/mp4', durationMs: 30001 }),
        voiceLong: await write({ kind: 'voice_prompt', mimeType: 'audio/m4a', durationMs: 20001 }),
        tooBig: await write({ bytes: 104857601 }),
        badMime: await write({ mimeType: 'application/pdf' }),
      };
    });
    expect(seen).toEqual({
      activePending: '23514',
      activeNoMatch: '23514',
      activeFlagged: '23514',
      active: 'ok',
      activeNotRequired: 'ok',
      colourFilter: '23514',
      colourFilterHidden: 'ok',
      clipLong: '23514',
      voiceLong: '23514',
      tooBig: '23514',
      badMime: '23514',
    });
  });

  test('prompt_answers: three live slots, each prompt once; removed answers free both', async () => {
    const seen = await rolledBack(async (tx) => {
      const userId = await member(tx);
      const voice = await asset(tx, userId, {
        kind: 'voice_prompt',
        mimeType: 'audio/m4a',
        durationMs: 8000,
      });
      const answer = (values: Partial<typeof promptAnswers.$inferInsert>) =>
        attempt(tx, (inner) =>
          inner.insert(promptAnswers).values({
            userId,
            promptId: 1,
            position: 1,
            kind: 'text',
            textAnswer: 'Jollof',
            ...values,
          }),
        );
      const first = await answer({});
      const sameSlot = await answer({ promptId: 2 });
      const samePrompt = await answer({ position: 2 });
      await tx.execute(
        sql`UPDATE prompt_answers SET removed_at = now() WHERE user_id = ${userId} AND position = 1`,
      );
      return {
        first,
        sameSlot,
        samePrompt,
        afterRemoval: await answer({}),
        slot4: await answer({ promptId: 3, position: 4 }),
        textMissing: await answer({ promptId: 3, position: 2, textAnswer: null }),
        textLong: await answer({ promptId: 3, position: 2, textAnswer: 'x'.repeat(151) }),
        voiceShort: await answer({
          promptId: 3,
          position: 2,
          kind: 'voice',
          textAnswer: null,
          mediaId: voice,
          voiceDurationMs: 400,
        }),
        voiceNoMedia: await answer({
          promptId: 3,
          position: 2,
          kind: 'voice',
          textAnswer: null,
          voiceDurationMs: 8000,
        }),
        voice: await answer({
          promptId: 3,
          position: 2,
          kind: 'voice',
          textAnswer: null,
          mediaId: voice,
          voiceDurationMs: 8000,
        }),
      };
    });
    expect(seen).toEqual({
      first: 'ok',
      sameSlot: '23505',
      samePrompt: '23505',
      afterRemoval: 'ok',
      slot4: '23514',
      textMissing: '23514',
      textLong: '23514',
      voiceShort: '23514',
      voiceNoMedia: '23514',
      voice: 'ok',
    });
  });

  test('profile_languages: at most six (trg_profile_languages_max)', async () => {
    const seen = await rolledBack(async (tx) => {
      const codes = (await tx.execute(
        sql`SELECT code FROM languages ORDER BY code LIMIT 7`,
      )) as unknown as {
        code: string;
      }[];
      const userId = await member(tx);
      const add = (count: number) =>
        attempt(tx, (inner) =>
          inner
            .insert(profileLanguages)
            .values(
              codes
                .slice(0, count)
                .map(({ code }, position) => ({ userId, languageCode: code, position })),
            ),
        );
      const six = await add(6);
      // A second member, so the seventh row is refused for its count, not as a duplicate.
      const other = await member(tx);
      const seven = await attempt(tx, (inner) =>
        inner
          .insert(profileLanguages)
          .values(
            codes.map(({ code }, position) => ({ userId: other, languageCode: code, position })),
          ),
      );
      return { six, seven };
    });
    expect(seen).toEqual({ six: 'ok', seven: '23514' });
  });

  test('profiles: a nickname with five or more digits is refused (ck_profiles_nickname_contact)', async () => {
    const seen = await rolledBack(async (tx) => {
      const userId = await member(tx);
      const nickname = (value: string) =>
        attempt(tx, (inner) =>
          inner.insert(profiles).values({
            userId,
            nickname: value,
            birthDate: '1995-06-01',
            gender: 'woman',
            interestedIn: 'men',
            intention: 'long_term',
          }),
        );
      return { phone: await nickname('Ada 080-12345'), plain: await nickname('Ada') };
    });
    expect(seen).toEqual({ phone: '23514', plain: 'ok' });
  });

  test('partner_preferences: ages 18–99 in order, distance 1–500, likes kinds from the list', async () => {
    const seen = await rolledBack(async (tx) => {
      const userId = await member(tx);
      const prefs = (values: Partial<typeof partnerPreferences.$inferInsert>) =>
        attempt(tx, (inner) => inner.insert(partnerPreferences).values({ userId, ...values }));
      return {
        under18: await prefs({ ageMin: 17 }),
        reversed: await prefs({ ageMin: 40, ageMax: 30 }),
        far: await prefs({ maxDistanceKm: 501 }),
        noKinds: await prefs({ likesKinds: [] }),
        defaults: await prefs({}),
      };
    });
    expect(seen).toEqual({
      under18: '23514',
      reversed: '23514',
      far: '23514',
      noKinds: '23514',
      defaults: 'ok',
    });
  });

  test('upgrade_progress: only the premium and gold flows and their steps', async () => {
    const seen = await rolledBack(async (tx) => {
      const userId = await member(tx);
      const step = (values: Partial<typeof upgradeProgress.$inferInsert>) =>
        attempt(tx, (inner) =>
          inner
            .insert(upgradeProgress)
            .values({ userId, flow: 'premium', step: 'media', ...values }),
        );
      return {
        media: await step({}),
        freeFlow: await step({ flow: 'free', step: 'pay' }),
        unknownStep: await step({ step: 'other' as never }),
      };
    });
    expect(seen).toEqual({ media: 'ok', freeFlow: '23514', unknownStep: '23514' });
  });

  describe('face_templates: the template is not readable by the API roles (TRX-199)', () => {
    const can = async (role: string, column: string) => {
      const [row] = await owner<{ allowed: boolean }[]>`
        SELECT has_column_privilege(${role}, 'face_templates', ${column}, 'SELECT') AS allowed`;
      return row!.allowed;
    };

    // Every column the catalogue holds, so a column a later migration adds without its grant in
    // roles.sql fails here rather than at run time (P-0485; the vendor_deleted_at grant #416 had missed).
    test('app_api and app_admin_api read every column but vendor_template_ref_enc and vendor_face_ref_hash (app_api not dedupe_fingerprint either); the worker reads them all', async () => {
      const columns = (
        await owner<{ name: string }[]>`
          SELECT column_name AS name FROM information_schema.columns
           WHERE table_schema = 'public' AND table_name = 'face_templates'
           ORDER BY column_name`
      ).map((row) => row.name);
      expect(columns).toContain('vendor_template_ref_enc');
      expect(columns.length).toBeGreaterThan(2);
      const seen: Record<string, Record<string, boolean>> = {};
      const expected: Record<string, Record<string, boolean>> = {};
      for (const role of ['app_api', 'app_admin_api', 'app_worker']) {
        seen[role] = {};
        expected[role] = {};
        for (const column of columns) {
          seen[role][column] = await can(role, column);
          // 0077 (TRX-252): the member API does not read the dedupe fingerprint either; 0384
          // (P-1467): the FaceId's hash is the worker's alone, as the reference it is made from.
          expected[role][column] =
            role === 'app_worker' ||
            (column !== 'vendor_template_ref_enc' &&
              column !== 'vendor_face_ref_hash' &&
              !(role === 'app_api' && column === 'dedupe_fingerprint'));
        }
      }
      expect(seen).toEqual(expected);
    });

    test('the admin role cannot select the whole model; named columns work; the owner reads all', async () => {
      const refused = await admin.db
        .select()
        .from(faceTemplates)
        .limit(0)
        .then(
          () => 'ok',
          (error: unknown) => codeOf(error),
        );
      expect(refused).toBe('42501');
      expect(
        await admin.db
          .select({ userId: faceTemplates.userId, vendor: faceTemplates.vendor })
          .from(faceTemplates)
          .limit(0),
      ).toEqual([]);
      expect([
        ...(await owner`SELECT user_id, vendor_template_ref_enc FROM face_templates LIMIT 0`),
      ]).toEqual([]);
    });

    test('no view exposes the template column', async () => {
      const views = await owner`
        SELECT view_name FROM information_schema.view_column_usage
         WHERE table_name = 'face_templates' AND column_name = 'vendor_template_ref_enc'`;
      expect([...views]).toEqual([]);
    });
  });
});

describe('face_templates: no API code names the template column (TRX-199)', () => {
  const api = join(import.meta.dirname, '..', '..', '..', '..', 'apps', 'api', 'src');
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? files(path) : /\.tsx?$/.test(name) ? [path] : [];
    });

  test('apps/api reads neither vendorTemplateRefEnc nor vendor_template_ref_enc', () => {
    const named = files(api).filter((path) =>
      /vendorTemplateRefEnc|vendor_template_ref_enc/.test(readFileSync(path, 'utf8')),
    );
    expect(named).toEqual([]);
    expect(files(api).length).toBeGreaterThan(100);
  });
});
