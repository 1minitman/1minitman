import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { withRemoteConfigForTest } from '@1minitman/db/test-support';
import { databaseTestsReady, LOCK_WAIT_MS, locked, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import {
  createEvidencePurge,
  EVIDENCE_PURGE_DAYS_KEY,
  purgeUnattachedEvidence,
  type EvidenceBucket,
  type EvidenceObjects,
} from './evidence-purge';

// media.evidence_purge as app_worker (P-0505, migration 0114; GAP-MOD04-28). The storage is a
// recording stand-in, never a bucket. Every run is limited to this file's own assets (`onlyIds`),
// times are relative to the injected `now`, and the config key is set only through
// withRemoteConfigForTest. Members are removed under the shared lock.

/**
 * A call that does not answer, but gives up by itself after `ms` (well above the job's 5 s bound):
 * should the bound ever go, a test fails at that point instead of hanging the run.
 */
const neverAnswers = (ms = 10_000) =>
  new Promise<never>((_, reject) => {
    const timer = setTimeout(() => reject(new Error('stand-in gave up')), ms);
    (timer as { unref?: () => void }).unref?.();
  });

const memoryStore = (options: { failOn?: string } = {}) => {
  const deletes: string[] = [];
  const objects: EvidenceObjects = {
    delete: async (bucket: EvidenceBucket, key: string) => {
      if (options.failOn === key) throw new Error('storage delete answered 503');
      deletes.push(`${bucket}/${key}`);
    },
  };
  return { objects, deletes };
};

describe.skipIf(!databaseTestsReady)('media.evidence_purge', () => {
  let worker: Database;
  const made: string[] = [];
  const now = new Date();

  beforeAll(() => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
  });

  afterAll(async () => {
    if (made.length > 0) {
      await locked(async () => {
        await worker.sql`DELETE FROM age_verification_requests WHERE user_id = ANY (${worker.sql.array(made)}::uuid[])`;
        await worker.sql`DELETE FROM media_assets WHERE user_id = ANY (${worker.sql.array(made)}::uuid[])`;
        await worker.sql`DELETE FROM users WHERE id = ANY (${worker.sql.array(made)}::uuid[])`;
      });
    }
    await worker.close();
  }, LOCK_WAIT_MS);

  const member = async () => {
    const [row] = await worker.sql<{ id: string }[]>`
      INSERT INTO users (email, first_name, status, onboarding_step)
      VALUES (${`p0505-${crypto.randomUUID()}@example.invalid`}, 'Synthetic', 'active', 10)
      RETURNING id::text AS id`;
    made.push(row!.id);
    return row!.id;
  };

  /** An evidence asset `daysAgo` days before the injected now. */
  const evidence = async (user: string, daysAgo: number, status = 'active') => {
    const key = `test/p0505/${crypto.randomUUID()}`;
    const at = new Date(now.getTime() - daysAgo * 86_400_000).toISOString();
    const [row] = await worker.sql<{ id: string }[]>`
      INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status, created_at)
      VALUES (${user}::uuid, 'evidence', ${key}, 'image/jpeg', 100, ${status}::media_status_t,
              ${at}::timestamptz)
      RETURNING id::text AS id`;
    return { id: row!.id, key };
  };

  const exists = async (id: string) =>
    (await worker.sql`SELECT 1 FROM media_assets WHERE id = ${id}::uuid`).length === 1;

  test('while the key is not set, nothing is deleted and no object is touched', async () => {
    const user = await member();
    const old = await evidence(user, 400);
    const { objects, deletes } = memoryStore();
    const outcome = await withRemoteConfigForTest({ [EVIDENCE_PURGE_DAYS_KEY]: null }, () =>
      purgeUnattachedEvidence(worker, { objects, now, onlyIds: [old.id] }),
    );
    expect(outcome).toEqual({ days: null, deleted: 0, batches: 0 });
    expect(deletes).toEqual([]);
    expect(await exists(old.id)).toBe(true);
  });

  test('set: an old, unattached asset and its object go; a young one and an attached one stay', async () => {
    const user = await member();
    const old = await evidence(user, 40);
    const young = await evidence(user, 5);
    const attached = await evidence(user, 40);
    await worker.sql`
      INSERT INTO age_verification_requests (user_id, media_id, submitted_at)
      VALUES (${user}::uuid, ${attached.id}::uuid, now())`;
    const { objects, deletes } = memoryStore();
    const outcome = await withRemoteConfigForTest({ [EVIDENCE_PURGE_DAYS_KEY]: 30 }, () =>
      purgeUnattachedEvidence(worker, {
        objects,
        now,
        onlyIds: [old.id, young.id, attached.id],
      }),
    );
    expect(outcome).toMatchObject({ days: 30, deleted: 1 });
    expect(await exists(old.id)).toBe(false);
    expect(await exists(young.id)).toBe(true);
    expect(await exists(attached.id)).toBe(true);
    expect(deletes.sort()).toEqual([`originals/${old.key}`, `quarantine/${old.key}`]);
  });

  test('a storage delete that fails rolls the batch back; the next run finishes it', async () => {
    const user = await member();
    const a = await evidence(user, 40);
    const b = await evidence(user, 41);
    const failing = memoryStore({ failOn: a.key });
    await expect(
      withRemoteConfigForTest({ [EVIDENCE_PURGE_DAYS_KEY]: 30 }, () =>
        purgeUnattachedEvidence(worker, {
          objects: failing.objects,
          now,
          onlyIds: [a.id, b.id],
        }),
      ),
    ).rejects.toThrow('503');
    // b's object was deleted before a's failed, but its row stays: the transaction rolled back.
    expect(await exists(a.id)).toBe(true);
    expect(await exists(b.id)).toBe(true);
    const healthy = memoryStore();
    const outcome = await withRemoteConfigForTest({ [EVIDENCE_PURGE_DAYS_KEY]: 30 }, () =>
      purgeUnattachedEvidence(worker, { objects: healthy.objects, now, onlyIds: [a.id, b.id] }),
    );
    expect(outcome).toMatchObject({ deleted: 2 });
    expect(await exists(a.id)).toBe(false);
    expect(await exists(b.id)).toBe(false);
    // A re-run finds nothing.
    const again = await withRemoteConfigForTest({ [EVIDENCE_PURGE_DAYS_KEY]: 30 }, () =>
      purgeUnattachedEvidence(worker, { objects: healthy.objects, now, onlyIds: [a.id, b.id] }),
    );
    expect(again).toMatchObject({ deleted: 0, batches: 0 });
  });

  test('a storage call that never answers is cut at the bound; the batch rolls back', async () => {
    const user = await member();
    const old = await evidence(user, 40);
    const hung: EvidenceObjects = { delete: () => neverAnswers() };
    const started = Date.now();
    await expect(
      withRemoteConfigForTest({ [EVIDENCE_PURGE_DAYS_KEY]: 30 }, () =>
        purgeUnattachedEvidence(worker, {
          objects: hung,
          now,
          onlyIds: [old.id],
          deleteTimeoutMs: 300,
        }),
      ),
    ).rejects.toThrow('timed out');
    // Cut at the 300 ms bound, long before the stand-in gives up at 10 s.
    expect(Date.now() - started).toBeLessThan(7_000);
    expect(await exists(old.id)).toBe(true);
    // A hard test timeout well above the 5 s bound: should the bound ever go, this fails in
    // seconds instead of hanging the run (and the shared heavy lock) on a call that never answers.
  }, 15_000);

  test('an upload abandoned in quarantine or processing past the age goes, with its quarantine object; inside the age it stays', async () => {
    const user = await member();
    const quarantined = await evidence(user, 40, 'quarantine');
    const processing = await evidence(user, 40, 'processing');
    const fresh = await evidence(user, 5, 'quarantine');
    const { objects, deletes } = memoryStore();
    const outcome = await withRemoteConfigForTest({ [EVIDENCE_PURGE_DAYS_KEY]: 30 }, () =>
      purgeUnattachedEvidence(worker, {
        objects,
        now,
        onlyIds: [quarantined.id, processing.id, fresh.id],
      }),
    );
    expect(outcome).toMatchObject({ deleted: 2 });
    expect(await exists(quarantined.id)).toBe(false);
    expect(await exists(processing.id)).toBe(false);
    expect(await exists(fresh.id)).toBe(true);
    expect(deletes).toContain(`quarantine/${quarantined.key}`);
    expect(deletes).toContain(`quarantine/${processing.key}`);
    expect(deletes.some((d) => d.endsWith(fresh.key))).toBe(false);
  });

  test('a run goes batch by batch until none is left', async () => {
    const user = await member();
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) ids.push((await evidence(user, 40 + i)).id);
    const { objects } = memoryStore();
    const outcome = await withRemoteConfigForTest({ [EVIDENCE_PURGE_DAYS_KEY]: 30 }, () =>
      purgeUnattachedEvidence(worker, { objects, now, onlyIds: ids, batchSize: 2 }),
    );
    expect(outcome).toEqual({ days: 30, deleted: 5, batches: 3 });
  });

  test('the seeded 7 days (owner decision): just past 7 days goes, just inside stays', async () => {
    const user = await member();
    const past = await evidence(user, 7 + 1 / 24);
    const inside = await evidence(user, 7 - 1 / 24);
    const { objects } = memoryStore();
    const outcome = await purgeUnattachedEvidence(worker, {
      objects,
      now,
      onlyIds: [past.id, inside.id],
    });
    expect(outcome).toMatchObject({ days: 7, deleted: 1 });
    expect(await exists(past.id)).toBe(false);
    expect(await exists(inside.id)).toBe(true);
  });

  test('a value outside the bounds is refused, so a bad edit never purges', async () => {
    const { objects } = memoryStore();
    await expect(
      withRemoteConfigForTest({ [EVIDENCE_PURGE_DAYS_KEY]: 0 }, () =>
        purgeUnattachedEvidence(worker, { objects, now, onlyIds: [] }),
      ),
    ).rejects.toThrow(EVIDENCE_PURGE_DAYS_KEY);
  });

  test('the job: not set logs and stops; storage unset is skipped in local and fails elsewhere', async () => {
    const logger = recordingLogger();
    const unconfigured = () => ({ ok: false as const, missing: ['R2_ACCOUNT_ID'] });
    await withRemoteConfigForTest({ [EVIDENCE_PURGE_DAYS_KEY]: null }, () =>
      createEvidencePurge({ objects: unconfigured, appEnv: 'staging' }).handle(
        {},
        { database: worker, logger },
      ),
    );
    expect(logger.lines.some((l) => l.message.includes('not set'))).toBe(true);
    await withRemoteConfigForTest({ [EVIDENCE_PURGE_DAYS_KEY]: 30 }, async () => {
      await createEvidencePurge({ objects: unconfigured, appEnv: 'local' }).handle(
        {},
        { database: worker, logger },
      );
      await expect(
        createEvidencePurge({ objects: unconfigured, appEnv: 'staging' }).handle(
          {},
          { database: worker, logger },
        ),
      ).rejects.toThrow('not configured');
    });
    expect(logger.lines.some((l) => l.message.includes('not configured'))).toBe(true);
  });

  test('the job runs the purge with its storage and logs counts only', async () => {
    const user = await member();
    const old = await evidence(user, 40);
    const { objects, deletes } = memoryStore();
    const logger = recordingLogger();
    await withRemoteConfigForTest({ [EVIDENCE_PURGE_DAYS_KEY]: 30 }, () =>
      createEvidencePurge({
        objects: () => ({ ok: true, objects }),
        appEnv: 'staging',
        run: { now, onlyIds: [old.id] },
      }).handle({}, { database: worker, logger }),
    );
    expect(await exists(old.id)).toBe(false);
    expect(deletes).toHaveLength(2);
    const line = logger.lines.find((l) => l.message === 'media.evidence_purge finished');
    expect(line).toBeDefined();
    expect(JSON.stringify(logger.lines)).not.toContain(old.key);
  });

  test('a lost lock stops the run before the next batch; the asset stays for the retry (P-1300)', async () => {
    const user = await member();
    const old = await evidence(user, 40);
    const { objects, deletes } = memoryStore();
    await expect(
      withRemoteConfigForTest({ [EVIDENCE_PURGE_DAYS_KEY]: 30 }, () =>
        purgeUnattachedEvidence(worker, {
          objects,
          now,
          onlyIds: [old.id],
          lockAlive: () => Promise.reject(new Error('lock lost')),
        }),
      ),
    ).rejects.toThrow('lock lost');
    expect(await exists(old.id)).toBe(true);
    expect(deletes).toEqual([]);
    const outcome = await withRemoteConfigForTest({ [EVIDENCE_PURGE_DAYS_KEY]: 30 }, () =>
      purgeUnattachedEvidence(worker, {
        objects,
        now,
        onlyIds: [old.id],
        lockAlive: () => Promise.resolve(),
      }),
    );
    expect(outcome).toMatchObject({ deleted: 1 });
  });
});
