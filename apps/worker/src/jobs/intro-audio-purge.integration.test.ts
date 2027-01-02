import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import type { MediaBucket, MediaObjectStore } from '../media/storage';
import { databaseTestsReady, LOCK_WAIT_MS, locked, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { createIntroAudioPurge, purgeIntroAudio, purgeIntroBatch } from './intro-audio-purge';

// intro.audio.purge as app_worker (MOD-08-WRK-02, P-0473; TRX-269). The storage is a recording
// stand-in, never a bucket: it holds the objects this file put there and records each delete. No
// other suite writes intro messages past delete_after, so a run here takes this file's rows only
// (and would take any other due row, as it should). Users are removed under the shared lock.

/** An in-memory stand-in for the media buckets: deleting a missing object succeeds, as on R2. */
const memoryStore = (options: { failOn?: string } = {}) => {
  const objects = new Set<string>();
  const deletes: string[] = [];
  const store: MediaObjectStore = {
    delete: async (bucket: MediaBucket, key: string) => {
      if (options.failOn === key) throw new Error('storage delete answered 503');
      deletes.push(`${bucket}/${key}`);
      objects.delete(`${bucket}/${key}`);
    },
  };
  return { store, objects, deletes };
};

describe.skipIf(!databaseTestsReady)('intro.audio.purge', () => {
  let worker: Database;
  const made: string[] = [];

  beforeAll(() => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
  });

  afterAll(async () => {
    if (made.length > 0) {
      await locked(
        () => worker.sql`DELETE FROM users WHERE id = ANY (${worker.sql.array(made)}::uuid[])`,
      );
    }
    await worker.close();
  }, LOCK_WAIT_MS);

  const member = async () => {
    const [row] = await worker.sql<{ id: string }[]>`
      INSERT INTO users (email, first_name, role, is_verified, verified_at, status, onboarding_step)
      VALUES (${`p0473-${crypto.randomUUID()}@example.invalid`}, 'Synthetic', 'ACTIVE', true, now(), 'active', 10)
      RETURNING id::text AS id`;
    made.push(row!.id);
    return row!.id;
  };

  /** A pair's intro with a text from a and a voice note from b, `daysPast` days past delete_after. */
  const intro = async (daysPast = 1) => {
    const [x, y] = [await member(), await member()];
    const [a, b] = x < y ? [x, y] : [y, x];
    await worker.sql`SELECT * FROM record_reaction(${a}, ${b}, 'like', ${crypto.randomUUID()})`;
    const [s] = await worker.sql<{ id: string }[]>`
      SELECT o_intro_session_id::text AS id FROM record_reaction(${b}, ${a}, 'like', ${crypto.randomUUID()})`;
    const key = `test/p0473/${crypto.randomUUID()}`;
    const [m] = await worker.sql<{ id: string }[]>`
      INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, duration_ms)
      VALUES (${b}, 'voice_intro', ${key}, 'audio/ogg', 10, 1000) RETURNING id::text AS id`;
    const when = `${daysPast} days`;
    await worker.sql`
      INSERT INTO intro_messages (intro_session_id, sender_id, kind, body, delete_after)
      VALUES (${s!.id}, ${a}, 'text', 'hello', now() - ${when}::interval)`;
    await worker.sql`
      INSERT INTO intro_messages (intro_session_id, sender_id, kind, media_id, duration_ms, delete_after)
      VALUES (${s!.id}, ${b}, 'voice', ${m!.id}, 1000, now() - ${when}::interval)`;
    return { session: s!.id, media: m!.id, key, a, b };
  };

  const left = async (i: { session: string; media: string }) => {
    const [row] = await worker.sql<{ messages: number; media: number }[]>`
      SELECT (SELECT count(*) FROM intro_messages WHERE intro_session_id = ${i.session})::int AS messages,
             (SELECT count(*) FROM media_assets WHERE id = ${i.media})::int AS media`;
    return [row!.messages, row!.media];
  };

  test('MOD-08 rule 4: kept audio survives; unkept audio, its asset and its object in both media buckets are deleted', async () => {
    const kept = await intro();
    await worker.sql`UPDATE intro_messages SET kept = true WHERE intro_session_id = ${kept.session}`;
    const due = await intro();
    const early = await intro(-1);
    const { store, deletes } = memoryStore();
    const logger = recordingLogger();
    await createIntroAudioPurge({ storage: () => ({ ok: true, store }), appEnv: 'staging' }).handle(
      {},
      { database: worker, logger },
    );
    expect(await left(kept)).toEqual([2, 1]);
    expect(await left(early)).toEqual([2, 1]);
    expect(await left(due)).toEqual([0, 0]);
    expect(deletes).toContain(`quarantine/${due.key}`);
    expect(deletes).toContain(`originals/${due.key}`);
    expect(deletes.some((d) => d.endsWith(kept.key) || d.endsWith(early.key))).toBe(false);
    // Counts only: no id, key or body in the log.
    const line = logger.lines.find((l) => l.message === 'intro messages purged');
    expect(line).toBeDefined();
    expect(JSON.stringify(logger.lines)).not.toContain(due.key);
    expect(JSON.stringify(logger.lines)).not.toContain(due.session);
  });

  test('an object another, unclaimed intro message still uses is not deleted', async () => {
    const due = await intro();
    const later = await intro(-1);
    await worker.sql`UPDATE intro_messages SET media_id = ${due.media}
                      WHERE intro_session_id = ${later.session} AND kind = 'voice'`;
    const { store, deletes } = memoryStore();
    await createIntroAudioPurge({ storage: () => ({ ok: true, store }), appEnv: 'staging' }).handle(
      {},
      { database: worker, logger: recordingLogger() },
    );
    expect(await left(due)).toEqual([0, 1]);
    expect(deletes.some((d) => d.endsWith(due.key))).toBe(false);
  });

  test('a storage delete that fails rolls the batch back: the rows and the asset stay', async () => {
    const due = await intro();
    const { store } = memoryStore({ failOn: due.key });
    await expect(purgeIntroAudio(worker, store)).rejects.toThrow('503');
    expect(await left(due)).toEqual([2, 1]);
    // Clean the row up for the other tests: the next run with working storage takes it.
    await purgeIntroAudio(worker, memoryStore().store);
    expect(await left(due)).toEqual([0, 0]);
  });

  test('objects deleted but the commit fails: the rows stay, and the next run finishes with the objects already gone', async () => {
    const due = await intro();
    const first = memoryStore();
    first.objects.add(`quarantine/${due.key}`);
    await expect(
      worker.sql.begin(async (tx) => {
        await purgeIntroBatch(tx, first.store, 1000);
        throw new Error('commit failed');
      }),
    ).rejects.toThrow('commit failed');
    expect(first.objects.has(`quarantine/${due.key}`)).toBe(false);
    expect(await left(due)).toEqual([2, 1]);
    const second = memoryStore();
    const outcome = await purgeIntroAudio(worker, second.store);
    expect(second.deletes).toContain(`quarantine/${due.key}`);
    expect(outcome.messages).toBeGreaterThanOrEqual(2);
    expect(await left(due)).toEqual([0, 0]);
  });

  test('a batch stops at its size and the run goes on to the next one, up to the batch limit', async () => {
    const one = await intro();
    const two = await intro();
    const { store } = memoryStore();
    const capped = await purgeIntroAudio(worker, store, { batchSize: 1, maxBatches: 1 });
    expect(capped.batches).toBe(1);
    expect(capped.messages).toBe(1);
    // No batch limit here (P-1462): with the coded limit, rows other suites leave due, taken
    // oldest first, could use up the run before this file's two.
    const rest = await purgeIntroAudio(worker, store, {
      batchSize: 1,
      maxBatches: Number.MAX_SAFE_INTEGER,
    });
    expect(rest.batches).toBeGreaterThanOrEqual(3);
    expect([await left(one), await left(two)]).toEqual([
      [0, 0],
      [0, 0],
    ]);
  });

  test("a purged voice intro's variants are deleted", async () => {
    const due = await intro();
    const review = `u/${due.b}/${due.media}/original.ogg`;
    await worker.sql`
      UPDATE media_assets
         SET variants = ${JSON.stringify({ review: { key: review, mime: 'audio/ogg', bytes: 10 } })}::text::jsonb
       WHERE id = ${due.media}::uuid`;
    const { store, deletes } = memoryStore();
    const outcome = await purgeIntroAudio(worker, store);
    expect(await left(due)).toEqual([0, 0]);
    expect(deletes).toContain(`variants/${review}`);
    expect(deletes).toContain(`quarantine/${due.key}`);
    expect(outcome.objects).toBeGreaterThanOrEqual(3);
  });
});
