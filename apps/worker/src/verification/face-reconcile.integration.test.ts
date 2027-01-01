import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, outsideTransaction, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import {
  createFieldCipher,
  localMasterKeySource,
  type RekognitionClient,
} from '@1minitman/storage';
import type { FailureNotifier, JobFailure } from '../platform/failure-notifier';
import { databaseTestsReady, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { AWS_REKOGNITION_VENDOR, LIVENESS_FACE_REF_COLUMN } from './aws-face';
import {
  createFacesReconcile,
  FACE_RECONCILE_DELETE_BATCH,
  FACE_RECONCILE_JOB,
  FaceReconcileStoppedError,
  indexedAtOf,
  reconcileFaces,
} from './face-reconcile';
import { FACE_TEMPLATE_REF_COLUMN } from './liveness-template';

// P-1368 (TRX-1143) as app_worker against a fake collection: every FaceId a row holds is known
// (templates, kept session refs, orphans); a face no row knows is deleted only when its index time
// is over an hour old (or unknown), in batches, with one alert per run; a row that will not open
// stops the run before any deletion. Every run is scoped to this file's members. No call leaves.

const NOW = new Date('2027-01-05T05:10:00.000Z');
const epoch = (secondsAgo: number) => `t${Math.floor(NOW.getTime() / 1000) - secondsAgo}`;

test('indexedAtOf reads only the t<epoch seconds> stamp', () => {
  expect(indexedAtOf('t1798000000')).toBe(1798000000);
  for (const value of [undefined, '', 't', 'x1798000000', 't12a', 'member-1', 't1234567890123'])
    expect(indexedAtOf(value)).toBeNull();
});

describe.skipIf(!databaseTestsReady)('faces.reconcile on PostgreSQL (P-1368)', () => {
  let worker: Database;
  const members: string[] = [];
  const cipher = createFieldCipher(
    localMasterKeySource(crypto.getRandomValues(new Uint8Array(32))),
  );

  beforeAll(() => {
    worker = createDatabase({ url: workerUrl!, surface: 'worker', appEnv: 'local', max: 2 });
  });
  afterAll(async () => {
    if (members.length > 0) {
      await withSharedTablesLock(
        () => worker.sql`DELETE FROM users WHERE id = ANY(${members}::uuid[])`,
      );
    }
    await worker.close();
  });

  const member = async () => {
    const id = crypto.randomUUID();
    await worker.sql`
      INSERT INTO users (id, email, first_name, status, onboarding_step)
      VALUES (${id}, ${`frc-${id}@example.invalid`}, 'Test', 'active', 10)`;
    members.push(id);
    return id;
  };
  /** A member with a live template, a kept session ref and an orphan: three known faces. */
  const knownRows = async (tag: string) => {
    const id = await member();
    const template = await cipher.encrypt(
      FACE_TEMPLATE_REF_COLUMN,
      id,
      new TextEncoder().encode(`tpl-${tag}`),
    );
    await worker.sql`
      INSERT INTO face_templates (user_id, vendor, vendor_template_ref_enc)
      VALUES (${id}, ${AWS_REKOGNITION_VENDOR}, ${Buffer.from(template)})`;
    const [session] = await worker.sql<{ id: string }[]>`
      INSERT INTO liveness_sessions (user_id, vendor, vendor_session_id, attempt_no, status,
                                     completed_at, orphan_face_id)
      VALUES (${id}, ${AWS_REKOGNITION_VENDOR}, ${`frc-${crypto.randomUUID()}`}, 1, 'pass', now(),
              ${`orphan-${tag}`})
      RETURNING id::text AS id`;
    const kept = await cipher.encrypt(
      LIVENESS_FACE_REF_COLUMN,
      session!.id,
      new TextEncoder().encode(`kept-${tag}`),
    );
    await worker.sql`UPDATE liveness_sessions SET vendor_face_ref_enc = ${Buffer.from(kept)}
                      WHERE id = ${session!.id}::uuid`;
    return id;
  };

  /** A collection in memory, two faces a page, answering ListFaces and DeleteFaces. */
  const collection = (faces: { FaceId: string; ExternalImageId?: string }[]) => {
    const deleted: string[][] = [];
    let pages = 0;
    const client: RekognitionClient = {
      region: 'eu-west-1',
      collectionId: 'faces',
      call: <T>(action: string, body: object): Promise<T> => {
        const input = body as { NextToken?: string; FaceIds?: string[] };
        if (action === 'ListFaces') {
          pages += 1;
          const from = Number(input.NextToken ?? 0);
          const next = from + 2 < faces.length ? String(from + 2) : undefined;
          return Promise.resolve({
            Faces: faces.slice(from, from + 2),
            ...(next ? { NextToken: next } : {}),
          } as T);
        }
        if (action === 'DeleteFaces') {
          deleted.push(input.FaceIds ?? []);
          return Promise.resolve({ DeletedFaces: input.FaceIds } as T);
        }
        return Promise.reject(new Error(`unexpected ${action}`));
      },
    };
    return { client, deleted, pages: () => pages };
  };
  const recordingNotifier = () => {
    const failures: JobFailure[] = [];
    const keys = new Set<string>();
    const notifier: FailureNotifier = {
      jobFailed: (failure) => {
        const key = `${failure.job}:${failure.jobId}`;
        const fresh = !keys.has(key);
        keys.add(key);
        if (fresh) failures.push(failure);
        return Promise.resolve({ notified: fresh ? 1 : 0 });
      },
    };
    return { notifier, failures };
  };

  test('known faces stay; a stray over an hour old or unstamped goes; a fresh one stays; one alert', async () => {
    const id = await knownRows('a');
    const aws = collection([
      { FaceId: 'tpl-a', ExternalImageId: epoch(86_400) },
      { FaceId: 'kept-a', ExternalImageId: epoch(30) },
      { FaceId: 'orphan-a' },
      { FaceId: 'stray-old', ExternalImageId: epoch(3_601) },
      { FaceId: 'stray-unstamped' },
      { FaceId: 'stray-fresh', ExternalImageId: epoch(60) },
    ]);
    const { notifier, failures } = recordingNotifier();
    const run = () =>
      reconcileFaces(
        { database: worker, client: aws.client, cipher, notifier },
        { now: () => NOW, onlyUsers: [id] },
      );
    expect(await run()).toEqual({ listed: 6, unknown: 3, deleted: 2 });
    expect(aws.pages()).toBe(3);
    expect(aws.deleted).toEqual([['stray-old', 'stray-unstamped']]);
    expect(failures).toEqual([
      { job: FACE_RECONCILE_JOB, jobId: 'reconcile:2027-01-05', reason: 'item_stuck' },
    ]);
    // A second run the same day: the same alert key, so still one.
    await run();
    expect(failures).toHaveLength(1);
    expect(JSON.stringify(failures)).not.toContain('stray');
  });

  test('a ref liveness.template moves between the two reads is still known: the face stays (review of #1299)', async () => {
    const id = await member();
    const [session] = await worker.sql<{ id: string }[]>`
      INSERT INTO liveness_sessions (user_id, vendor, vendor_session_id, attempt_no, status, completed_at)
      VALUES (${id}, ${AWS_REKOGNITION_VENDOR}, ${`frc-${crypto.randomUUID()}`}, 1, 'pass', now())
      RETURNING id::text AS id`;
    const kept = await cipher.encrypt(
      LIVENESS_FACE_REF_COLUMN,
      session!.id,
      new TextEncoder().encode('kept-moving'),
    );
    await worker.sql`UPDATE liveness_sessions SET vendor_face_ref_enc = ${Buffer.from(kept)}
                      WHERE id = ${session!.id}::uuid`;
    // A late template job (indexed over an hour ago): its face must not be taken for a stray.
    const aws = collection([{ FaceId: 'kept-moving', ExternalImageId: epoch(7_200) }]);
    let moved = false;
    const outcome = await reconcileFaces(
      { database: worker, client: aws.client, cipher },
      {
        now: () => NOW,
        onlyUsers: [id],
        // liveness.template's move, committed on another connection after face_templates was read.
        betweenReads: async () => {
          const template = await cipher.encrypt(
            FACE_TEMPLATE_REF_COLUMN,
            id,
            new TextEncoder().encode('kept-moving'),
          );
          // Another connection on purpose (P-1411): the move commits outside the job's snapshot.
          await outsideTransaction(() =>
            worker.sql.begin(async (tx) => {
              await tx`INSERT INTO face_templates (user_id, vendor, vendor_template_ref_enc)
                     VALUES (${id}, ${AWS_REKOGNITION_VENDOR}, ${Buffer.from(template)})`;
              await tx`UPDATE liveness_sessions SET vendor_face_ref_enc = NULL
                      WHERE id = ${session!.id}::uuid`;
            }),
          );
          moved = true;
        },
      },
    );
    expect(moved).toBe(true);
    expect(outcome).toEqual({ listed: 1, unknown: 0, deleted: 0 });
    expect(aws.deleted).toEqual([]);
  });

  test('strays are deleted in batches; nothing found, no alert', async () => {
    const id = await member();
    const strays = Array.from({ length: FACE_RECONCILE_DELETE_BATCH + 5 }, (_, i) => ({
      FaceId: `s-${i}`,
    }));
    const aws = collection(strays);
    const { notifier, failures } = recordingNotifier();
    const outcome = await reconcileFaces(
      { database: worker, client: aws.client, cipher, notifier },
      { now: () => NOW, onlyUsers: [id] },
    );
    expect(outcome.deleted).toBe(FACE_RECONCILE_DELETE_BATCH + 5);
    expect(aws.deleted.map((batch) => batch.length)).toEqual([FACE_RECONCILE_DELETE_BATCH, 5]);
    expect(failures).toHaveLength(1);

    const empty = collection([]);
    const quiet = recordingNotifier();
    expect(
      await reconcileFaces(
        { database: worker, client: empty.client, cipher, notifier: quiet.notifier },
        { now: () => NOW, onlyUsers: [id] },
      ),
    ).toEqual({ listed: 0, unknown: 0, deleted: 0 });
    expect(quiet.failures).toEqual([]);
  });

  test('a row that will not open, or rows with no field key, stop the run before any deletion', async () => {
    const id = await knownRows('b');
    const aws = collection([{ FaceId: 'stray-b' }]);
    const other = createFieldCipher(
      localMasterKeySource(crypto.getRandomValues(new Uint8Array(32))),
    );
    for (const [key, reason] of [
      [other, 'unreadable_ref'],
      [null, 'no_field_key'],
    ] as const) {
      const stopped = await reconcileFaces(
        { database: worker, client: aws.client, cipher: key },
        { now: () => NOW, onlyUsers: [id] },
      ).catch((error: unknown) => error);
      expect(stopped).toBeInstanceOf(FaceReconcileStoppedError);
      expect((stopped as FaceReconcileStoppedError).reason).toBe(reason);
    }
    expect(aws.pages()).toBe(0);
    expect(aws.deleted).toEqual([]);
  });

  test('the job does nothing without a collection, and logs counts, never a FaceId', async () => {
    const skipped = recordingLogger();
    const { notifier } = recordingNotifier();
    const idle = createFacesReconcile({
      deps: () => ({ client: null, cipher }),
      notifier: () => notifier,
    });
    expect(idle.name).toBe(FACE_RECONCILE_JOB);
    expect(idle.exclusive).toBe('data-destruction');
    await idle.handle({}, { database: worker, logger: skipped });
    expect(skipped.lines.at(-1)?.message).toBe('faces.reconcile skipped: no face collection');

    const aws = collection([]);
    const logger = recordingLogger();
    const own = await member();
    await createFacesReconcile({
      deps: () => ({ client: aws.client, cipher }),
      notifier: () => notifier,
      onlyUsers: [own],
    }).handle({}, { database: worker, logger });
    expect(logger.lines.at(-1)?.message).toBe('faces.reconcile finished');
  });
});
