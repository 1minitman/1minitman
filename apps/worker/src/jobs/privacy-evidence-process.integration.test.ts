import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { sha256Hex } from '@1minitman/storage';
import { startLocalS3 } from '@1minitman/storage/testing';
import postgres from 'postgres';
import { placeholderProviders } from '../media/placeholders';
import { pollPrivacyEvidence } from '../media/privacy-evidence-poller';
import type { MediaStorage } from '../media/settings';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import {
  createPrivacyEvidenceProcess,
  PRIVACY_EVIDENCE_PROCESS_JOB,
} from './privacy-evidence-process';

// privacy_evidence.process and its poller on PostgreSQL and S3 (P-0759; TRX-536; GAP-MOD16-58), as
// app_worker. Fixtures are written by the owner login (app_worker may not delete privacy evidence)
// and removed afterwards; requests come from `admin` (no officer notice), with no member.

describe.skipIf(!databaseTestsReady || !migrationUrl)(
  'privacy_evidence.process on PostgreSQL and S3',
  () => {
    let worker: Database;
    const owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
    const s3 = startLocalS3();
    const target = (bucket: string) => ({
      endpoint: s3.endpoint,
      credentials: { ...s3.credentials, region: 'auto' },
      bucket,
    });
    const storage = (): MediaStorage => ({
      ok: true,
      targets: {
        quarantine: target('media-quarantine'),
        originals: target('media-originals'),
        variants: target('media-variants'),
      },
    });
    const JPEG = Uint8Array.from([
      0xff, 0xd8, 0xff, 0xe1, 0, 4, 1, 2, 0xff, 0xda, 0, 2, 9, 0xff, 0xd9,
    ]);
    const STRIPPED = Uint8Array.from([0xff, 0xd8, 0xff, 0xda, 0, 2, 9, 0xff, 0xd9]);
    const PDF = new TextEncoder().encode('%PDF-1.4 synthetic');
    const requests: string[] = [];

    beforeAll(() => {
      worker = createDatabase({
        url: workerUrl ?? '',
        surface: 'worker',
        appEnv: 'local',
        max: 2,
      });
    });
    afterAll(async () => {
      if (requests.length > 0) {
        const ids = `{${requests.join(',')}}`;
        await owner`DELETE FROM privacy_evidence WHERE request_id = ANY (${ids}::uuid[])`;
        await owner`DELETE FROM privacy_requests WHERE id = ANY (${ids}::uuid[])`;
      }
      await owner.end();
      await worker.close();
      await s3.stop();
    });

    const request = async () => {
      const [row] = await owner<{ id: string }[]>`
        INSERT INTO privacy_requests (kind, source, due_at)
        VALUES ('rectify', 'admin', now() + interval '30 days') RETURNING id::text AS id`;
      requests.push(row!.id);
      return row!.id;
    };

    /** A completed upload: `processing`, with the declared hash; seeded in quarantine unless not. */
    const evidence = async (
      opts: { mime?: string; body?: Uint8Array; seed?: Uint8Array | null; status?: string } = {},
    ) => {
      const requestId = await request();
      const id = crypto.randomUUID();
      const key = `privacy/${requestId}/${id}`;
      const body = opts.body ?? JPEG;
      await owner`
        INSERT INTO privacy_evidence (id, request_id, storage_key, mime_type, bytes, sha256, status)
        VALUES (${id}::uuid, ${requestId}::uuid, ${key}, ${opts.mime ?? 'image/jpeg'},
                ${body.length}, ${sha256Hex(body)}, ${opts.status ?? 'processing'})`;
      const seed = opts.seed === undefined ? body : opts.seed;
      if (seed) s3.seed('media-quarantine', key, seed, opts.mime ?? 'image/jpeg');
      return { id, key };
    };

    const state = async (id: string) => {
      const [row] = await owner<{ status: string; processed: boolean }[]>`
        SELECT status, processed_at IS NOT NULL AS processed
          FROM privacy_evidence WHERE id = ${id}::uuid`;
      return row!;
    };

    const runJob = (evidenceId: string) => {
      const logger = recordingLogger();
      return createPrivacyEvidenceProcess({
        storage,
        providers: () => placeholderProviders('local'),
      })
        .handle({ evidence_id: evidenceId }, { database: worker, logger })
        .then(() => logger);
    };

    test('the clean copy goes to originals at the same key, the raw upload is deleted, the row is active', async () => {
      const { id, key } = await evidence();
      const logger = await runJob(id);
      expect({
        original: s3.objects.get(`media-originals/${key}`)?.body,
        quarantine: s3.objects.has(`media-quarantine/${key}`),
        variants: [...s3.objects.keys()].filter((k) => k.startsWith('media-variants/')),
        row: await state(id),
      }).toEqual({
        original: STRIPPED,
        quarantine: false,
        variants: [],
        row: { status: 'active', processed: true },
      });
      // The log names the row and the outcome, never a key or a hash.
      expect(logger.lines).toEqual([
        {
          level: 'info',
          message: 'privacy evidence processed',
          fields: { evidence_id: id, outcome: 'active' },
        },
      ]);
    });

    test('a PDF goes through the transcoder as member evidence PDFs do', async () => {
      const { id, key } = await evidence({ mime: 'application/pdf', body: PDF });
      await runJob(id);
      expect({
        original: s3.objects.get(`media-originals/${key}`)?.body,
        quarantine: s3.objects.has(`media-quarantine/${key}`),
        status: (await state(id)).status,
      }).toEqual({ original: PDF, quarantine: false, status: 'active' });
    });

    test('a retry after the raw upload went only finishes the status change; a repeat changes nothing', async () => {
      const { id, key } = await evidence({ seed: null });
      s3.seed('media-originals', key, STRIPPED, 'image/jpeg');
      await runJob(id);
      await runJob(id);
      expect({
        row: await state(id),
        original: s3.objects.get(`media-originals/${key}`)?.body,
      }).toEqual({ row: { status: 'active', processed: true }, original: STRIPPED });
    });

    test('in neither quarantine nor originals: the job fails and the row keeps waiting', async () => {
      const { id } = await evidence({ seed: null });
      const failed = await runJob(id).then(
        () => 'ok',
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      );
      expect({ failed, row: await state(id) }).toEqual({
        failed: 'the upload is in neither quarantine nor originals',
        row: { status: 'processing', processed: false },
      });
    });

    test('an upload that is not the file the API checked is rejected and deleted, nothing stored', async () => {
      const { id, key } = await evidence({ seed: Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]) });
      await runJob(id);
      expect({
        row: await state(id),
        quarantine: s3.objects.has(`media-quarantine/${key}`),
        original: s3.objects.has(`media-originals/${key}`),
      }).toEqual({
        row: { status: 'rejected', processed: true },
        quarantine: false,
        original: false,
      });
    });

    test('a row no longer processing is left alone', async () => {
      const { id, key } = await evidence({ status: 'quarantine' });
      await runJob(id);
      expect({
        status: (await state(id)).status,
        quarantine: s3.objects.has(`media-quarantine/${key}`),
        original: s3.objects.has(`media-originals/${key}`),
      }).toEqual({ status: 'quarantine', quarantine: true, original: false });
    });

    test('the poller sends each processing row once, keyed by its id, and no other row', async () => {
      const waiting = await evidence();
      const done = await evidence({ status: 'active' });
      const sent: { name: string; data: unknown; key: unknown }[] = [];
      await pollPrivacyEvidence({
        database: worker,
        queue: {
          upsert: async (name: string, data: object, options?: { singletonKey?: string }) => (
            sent.push({ name, data, key: options?.singletonKey }),
            { jobs: ['job'], updated: 0, inserted: 1 }
          ),
        } as never,
        batchSize: 1000,
      });
      expect(sent).toContainEqual({
        name: PRIVACY_EVIDENCE_PROCESS_JOB,
        data: { evidence_id: waiting.id },
        key: waiting.id,
      });
      expect(sent.some((s) => (s.data as { evidence_id: string }).evidence_id === done.id)).toBe(
        false,
      );
    });
  },
);
