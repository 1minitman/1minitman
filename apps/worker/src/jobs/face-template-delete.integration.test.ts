import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import {
  createFieldCipher,
  FieldEncryptionUnavailableError,
  localMasterKeySource,
  type FieldCipher,
} from '@1minitman/storage';
import { postgresFailureNotifier } from '../platform/failure-notifier';
import { testAdminHolding } from '../platform/test-admins';
import { databaseTestsReady, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import type { LivenessVendorDeletion } from '../verification/liveness-vendor';
import {
  BAN_HOLD_KEEPS_TEMPLATE,
  createFaceTemplateDelete,
  deleteWithdrawnTemplates,
  FACE_TEMPLATE_DELETE_BATCH,
  FACE_TEMPLATE_REF_COLUMN,
  faceTemplateDeleteFromProcess,
} from './face-template-delete';

// face_template.delete as app_worker (MOD-06-API-06, P-0416; rule 21; TRX-225). Every run is
// limited to this file's own members (`onlyUsers`), as the suites share one database in CI. The
// members are deleted after, which removes their templates with them.
describe.skipIf(!databaseTestsReady)('face_template.delete', () => {
  let worker: Database;
  const members: string[] = [];
  const cipher: FieldCipher = createFieldCipher(
    localMasterKeySource(crypto.getRandomValues(new Uint8Array(32))),
  );

  beforeAll(() => {
    worker = createDatabase({ url: workerUrl!, surface: 'worker', appEnv: 'local' });
  });
  afterAll(async () => {
    if (members.length > 0) {
      await withSharedTablesLock(
        () => worker.sql`DELETE FROM users WHERE id = ANY(${members}::uuid[])`,
      );
    }
    await worker.close();
  });

  /** A member's template; `withdrawn` marks it as the API's withdrawal does. */
  const template = async ({
    withdrawn = true,
    retainedForBan = false,
    sealed,
  }: { withdrawn?: boolean; retainedForBan?: boolean; sealed?: Uint8Array } = {}) => {
    const id = crypto.randomUUID();
    await worker.sql`
      INSERT INTO users (id, email, first_name, status, onboarding_step)
      VALUES (${id}, ${`ftd-${id}@example.invalid`}, 'Test', 'active', 10)`;
    members.push(id);
    const ref =
      sealed ??
      (await cipher.encrypt(FACE_TEMPLATE_REF_COLUMN, id, new TextEncoder().encode(`ref-${id}`)));
    await worker.sql`
      INSERT INTO face_templates (user_id, vendor, vendor_template_ref_enc, dedupe_fingerprint,
                                  deleted_at, retained_for_ban, vendor_face_ref_hash)
      VALUES (${id}, 'aws_rekognition', ${Buffer.from(ref)},
              ${Buffer.from(crypto.getRandomValues(new Uint8Array(32)))},
              ${withdrawn ? worker.sql`now()` : null}, ${retainedForBan},
              ${Buffer.from(crypto.getRandomValues(new Uint8Array(32)))})`;
    return id;
  };
  const rowOf = async (id: string) => {
    const [row] = await worker.sql<
      { vendor_deleted: boolean; ref_bytes: number; fingerprint: boolean; ref_hash: boolean }[]
    >`
      SELECT vendor_deleted_at IS NOT NULL AS vendor_deleted,
             octet_length(vendor_template_ref_enc) AS ref_bytes,
             dedupe_fingerprint IS NOT NULL AS fingerprint,
             vendor_face_ref_hash IS NOT NULL AS ref_hash
        FROM face_templates WHERE user_id = ${id}`;
    const { ref_hash: refHash, ...rest } = row!;
    hashes.set(id, refHash);
    return rest;
  };
  /** P-1467: whether each row still held its FaceId's hash at its last read. */
  const hashes = new Map<string, boolean>();
  const recordingVendor = (fail: Set<string> = new Set()) => {
    const calls: { vendor: string; ref: string }[] = [];
    const vendor: LivenessVendorDeletion = {
      name: 'recording',
      deleteTemplate: ({ vendor: name, templateRef }) => {
        const ref = new TextDecoder().decode(templateRef);
        calls.push({ vendor: name, ref });
        return fail.has(ref) ? Promise.reject(new Error('vendor down')) : Promise.resolve();
      },
      deleteSessionVideo: () => Promise.resolve(),
    };
    return { vendor, calls };
  };

  test('deletes each withdrawn template at the vendor with its opened reference, then records it and drops what we held', async () => {
    const a = await template();
    const b = await template();
    const live = await template({ withdrawn: false });
    const banned = await template({ retainedForBan: true });
    const { vendor, calls } = recordingVendor();
    const outcome = await deleteWithdrawnTemplates(worker, { vendor, cipher }, recordingLogger(), {
      onlyUsers: [a, b, live, banned],
    });
    expect(outcome).toEqual({ deleted: 2, heldForBan: 1, failed: 0, unreadable: 0, stopped: null });
    expect(calls.map((c) => c.ref).sort()).toEqual([`ref-${a}`, `ref-${b}`].sort());
    expect(calls.every((c) => c.vendor === 'aws_rekognition')).toBe(true);
    for (const id of [a, b]) {
      expect(await rowOf(id)).toEqual({ vendor_deleted: true, ref_bytes: 0, fingerprint: false });
      // P-1467: the FaceId's hash goes with the template.
      expect(hashes.get(id)).toBe(false);
    }
    // A template still held, and (interim, pending DEC-021) one a ban holds as evidence, are
    // never touched; the held one is counted.
    expect(BAN_HOLD_KEEPS_TEMPLATE).toBe(true);
    for (const id of [live, banned]) {
      expect((await rowOf(id)).vendor_deleted).toBe(false);
      expect((await rowOf(id)).fingerprint).toBe(true);
      expect(hashes.get(id)).toBe(true);
    }
  });

  test('a second run, or a retry, changes nothing and calls the vendor for nothing', async () => {
    const a = await template();
    const first = recordingVendor();
    await deleteWithdrawnTemplates(worker, { vendor: first.vendor, cipher }, recordingLogger(), {
      onlyUsers: [a],
    });
    const second = recordingVendor();
    const outcome = await deleteWithdrawnTemplates(
      worker,
      { vendor: second.vendor, cipher },
      recordingLogger(),
      { onlyUsers: [a] },
    );
    expect(outcome.deleted).toBe(0);
    expect(second.calls).toEqual([]);
  });

  test('a vendor failure is logged and retried next run; the other rows still go', async () => {
    const bad = await template();
    const good = await template();
    const logger = recordingLogger();
    const { vendor } = recordingVendor(new Set([`ref-${bad}`]));
    const outcome = await deleteWithdrawnTemplates(worker, { vendor, cipher }, logger, {
      onlyUsers: [bad, good],
    });
    expect(outcome).toEqual({ deleted: 1, heldForBan: 0, failed: 1, unreadable: 0, stopped: null });
    expect((await rowOf(bad)).vendor_deleted).toBe(false);
    expect((await rowOf(good)).vendor_deleted).toBe(true);
    expect(logger.lines).toContainEqual({
      level: 'warn',
      message: 'face template vendor deletion failed',
      fields: { user_id: bad, error: 'Error' },
    });
    // Next run, the vendor answers: the row goes.
    const retry = await deleteWithdrawnTemplates(
      worker,
      { vendor: recordingVendor().vendor, cipher },
      recordingLogger(),
      { onlyUsers: [bad, good] },
    );
    expect(retry.deleted).toBe(1);
    expect((await rowOf(bad)).vendor_deleted).toBe(true);
  });

  test('a template enrolled again during the vendor call keeps its new reference and still waits', async () => {
    const reenrolled = await template();
    const rewithdrawn = await template();
    const fresh = new Uint8Array([9, 9, 9]);
    // The vendor call races a new enrolment (the upsert clears deleted_at), and for the second
    // member a new enrolment then a second withdrawal (a newer deleted_at).
    const vendor: LivenessVendorDeletion = {
      name: 'racing',
      deleteTemplate: async () => {
        await worker.sql`
          UPDATE face_templates SET deleted_at = NULL, vendor_template_ref_enc = ${Buffer.from(fresh)}
           WHERE user_id = ${reenrolled}`;
        await worker.sql`
          UPDATE face_templates SET deleted_at = now() + interval '1 second',
                 vendor_template_ref_enc = ${Buffer.from(fresh)}
           WHERE user_id = ${rewithdrawn}`;
      },
      deleteSessionVideo: () => Promise.resolve(),
    };
    const outcome = await deleteWithdrawnTemplates(worker, { vendor, cipher }, recordingLogger(), {
      onlyUsers: [reenrolled],
    });
    expect(outcome.deleted).toBe(0);
    const second = await deleteWithdrawnTemplates(worker, { vendor, cipher }, recordingLogger(), {
      onlyUsers: [rewithdrawn],
    });
    expect(second.deleted).toBe(0);
    for (const id of [reenrolled, rewithdrawn]) {
      const [row] = await worker.sql<{ vendor_deleted: boolean; ref: Uint8Array }[]>`
        SELECT vendor_deleted_at IS NOT NULL AS vendor_deleted, vendor_template_ref_enc AS ref
          FROM face_templates WHERE user_id = ${id}`;
      expect(row!.vendor_deleted).toBe(false);
      expect([...row!.ref]).toEqual([...fresh]);
    }
  });

  test('a ban placed while the run works through its page keeps the template: the hold is read again before the call (P-1026)', async () => {
    const first = await template();
    const banned = await template();
    const calls: string[] = [];
    // While the first template is deleted at the vendor, a ban puts a hold on the second.
    const vendor: LivenessVendorDeletion = {
      name: 'banning',
      deleteTemplate: async ({ templateRef }) => {
        calls.push(new TextDecoder().decode(templateRef));
        await worker.sql`UPDATE face_templates SET retained_for_ban = true WHERE user_id = ${banned}`;
      },
      deleteSessionVideo: () => Promise.resolve(),
    };
    const outcome = await deleteWithdrawnTemplates(worker, { vendor, cipher }, recordingLogger(), {
      onlyUsers: [first, banned],
    });
    expect(calls).toEqual([`ref-${first}`]);
    expect(outcome).toMatchObject({ deleted: 1, heldForBan: 1 });
    expect(await rowOf(banned)).toMatchObject({ vendor_deleted: false, fingerprint: true });
    expect((await rowOf(first)).vendor_deleted).toBe(true);
  });

  test('an unreadable reference is logged by member id and skipped, never recorded as deleted', async () => {
    const id = await template({ sealed: new Uint8Array([1, 2, 3]) });
    const logger = recordingLogger();
    const { vendor, calls } = recordingVendor();
    const outcome = await deleteWithdrawnTemplates(worker, { vendor, cipher }, logger, {
      onlyUsers: [id],
    });
    expect(outcome).toEqual({ deleted: 0, heldForBan: 0, failed: 0, unreadable: 1, stopped: null });
    expect(calls).toEqual([]);
    expect((await rowOf(id)).vendor_deleted).toBe(false);
    expect(logger.lines).toContainEqual({
      level: 'error',
      message: 'face template reference unreadable',
      fields: { user_id: id },
    });
  });

  test('without a field key, or with the key unavailable, the run stops and the rows wait', async () => {
    const id = await template();
    const { vendor, calls } = recordingVendor();
    expect(
      await deleteWithdrawnTemplates(worker, { vendor, cipher: null }, recordingLogger(), {
        onlyUsers: [id],
      }),
    ).toEqual({ deleted: 0, heldForBan: 0, failed: 0, unreadable: 0, stopped: 'no_field_key' });
    const unavailable = {
      ...cipher,
      decrypt: () => Promise.reject(new FieldEncryptionUnavailableError('no key')),
    } as unknown as FieldCipher;
    expect(
      (
        await deleteWithdrawnTemplates(worker, { vendor, cipher: unavailable }, recordingLogger(), {
          onlyUsers: [id],
        })
      ).stopped,
    ).toBe('no_field_key');
    expect(calls).toEqual([]);
    expect((await rowOf(id)).vendor_deleted).toBe(false);
  });

  test('a stopping worker ends the run at the next row', async () => {
    const id = await template();
    const controller = new AbortController();
    controller.abort();
    const outcome = await deleteWithdrawnTemplates(
      worker,
      { vendor: recordingVendor().vendor, cipher },
      recordingLogger(),
      { signal: controller.signal, onlyUsers: [id] },
    );
    expect(outcome.stopped).toBe('aborted');
    expect((await rowOf(id)).vendor_deleted).toBe(false);
  });

  test('more than one page is worked through in deleted_at order', async () => {
    const ids: string[] = [];
    for (let i = 0; i < FACE_TEMPLATE_DELETE_BATCH + 2; i += 1) ids.push(await template());
    const outcome = await deleteWithdrawnTemplates(
      worker,
      { vendor: recordingVendor().vendor, cipher },
      recordingLogger(),
      { onlyUsers: ids },
    );
    expect(outcome.deleted).toBe(FACE_TEMPLATE_DELETE_BATCH + 2);
  });

  // P-1086 (TRX-862; P-1082 #12): the stuck rule, with jobs.stuck_item_hours at its seeded 24.
  test('a template still not deleted 24 hours after its withdrawal, or one that will not open, alerts once; a newer failure, a ban hold and a deleted one never do; each is still tried', async () => {
    const watcher = await testAdminHolding(worker.sql, ['jobs.read']);
    try {
      const old = await template();
      const recent = await template();
      const banned = await template({ retainedForBan: true });
      const unreadable = await template({ sealed: new Uint8Array([1, 2, 3]) });
      const done = await template();
      await worker.sql`UPDATE face_templates SET deleted_at = now() - interval '25 hours'
                        WHERE user_id = ANY(${[old, banned, done]}::uuid[])`;
      await worker.sql`UPDATE face_templates SET deleted_at = now() - interval '2 hours'
                        WHERE user_id = ${recent}`;
      const ids = [old, recent, banned, unreadable, done];
      const { vendor, calls } = recordingVendor(new Set([`ref-${old}`, `ref-${recent}`]));
      const options = { onlyUsers: ids, notifier: postgresFailureNotifier(worker) };
      for (let n = 0; n < 2; n += 1) {
        expect(
          await deleteWithdrawnTemplates(worker, { vendor, cipher }, recordingLogger(), options),
        ).toMatchObject({ failed: 2, unreadable: 1 });
      }
      // Both failing templates were tried on each run.
      expect(calls.filter((c) => c.ref === `ref-${old}`)).toHaveLength(2);
      const alerts = await Promise.all(
        ids.map((id) => watcher.jobFailed('face_template.delete', id)),
      );
      expect(alerts).toEqual([1, 0, 0, 1, 0]);
    } finally {
      await watcher.remove();
    }
  });

  test('the job runs the pass with the settings read at run time and logs the outcome', async () => {
    const logger = recordingLogger();
    const job = createFaceTemplateDelete({
      deps: () => ({ vendor: recordingVendor().vendor, cipher: null }),
    });
    expect(job.name).toBe('face_template.delete');
    // P-1336: no field key, so no template was deleted.
    expect(await job.handle({}, { database: worker, logger })).toEqual({
      rows_affected: { face_templates: 0 },
    });
    expect(logger.lines.at(-1)?.message).toBe('face_template.delete finished');
    const aborted = new AbortController();
    aborted.abort();
    await job.handle({}, { database: worker, logger, signal: aborted.signal });
  });
});

describe('face_template.delete settings', () => {
  test('the vendor is the placeholder; the cipher exists only with a field key', () => {
    const local = faceTemplateDeleteFromProcess({ APP_ENV: 'local' });
    expect(local.vendor.name).toBe('placeholder');
    expect(local.cipher).toBeNull();
    const keyed = faceTemplateDeleteFromProcess({
      APP_ENV: 'local',
      FIELD_ENCRYPTION_KEY: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString(
        'base64',
      ),
    });
    expect(keyed.cipher).not.toBeNull();
    expect(faceTemplateDeleteFromProcess({}).vendor.name).toBe('placeholder');
  });
});
