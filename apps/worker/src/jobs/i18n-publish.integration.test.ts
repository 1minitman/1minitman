import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createDatabase, type Database, type QuerySql } from '@1minitman/db';
import { databaseTestsReady, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { readFile } from 'node:fs/promises';
import { ObjectStoreError, type ObjectTarget } from '@1minitman/storage';
import { startLocalS3 } from '@1minitman/storage/testing';
import {
  checkSnapshots,
  createI18nPublishCheck,
  directoryReader,
  I18N_SNAPSHOT_TYPE,
  r2Reader,
} from './i18n-publish';

// The `i18n.publish` integrity check on PostgreSQL (MOD-02-WRK-01, GAP-MOD02-35, GAP-MOD02-36).
// Each test runs in a transaction that is rolled back. It publishes a version of every locale far
// above any real one, so these are each locale's newest, writes their snapshots to a temporary
// directory, and adds a synthetic super admin.
const ROLLBACK = new Error('rollback');
const VERSION = 900_000_000 + Math.floor(Math.random() * 90_000_000);
const sha256 = (body: string) => createHash('sha256').update(body, 'utf8').digest('hex');
const keyOf = (locale: string, hash: string) =>
  `i18n/${locale}/v${VERSION}-${hash.slice(0, 16)}.json`;

describe.skipIf(!databaseTestsReady)('i18n.publish snapshot check on PostgreSQL', () => {
  let database: Database;
  let dir: string;
  beforeAll(async () => {
    database = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
    dir = await mkdtemp(join(tmpdir(), 'i18n-check-'));
  });
  afterAll(async () => {
    await database.close();
    await rm(dir, { recursive: true, force: true });
  });

  /** en: intact; pcm: changed on disk after publish; fr: never written. */
  const publish = async (tx: QuerySql) => {
    const bodies = { en: '{"a":"Hello"}', pcm: '{"a":"How far"}', fr: '{"a":"Bonjour"}' };
    for (const [locale, body] of Object.entries(bodies)) {
      const hash = sha256(body);
      const key = keyOf(locale, hash);
      await tx`
        INSERT INTO i18n_publishes (locale, version, strings_count, storage_key, sha256)
        VALUES (${locale}, ${VERSION}, 1, ${key}, decode(${hash}, 'hex'))`;
      if (locale === 'fr') {
        await rm(join(dir, key), { force: true });
        continue;
      }
      await mkdir(dirname(join(dir, key)), { recursive: true });
      await writeFile(join(dir, key), locale === 'pcm' ? '{"a":"edited"}' : body, 'utf8');
    }
  };

  const rolledBack = async (run: (tx: QuerySql, adminId: string) => Promise<void>) => {
    await database.sql
      .begin(async (tx) => {
        const adminId = crypto.randomUUID();
        await tx`
          INSERT INTO admin_users (id, email, full_name, display_name, status, password_hash)
          VALUES (${adminId}, ${`i18n-${adminId}@example.com`}, 'Test Admin', 'Tester', 'active',
                  'not-a-real-hash')`;
        await tx`
          INSERT INTO admin_user_roles (admin_id, role_id, scope_kind)
          SELECT ${adminId}, id, 'global' FROM admin_roles WHERE key = 'super_admin'`;
        await publish(tx);
        await run(tx, adminId);
        throw ROLLBACK;
      })
      .catch((error: unknown) => {
        if (error !== ROLLBACK) throw error;
      });
  };

  test('each locale newest snapshot: ok, mismatch or missing; each bad one raised once', async () => {
    await rolledBack(async (tx, adminId) => {
      const logger = recordingLogger();
      const checks = await checkSnapshots(tx, { read: directoryReader(dir), logger });
      expect(checks).toEqual([
        { locale: 'en', version: VERSION, outcome: 'ok' },
        { locale: 'fr', version: VERSION, outcome: 'missing' },
        { locale: 'pcm', version: VERSION, outcome: 'mismatch' },
      ]);
      expect(logger.lines).toEqual([
        {
          level: 'warn',
          message: 'i18n snapshots checked',
          fields: { locales: 3, bad: [`fr:v${VERSION}:missing`, `pcm:v${VERSION}:mismatch`] },
        },
      ]);
      // A second run finds the same and writes no second bell.
      await checkSnapshots(tx, { read: directoryReader(dir), logger: recordingLogger() });
      const bell = await tx<
        { type: string; priority: number; title: string; link: string; dedupe_key: string }[]
      >`
        SELECT type, priority, title, link, dedupe_key FROM admin_notifications
         WHERE admin_id = ${adminId} ORDER BY dedupe_key`;
      expect(bell.map((row) => ({ ...row }))).toEqual([
        {
          type: I18N_SNAPSHOT_TYPE,
          priority: 1,
          title: `fr v${VERSION} missing`,
          link: '/comms/translations',
          dedupe_key: `translation.snapshot_invalid:fr:${VERSION}:missing`,
        },
        {
          type: I18N_SNAPSHOT_TYPE,
          priority: 1,
          title: `pcm v${VERSION} mismatch`,
          link: '/comms/translations',
          dedupe_key: `translation.snapshot_invalid:pcm:${VERSION}:mismatch`,
        },
      ]);
    });
  });

  test('all intact: an info line and no bell', async () => {
    await rolledBack(async (tx, adminId) => {
      for (const locale of ['pcm', 'fr']) {
        const [row] = await tx<{ storage_key: string }[]>`
          SELECT storage_key FROM i18n_publishes WHERE locale = ${locale} AND version = ${VERSION}`;
        const body = locale === 'pcm' ? '{"a":"How far"}' : '{"a":"Bonjour"}';
        await mkdir(dirname(join(dir, row!.storage_key)), { recursive: true });
        await writeFile(join(dir, row!.storage_key), body, 'utf8');
      }
      const logger = recordingLogger();
      const checks = await checkSnapshots(tx, { read: directoryReader(dir), logger });
      expect(checks.map((check) => check.outcome)).toEqual(['ok', 'ok', 'ok']);
      expect(logger.lines[0]?.level).toBe('info');
      const [count] = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM admin_notifications WHERE admin_id = ${adminId}`;
      expect(count!.n).toBe(0);
    });
  });

  test('a key outside the snapshot layout is never resolved: it reads as missing', async () => {
    await rolledBack(async (tx) => {
      await tx`UPDATE i18n_publishes SET storage_key = '../../etc/passwd'
                WHERE locale = 'en' AND version = ${VERSION}`;
      const checks = await checkSnapshots(tx, {
        read: directoryReader(dir),
        logger: recordingLogger(),
      });
      expect(checks[0]).toEqual({ locale: 'en', version: VERSION, outcome: 'missing' });
    });
  });

  test('the job reads its directory when it runs and checks with it', async () => {
    await rolledBack(async (tx) => {
      const logger = recordingLogger();
      const job = createI18nPublishCheck({
        source: () => ({ where: 'directory', read: directoryReader(dir) }),
      });
      await job.handle({}, { database: { sql: tx } as unknown as Database, logger });
      expect(logger.lines.at(-1)).toMatchObject({
        message: 'i18n snapshots checked',
        fields: { locales: 3 },
      });
    });
  });

  describe('from the R2 bucket (P-0348), against the local S3 stand-in', () => {
    const local = startLocalS3();
    afterAll(() => local.stop());
    const BUCKET = 'test-i18n-snapshots';
    const target = (secretAccessKey = local.credentials.secretAccessKey): ObjectTarget => ({
      endpoint: local.endpoint,
      credentials: { accessKeyId: local.credentials.accessKeyId, secretAccessKey, region: 'auto' },
      bucket: BUCKET,
    });

    /** The bucket holds what the directory holds: en intact, pcm changed, fr never written. */
    const mirror = async (tx: QuerySql) => {
      local.objects.clear();
      const rows = await tx<{ storage_key: string }[]>`
        SELECT storage_key FROM i18n_publishes WHERE version = ${VERSION}`;
      for (const { storage_key: key } of rows) {
        const body = await readFile(join(dir, key)).catch(() => null);
        if (body) local.seed(BUCKET, key, new Uint8Array(body), 'application/json');
      }
    };

    test('the same outcomes as from the directory, and the same bells', async () => {
      await rolledBack(async (tx, adminId) => {
        await mirror(tx);
        const checks = await checkSnapshots(tx, {
          read: r2Reader(target()),
          logger: recordingLogger(),
        });
        expect(checks).toEqual([
          { locale: 'en', version: VERSION, outcome: 'ok' },
          { locale: 'fr', version: VERSION, outcome: 'missing' },
          { locale: 'pcm', version: VERSION, outcome: 'mismatch' },
        ]);
        const bell = await tx<{ dedupe_key: string }[]>`
          SELECT dedupe_key FROM admin_notifications WHERE admin_id = ${adminId}
           ORDER BY dedupe_key`;
        expect(bell.map((row) => row.dedupe_key)).toEqual([
          `translation.snapshot_invalid:fr:${VERSION}:missing`,
          `translation.snapshot_invalid:pcm:${VERSION}:mismatch`,
        ]);
      });
    });

    test('a refused read fails the run (retried), raises nothing and never names the secret', async () => {
      await rolledBack(async (tx, adminId) => {
        await mirror(tx);
        const error = await checkSnapshots(tx, {
          read: r2Reader(target('not-the-secret')),
          logger: recordingLogger(),
        }).catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(ObjectStoreError);
        expect(error).toMatchObject({ operation: 'get', status: 403 });
        expect(String((error as Error).message)).not.toContain('not-the-secret');
        const [count] = await tx<{ n: number }[]>`
          SELECT count(*)::int AS n FROM admin_notifications WHERE admin_id = ${adminId}`;
        expect(count!.n).toBe(0);
      });
    });

    test('a key outside the snapshot layout is never requested: it reads as missing', async () => {
      let calls = 0;
      const counting: ObjectTarget = {
        ...target(),
        fetch: (() => {
          calls += 1;
          return Promise.resolve(new Response(''));
        }) as unknown as typeof fetch,
      };
      expect(await r2Reader(counting)('../../etc/passwd')).toBeNull();
      expect(calls).toBe(0);
    });
  });
});
