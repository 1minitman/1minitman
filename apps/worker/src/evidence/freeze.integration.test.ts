import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { putObject, type ObjectTarget } from '@1minitman/storage';
import { startLocalS3 } from '@1minitman/storage/testing';
import postgres from 'postgres';
import { createEvidenceFreeze } from '../jobs/evidence-freeze';
import type { MediaStorage } from '../media/settings';
import {
  databaseTestsReady,
  LOCK_WAIT_MS,
  locked,
  migrationUrl,
  workerUrl,
} from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { freezeEvidence, freezeRow, frozenKey, type FreezeCandidate } from './freeze';

// evidence.freeze on PostgreSQL with an S3 double, as app_worker (P-1063; TRX-839; GAP-MOD09-101;
// migration 0316). Fixtures are written by the owner login (app_worker may not insert evidence);
// every run is limited to this file's own rows (`onlyIds`); members are removed under the lock.
// The evidence token's targets record their calls, so the test sees which token read and wrote.

const lit = (ids: readonly string[]) => `{${ids.join(',')}}`;
const bytesOf = (text: string) => new TextEncoder().encode(text);

describe.skipIf(!databaseTestsReady || !migrationUrl)('evidence.freeze', () => {
  let worker: Database;
  const owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
  const s3 = startLocalS3();
  /** Calls made with the evidence token: method and bucket/key. */
  const evidenceCalls: string[] = [];
  const target = (bucket: string, record = false): ObjectTarget => ({
    endpoint: s3.endpoint,
    credentials: { ...s3.credentials, region: 'auto' },
    bucket,
    ...(record
      ? {
          fetch: ((input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(String(input instanceof Request ? input.url : input));
            evidenceCalls.push(`${init?.method ?? 'GET'} ${decodeURIComponent(url.pathname)}`);
            return fetch(input, init);
          }) as typeof fetch,
        }
      : {}),
  });
  const storage: Extract<MediaStorage, { ok: true }> = {
    ok: true,
    targets: {
      quarantine: target('media-quarantine'),
      originals: target('media-originals'),
      variants: target('media-variants'),
    },
    evidence: {
      quarantine: target('media-quarantine', true),
      originals: target('media-originals', true),
    },
  };
  const run = crypto.randomUUID().slice(0, 8);
  const users: string[] = [];
  const reports: string[] = [];
  const appeals: string[] = [];
  let n = 0;

  beforeAll(() => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
  });

  afterAll(async () => {
    await locked(async () => {
      await owner.begin(async (tx) => {
        if (appeals.length > 0) {
          await tx`DELETE FROM appeal_evidence WHERE appeal_id = ANY (${lit(appeals)}::uuid[])`;
          await tx`DELETE FROM appeals WHERE id = ANY (${lit(appeals)}::uuid[])`;
        }
        if (reports.length > 0)
          await tx`DELETE FROM reports WHERE id = ANY (${lit(reports)}::uuid[])`;
        if (users.length > 0) {
          await tx`DELETE FROM account_restrictions WHERE user_id = ANY (${lit(users)}::uuid[])`;
          await tx`DELETE FROM media_assets WHERE user_id = ANY (${lit(users)}::uuid[])`;
          await tx`DELETE FROM users WHERE id = ANY (${lit(users)}::uuid[])`;
        }
      });
    });
    await owner.end();
    await worker.close();
    await s3.stop();
  }, LOCK_WAIT_MS);

  const member = async () => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO users (email, first_name, status, onboarding_step)
      VALUES (${`p1063.${run}.${(n += 1)}@example.invalid`}, 'Synthetic', 'active', 10)
      RETURNING id::text AS id`;
    users.push(row!.id);
    return row!.id;
  };

  const report = async (reporter: string, reported: string) => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO reports (reporter_id, reported_user_id, subject_type, context, reason_key,
                           severity, sla_due_at)
      VALUES (${reporter}::uuid, ${reported}::uuid, 'user', 'chat_actions', 'harass', 3,
              now() + interval '1 hour')
      RETURNING id::text AS id`;
    reports.push(row!.id);
    return row!.id;
  };

  /** A processed photo; its `review` rendition stored unless `stored` is false. */
  const photo = async (userId: string, { stored = true, variants = true } = {}) => {
    const id = crypto.randomUUID();
    const key = `u/${userId}/${id}/review.webp`;
    if (stored) await putObject(storage.targets.variants, key, bodyOf('the reported photo'));
    const rendition = variants ? { review: { key, mime: 'image/webp', bytes: 18 } } : {};
    await owner`
      INSERT INTO media_assets (id, user_id, kind, storage_key, mime_type, bytes, status, face_match,
                                moderation_status, variants)
      VALUES (${id}::uuid, ${userId}::uuid, 'photo', ${`u/${userId}/${id}`}, 'image/jpeg', 18,
              'active', 'not_required', 'approved', ${JSON.stringify(rendition)}::text::jsonb)`;
    return { id, key };
  };

  /** A member's evidence upload; its clean copy in originals unless `stored` is false. */
  const upload = async (userId: string, { stored = true, status = 'active' } = {}) => {
    const id = crypto.randomUUID();
    const key = `e/${userId}/${id}`;
    if (stored)
      await putObject(storage.targets.originals, key, bodyOf(`screenshot ${id}`, 'image/png'));
    await owner`
      INSERT INTO media_assets (id, user_id, kind, storage_key, mime_type, bytes, status, face_match)
      VALUES (${id}::uuid, ${userId}::uuid, 'evidence', ${key}, 'image/png', 10,
              ${status}::media_status_t, 'not_required')`;
    return { id, key };
  };

  const bodyOf = (text: string, type = 'image/webp') => {
    const bytes = bytesOf(text);
    return {
      file: new Blob([bytes]),
      sha256: new Bun.CryptoHasher('sha256').update(bytes).digest('hex'),
      contentType: type,
    };
  };

  const reportEvidence = async (
    reportId: string,
    kind: 'media' | 'screenshot',
    mediaId: string,
  ) => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO report_evidence (report_id, kind, media_id)
      VALUES (${reportId}::uuid, ${kind}, ${mediaId}::uuid) RETURNING id::text AS id`;
    return row!.id;
  };

  const appealEvidence = async (userId: string, mediaId: string) => {
    const [restriction] = await owner<{ id: string }[]>`
      INSERT INTO account_restrictions (user_id, kind, source, reason_code)
      VALUES (${userId}::uuid, 'restricted', 'moderator', 'harass') RETURNING id::text AS id`;
    const [appeal] = await owner<{ id: string }[]>`
      INSERT INTO appeals (user_id, restriction_id, text)
      VALUES (${userId}::uuid, ${restriction!.id}::uuid, 'My side') RETURNING id::text AS id`;
    appeals.push(appeal!.id);
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO appeal_evidence (appeal_id, media_id) VALUES (${appeal!.id}::uuid, ${mediaId}::uuid)
      RETURNING id::text AS id`;
    return { appealId: appeal!.id, id: row!.id };
  };

  const frozenOf = async (table: 'report_evidence' | 'appeal_evidence', id: string) => {
    const [row] = await owner<
      {
        frozen_state: string | null;
        frozen_key: string | null;
        frozen_mime: string | null;
        at: boolean;
      }[]
    >`SELECT frozen_state, frozen_key, frozen_mime, frozen_at IS NOT NULL AS at
        FROM ${owner(table)} WHERE id = ${id}::uuid`;
    return row!;
  };

  const stored = (key: string) => s3.objects.get(`media-originals/${key}`);

  test('a reported photo is copied from its review rendition, a screenshot and an appeal screenshot from originals, with the evidence token', async () => {
    const reporter = await member();
    const reported = await member();
    const reportId = await report(reporter, reported);
    const image = await photo(reported);
    const shot = await upload(reporter);
    const mediaRow = await reportEvidence(reportId, 'media', image.id);
    const shotRow = await reportEvidence(reportId, 'screenshot', shot.id);
    const appellant = await member();
    const appealShot = await upload(appellant);
    const appeal = await appealEvidence(appellant, appealShot.id);
    evidenceCalls.length = 0;

    const counts = await freezeEvidence(worker, storage, {
      onlyIds: [mediaRow, shotRow, appeal.id],
    });
    expect(counts).toEqual({ copied: 3, sourceMissing: 0, alreadyFrozen: 0, failed: 0 });

    const mediaKey = frozenKey('report_evidence', reportId, mediaRow);
    expect(mediaKey).toBe(`e/frozen/r/${reportId}/${mediaRow}`);
    expect(await frozenOf('report_evidence', mediaRow)).toEqual({
      frozen_state: 'copied',
      frozen_key: mediaKey,
      frozen_mime: 'image/webp',
      at: true,
    });
    expect(new TextDecoder().decode(stored(mediaKey)!.body)).toBe('the reported photo');

    const shotKey = `e/frozen/r/${reportId}/${shotRow}`;
    expect(await frozenOf('report_evidence', shotRow)).toEqual({
      frozen_state: 'copied',
      frozen_key: shotKey,
      frozen_mime: 'image/png',
      at: true,
    });
    expect(new TextDecoder().decode(stored(shotKey)!.body)).toBe(`screenshot ${shot.id}`);

    const appealKey = `e/frozen/a/${appeal.appealId}/${appeal.id}`;
    expect(await frozenOf('appeal_evidence', appeal.id)).toEqual({
      frozen_state: 'copied',
      frozen_key: appealKey,
      frozen_mime: 'image/png',
      at: true,
    });
    expect(new TextDecoder().decode(stored(appealKey)!.body)).toBe(`screenshot ${appealShot.id}`);

    // The evidence token read both uploads and wrote all three copies; the rendition was read
    // with the media token (no recorded call names the variants bucket).
    expect(evidenceCalls.sort()).toEqual(
      [
        `GET /media-originals/${shot.key}`,
        `GET /media-originals/${appealShot.key}`,
        `PUT /media-originals/${mediaKey}`,
        `PUT /media-originals/${shotKey}`,
        `PUT /media-originals/${appealKey}`,
      ].sort(),
    );

    // A second run finds nothing to do and writes nothing.
    evidenceCalls.length = 0;
    expect(
      await freezeEvidence(worker, storage, { onlyIds: [mediaRow, shotRow, appeal.id] }),
    ).toEqual({ copied: 0, sourceMissing: 0, alreadyFrozen: 0, failed: 0 });
    expect(evidenceCalls).toEqual([]);
  });

  test('a source gone is source_missing, never retried; an upload still processing waits', async () => {
    const reporter = await member();
    const reported = await member();
    const reportId = await report(reporter, reported);
    const noObject = await reportEvidence(
      reportId,
      'media',
      (await photo(reported, { stored: false })).id,
    );
    const noRendition = await reportEvidence(
      reportId,
      'media',
      (await photo(reported, { variants: false })).id,
    );
    const noCopy = await reportEvidence(
      reportId,
      'screenshot',
      (await upload(reporter, { stored: false })).id,
    );
    const processing = await reportEvidence(
      reportId,
      'screenshot',
      (await upload(reporter, { stored: false, status: 'processing' })).id,
    );
    const scope = [noObject, noRendition, noCopy, processing];

    expect(await freezeEvidence(worker, storage, { onlyIds: scope })).toEqual({
      copied: 0,
      sourceMissing: 3,
      alreadyFrozen: 0,
      failed: 0,
    });
    for (const id of [noObject, noRendition, noCopy]) {
      expect(await frozenOf('report_evidence', id)).toEqual({
        frozen_state: 'source_missing',
        frozen_key: null,
        frozen_mime: null,
        at: true,
      });
    }
    expect((await frozenOf('report_evidence', processing)).frozen_state).toBeNull();
    expect(await freezeEvidence(worker, storage, { onlyIds: scope })).toEqual({
      copied: 0,
      sourceMissing: 0,
      alreadyFrozen: 0,
      failed: 0,
    });
  });

  test('a store that fails leaves the row unfrozen and counts it; the job then fails', async () => {
    const reporter = await member();
    const reported = await member();
    const reportId = await report(reporter, reported);
    const row = await reportEvidence(reportId, 'media', (await photo(reported)).id);
    const failing: ObjectTarget = {
      ...storage.targets.originals,
      fetch: (() =>
        Promise.resolve(new Response('no', { status: 500 }))) as unknown as typeof fetch,
    };
    const broken: Extract<MediaStorage, { ok: true }> = {
      ...storage,
      evidence: { quarantine: failing, originals: failing },
    };
    expect(await freezeEvidence(worker, broken, { onlyIds: [row] })).toEqual({
      copied: 0,
      sourceMissing: 0,
      alreadyFrozen: 0,
      failed: 1,
    });
    expect((await frozenOf('report_evidence', row)).frozen_state).toBeNull();
    const logger = recordingLogger();
    await expect(
      createEvidenceFreeze({
        storage: () => broken,
        appEnv: 'test',
        run: { onlyIds: [row] },
      }).handle({}, { database: worker, logger }),
    ).rejects.toThrow('evidence.freeze could not copy 1 evidence files');
    // The next run with a working store copies it.
    expect(await freezeEvidence(worker, storage, { onlyIds: [row] })).toEqual({
      copied: 1,
      sourceMissing: 0,
      alreadyFrozen: 0,
      failed: 0,
    });
  });

  test('a run that finds the row frozen by another (erasure beside the job) is a no-op, not a failure', async () => {
    const reporter = await member();
    const reported = await member();
    const reportId = await report(reporter, reported);
    const image = await photo(reported);
    const row = await reportEvidence(reportId, 'media', image.id);
    // The row as both runs read it, before either recorded its freeze.
    const stale: FreezeCandidate = {
      id: row,
      parent_id: reportId,
      asset_id: image.id,
      asset_kind: 'photo',
      storage_key: `u/${reported}/${image.id}`,
      mime_type: 'image/jpeg',
      variants: { review: { key: image.key, mime: 'image/webp' } },
    };
    const stores = { targets: storage.targets, evidence: storage.evidence! };
    expect(await freezeEvidence(worker, storage, { onlyIds: [row] })).toEqual({
      copied: 1,
      sourceMissing: 0,
      alreadyFrozen: 0,
      failed: 0,
    });
    const won = await frozenOf('report_evidence', row);
    const key = frozenKey('report_evidence', reportId, row);
    expect(won.frozen_key).toBe(key);
    // The loser's update matches nothing: no error, the winner's record and copy unchanged.
    expect(await freezeRow(worker, 'report_evidence', stale, stores, 5_000)).toBe('alreadyFrozen');
    expect(await frozenOf('report_evidence', row)).toEqual(won);
    expect(new TextDecoder().decode(stored(key)!.body)).toBe('the reported photo');

    // A winner that found the source gone: the loser's copy is deleted again.
    const second = await photo(reported);
    const gone = await reportEvidence(reportId, 'media', second.id);
    await owner`UPDATE report_evidence SET frozen_state = 'source_missing', frozen_at = now()
                 WHERE id = ${gone}::uuid`;
    const goneKey = frozenKey('report_evidence', reportId, gone);
    expect(
      await freezeRow(
        worker,
        'report_evidence',
        { ...stale, id: gone, asset_id: second.id, variants: { review: { key: second.key } } },
        stores,
        5_000,
      ),
    ).toBe('alreadyFrozen');
    expect(stored(goneKey)).toBeUndefined();
    expect((await frozenOf('report_evidence', gone)).frozen_state).toBe('source_missing');

    // Two runs at once: one copy recorded, nothing failed.
    const third = await reportEvidence(reportId, 'media', (await photo(reported)).id);
    const both = await Promise.all([
      freezeEvidence(worker, storage, { onlyIds: [third] }),
      freezeEvidence(worker, storage, { onlyIds: [third] }),
    ]);
    expect(both.map((c) => c.failed)).toEqual([0, 0]);
    expect(both.reduce((sum, c) => sum + c.copied, 0)).toBe(1);
    expect((await frozenOf('report_evidence', third)).frozen_state).toBe('copied');
  });

  test('the row changes only by its freeze: once, and the frozen columns only', async () => {
    const reporter = await member();
    const reported = await member();
    const reportId = await report(reporter, reported);
    const row = await reportEvidence(reportId, 'media', (await photo(reported)).id);
    const refused = async (body: (tx: postgres.TransactionSql) => Promise<unknown>) => {
      try {
        await owner.begin(async (tx) => {
          await body(tx);
        });
        return 'ok';
      } catch (error) {
        return (error as { code?: string }).code ?? 'error';
      }
    };
    // Not through the freeze: another column with it, or a key outside e/frozen/.
    expect(
      await refused(
        (tx) => tx`UPDATE report_evidence SET frozen_state = 'source_missing', created_at = now()
                    WHERE id = ${row}::uuid`,
      ),
    ).toBe('42501');
    expect(
      await refused(
        (tx) => tx`UPDATE report_evidence SET frozen_state = 'copied', frozen_key = 'u/x',
                    frozen_mime = 'image/webp' WHERE id = ${row}::uuid`,
      ),
    ).toBe('23514');
    expect(
      await refused(
        (tx) => tx`UPDATE report_evidence SET frozen_state = 'copied' WHERE id = ${row}::uuid`,
      ),
    ).toBe('23514');
    await freezeEvidence(worker, storage, { onlyIds: [row] });
    // Once frozen, never again; the worker may not touch any other column.
    expect(
      await refused(
        (tx) => tx`UPDATE report_evidence SET frozen_state = 'source_missing', frozen_key = NULL,
                    frozen_mime = NULL WHERE id = ${row}::uuid`,
      ),
    ).toBe('42501');
    const asWorker = postgres(workerUrl ?? '', { max: 1, onnotice: () => {} });
    try {
      await expect(
        asWorker`UPDATE report_evidence SET snapshot = '{}'::jsonb WHERE id = ${row}::uuid`,
      ).rejects.toMatchObject({ code: '42501' });
    } finally {
      await asWorker.end();
    }
  });

  test('without storage the job is skipped in local and fails elsewhere', async () => {
    const missing: MediaStorage = { ok: false, missing: ['R2_ACCESS_KEY_ID'] };
    const logger = recordingLogger();
    await createEvidenceFreeze({ storage: () => missing, appEnv: 'local' }).handle(
      {},
      { database: worker, logger },
    );
    expect(logger.lines).toEqual([
      expect.objectContaining({
        level: 'warn',
        message: 'evidence.freeze skipped: not configured',
      }),
    ]);
    await expect(
      createEvidenceFreeze({ storage: () => missing, appEnv: 'staging' }).handle(
        {},
        { database: worker, logger: recordingLogger() },
      ),
    ).rejects.toThrow('evidence.freeze is not configured: set R2_ACCESS_KEY_ID');
  });
});
