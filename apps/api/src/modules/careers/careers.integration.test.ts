import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { createHash, randomBytes } from 'node:crypto';
import postgres from 'postgres';
import { createFieldCipher, localMasterKeySource } from '../../platform/crypto';
import { ProblemError } from '../../platform/errors';
import type { ObjectStorage } from '../../platform/storage/port';
import { createR2Storage } from '../../platform/storage/r2-storage';
import { startLocalS3 } from '@1minitman/storage/testing';
import type { AuditContext } from '../admin-access';
import { postgresApplicationsStore, postgresApplyStore } from '.';
import { NAME_PARAM_COLUMN, RECIPIENT_COLUMN } from './infrastructure/apply-store';
import { sql } from 'drizzle-orm';

// MOD-15-API-09 part a (P-0859; TRX-633; MOD-15 rule 20) on PostgreSQL. The apply store runs as
// the member and public API login through 0260's definer: a live, open job takes an application
// with its clean CV attached and queues W06 and W07; a closed job, a second application within 30
// days and a CV not clean are refused. The applications store runs as the admin login: a page with
// the email masked, an edit behind its tag (audited), and a clean CV opened as a signed download
// (an attachment, audited as a reveal); a CV not clean stays closed.

const memberUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;

describe.skipIf(!memberUrl || !adminUrl || !ownerUrl)('careers on PostgreSQL (P-0859)', () => {
  let member: Database;
  let admin: Database;
  let owner: postgres.Sql;
  let adminId = '';
  const run = crypto.randomUUID().slice(0, 8);
  const jobs: string[] = [];
  const uploads: string[] = [];
  const cipher = createFieldCipher(localMasterKeySource(new Uint8Array(randomBytes(32))));
  const quiet = { warn() {} };
  const signed: unknown[] = [];
  /** What the fake store holds in quarantine, by key: P-1053 checks it before a CV opens. */
  const stored = new Map<string, { bytes: number; sha256: string }>();
  const hooks: { duringDigest?: () => Promise<void> } = {};
  const storage = {
    presignDownload: (ref: unknown, options: unknown) => {
      signed.push({ ref, options });
      return { url: 'https://r2.example.test/signed', expiresAt: new Date('2027-01-01T00:00:00Z') };
    },
    head: (ref: { key: string }) => {
      const object = stored.get(ref.key);
      return Promise.resolve(
        object ? { bytes: object.bytes, contentType: 'application/pdf', etag: '"e"' } : null,
      );
    },
    digest: async (ref: { key: string }) => {
      // P-1394: run while the object is hashed, to see what is open then or to change things.
      if (hooks.duringDigest) await hooks.duringDigest();
      const object = stored.get(ref.key);
      return Promise.resolve(
        object
          ? {
              outcome: 'hashed',
              sha256: object.sha256,
              bytes: object.bytes,
              head: new Uint8Array(),
            }
          : { outcome: 'missing' },
      );
    },
  } as unknown as ObjectStorage;
  const CV_BYTES = new Uint8Array(1024).fill(0x25);
  const CV_SHA = createHash('sha256').update(CV_BYTES).digest('hex');

  beforeAll(async () => {
    member = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local', max: 2 });
    admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local', max: 2 });
    owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
    const [a] = await owner<{ id: string }[]>`
      INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
      VALUES (${`p0859.${run}@example.com`}, 'Test Recruiter', 'Recruiter', 'active', 'not-a-real-hash')
      RETURNING id::text AS id`;
    adminId = a!.id;
  });
  afterAll(async () => {
    await owner`DELETE FROM notifications WHERE recipient_ref_id IN (
                  SELECT id FROM job_applications WHERE job_id = ANY(${jobs}::uuid[]))`;
    await owner`DELETE FROM job_applications WHERE job_id = ANY(${jobs}::uuid[])`;
    await owner`DELETE FROM web_uploads WHERE id = ANY(${uploads}::uuid[])`;
    await owner.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`DELETE FROM careers_jobs WHERE id = ANY(${jobs}::uuid[])`;
    });
    await owner`DELETE FROM admin_audit_log WHERE admin_id = ${adminId}::uuid`.catch(() => {});
    await owner`DELETE FROM admin_users WHERE id = ${adminId}::uuid`.catch(() => {});
    await Promise.all([member.close(), admin.close(), owner.end()]);
  });

  const job = async (open = true, external = false) => {
    const [row] = await owner.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      return tx<{ id: string }[]>`
        INSERT INTO careers_jobs (slug, title, team, location, employment_type, description_md,
                                  status, published_at, live_revision_id, closes_at,
                                  hiring_manager_email, apply_method, external_url)
        VALUES (${`p0859-${run}-${jobs.length}`}, 'Synthetic role', 'Ops', 'Lagos', 'full_time',
                'Body', 'published', now(), ${crypto.randomUUID()}::uuid,
                now() + ${open ? '30 days' : '-1 hour'}::interval, 'hiring@example.test',
                ${external ? 'external_url' : 'internal_form'},
                ${external ? 'https://jobs.example.test/apply' : null})
        RETURNING id::text AS id`;
    });
    jobs.push(row!.id);
    return row!.id;
  };
  const cv = async (scan: 'clean' | 'pending' = 'clean') => {
    // A clean CV has its size and SHA-256 recorded by the scan, and is in the store (P-1053).
    const key = `web/cv/${crypto.randomUUID()}`;
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO web_uploads (purpose, storage_key, mime_type, bytes, scan_status, scanned_at,
                               upload_url_expires_at, sha256)
      VALUES ('cv', ${key}, 'application/pdf', ${CV_BYTES.length}, ${scan},
              ${scan === 'pending' ? null : new Date().toISOString()}::timestamptz,
              now() + interval '10 minutes',
              ${scan === 'pending' ? null : Buffer.from(CV_SHA, 'hex')})
      RETURNING id::text AS id`;
    stored.set(key, { bytes: CV_BYTES.length, sha256: CV_SHA });
    uploads.push(row!.id);
    return row!.id;
  };
  const applyStore = () => postgresApplyStore(member, cipher);
  const input = (jobId: string, cvId: string, email = `ada.${run}@example.test`) => ({
    jobId,
    fullName: 'Ada Obi',
    email,
    cvUploadId: cvId,
    consentFutureRoles: false,
    locale: 'en' as const,
  });
  const refusal = async (promise: Promise<unknown>) => {
    try {
      await promise;
      return 'accepted';
    } catch (error) {
      if (!(error instanceof ProblemError)) throw error;
      return `${error.code}:${(error.details as { detail?: string } | undefined)?.detail ?? ''}`;
    }
  };
  const context = (reason: string): AuditContext => ({
    actorKind: 'admin',
    adminId,
    permissionKey: 'applications.manage',
    reason,
  });

  test('an application to an open job: written with its CV attached, W06 and W07 queued, the J-n reference answered', async () => {
    const jobId = await job();
    const cvId = await cv();
    const { reference } = await applyStore().apply(input(jobId, cvId), quiet);
    expect(reference).toMatch(/^J-\d+$/);
    const [row] = await owner<Record<string, unknown>[]>`
      SELECT a.status, a.email::text AS email, a.consent_future_roles, u.attached_to_type,
             u.attached_to_id::text = a.id::text AS attached
        FROM job_applications a JOIN web_uploads u ON u.id = a.cv_upload_id
       WHERE a.reference = ${reference}`;
    expect(row).toEqual({
      status: 'received',
      email: `ada.${run}@example.test`,
      consent_future_roles: false,
      attached_to_type: 'job_applications',
      attached: true,
    });
    const sent = await owner<{ template_code: string; recipient_kind: string }[]>`
      SELECT n.template_code, n.recipient_kind FROM notifications n
        JOIN job_applications a ON a.id = n.recipient_ref_id
       WHERE a.reference = ${reference} ORDER BY n.template_code`;
    expect([...sent]).toEqual([
      { template_code: 'W06', recipient_kind: 'applicant' },
      { template_code: 'W07', recipient_kind: 'contact' },
    ]);
    // Each sealed value opens as delivery opens it: for its column and the row's recipient_ref_id.
    const rows = await owner<
      {
        template_code: string;
        ref: string;
        recipient_enc: Uint8Array;
        params: Record<string, string>;
      }[]
    >`SELECT n.template_code, n.recipient_ref_id::text AS ref, n.recipient_enc, n.params
        FROM notifications n JOIN job_applications a ON a.id = n.recipient_ref_id
       WHERE a.reference = ${reference} ORDER BY n.template_code`;
    const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
    const opened = await Promise.all(
      rows.map(async (n) => ({
        code: n.template_code,
        to: text(await cipher.decrypt(RECIPIENT_COLUMN, n.ref, n.recipient_enc)),
        role: n.params.role,
        name: n.params.name_enc
          ? text(
              await cipher.decrypt(
                NAME_PARAM_COLUMN,
                n.ref,
                Buffer.from(n.params.name_enc, 'base64'),
              ),
            )
          : null,
      })),
    );
    expect(opened).toEqual([
      { code: 'W06', to: `ada.${run}@example.test`, role: 'Synthetic role', name: null },
      { code: 'W07', to: 'hiring@example.test', role: 'Synthetic role', name: 'Ada Obi' },
    ]);
  });

  test('rule 20 and [WEB W30]: a closed job, an external-apply job, the same address within 30 days, and a CV not clean are refused; nothing is written or queued', async () => {
    const open = await job();
    const closed = await job(false);
    const external = await job(true, true);
    await applyStore().apply(input(open, await cv(), `twice.${run}@example.test`), quiet);
    expect(await refusal(applyStore().apply(input(closed, await cv()), quiet))).toBe(
      'expired:job_closed',
    );
    expect(
      await refusal(
        applyStore().apply(input(external, await cv(), `ext.${run}@example.test`), quiet),
      ),
    ).toBe('expired:job_closed');
    expect(
      await refusal(
        applyStore().apply(input(open, await cv(), `TWICE.${run}@example.test`), quiet),
      ),
    ).toBe('duplicate:duplicate_recent');
    expect(
      await refusal(
        applyStore().apply(input(open, await cv('pending'), `other.${run}@example.test`), quiet),
      ),
    ).toBe('media_not_ready:upload_not_clean');
    const [count] = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM job_applications
       WHERE job_id = ANY(${[open, closed, external]}::uuid[])`;
    expect(count!.n).toBe(1);
    const [queued] = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM notifications n JOIN job_applications a ON a.id = n.recipient_ref_id
       WHERE a.job_id = ANY(${[open, closed, external]}::uuid[])`;
    expect(queued!.n).toBe(2);
  });

  test('admin: a page with the email masked; an edit behind its tag, audited; a stale tag 412', async () => {
    const jobId = await job();
    await applyStore().apply(input(jobId, await cv(), `list.${run}@example.test`), quiet);
    const store = postgresApplicationsStore(admin, storage);
    const page = await store.list(jobId, { limit: 25 });
    expect(page!.items).toHaveLength(1);
    const item = page!.items[0]!;
    expect(item).toMatchObject({
      status: 'received',
      email_masked: 'l***@example.test',
      cv_scan_status: 'clean',
    });
    expect(JSON.stringify(item)).not.toContain(`list.${run}`);
    expect(await store.list(crypto.randomUUID(), { limit: 25 })).toBeNull();

    const edited = await store.patch(context('moving it on'), item.id, item.version, {
      status: 'reviewing',
      internal_notes: 'Strong CV',
    });
    expect(edited).toMatchObject({ status: 'reviewing', internal_notes: 'Strong CV' });
    expect(edited.version).not.toBe(item.version);
    expect(
      await refusal(store.patch(context('again'), item.id, item.version, { status: 'offer' })),
    ).toBe('precondition_failed:The resource changed since it was read.');
    const [audit] = await owner<{ action: string; reason: string }[]>`
      SELECT action, reason FROM admin_audit_log
       WHERE target_id = ${item.id} AND action = 'cms.application.update'`;
    expect(audit).toEqual({ action: 'cms.application.update', reason: 'moving it on' });
  });

  test('rule 20: no status change ever queues an e-mail to the applicant, a rejection included (only W06 and W07, at apply)', async () => {
    const jobId = await job();
    await applyStore().apply(input(jobId, await cv(), `moves.${run}@example.test`), quiet);
    const store = postgresApplicationsStore(admin, storage);
    let item = (await store.list(jobId, { limit: 25 }))!.items[0]!;
    // Every status, the rejection (`not_progressed`) and the applicant's own withdrawal included.
    for (const status of [
      'reviewing',
      'interview',
      'offer',
      'not_progressed',
      'withdrawn',
      'hired',
      'received',
    ]) {
      item = await store.patch(context(`now ${status}`), item.id, item.version, { status });
      expect(item.status).toBe(status);
    }
    const sent = await owner<{ code: string }[]>`
      SELECT template_code AS code FROM notifications WHERE recipient_ref_id = ${item.id}::uuid
       ORDER BY template_code`;
    expect(sent.map((row) => row.code)).toEqual(['W06', 'W07']);
  });

  test('rule 20: a clean CV opens as a signed attachment after a reason, audited as a reveal; one not clean stays closed', async () => {
    const jobId = await job();
    const cleanCv = await cv();
    const { reference } = await applyStore().apply(
      input(jobId, cleanCv, `cv.${run}@example.test`),
      quiet,
    );
    // P-0995: the link lives storage.download_url_seconds, read on every open.
    const store = postgresApplicationsStore(admin, storage, () => Promise.resolve(90));
    const [app] = await owner<{ id: string; key: string }[]>`
      SELECT a.id::text AS id, u.storage_key AS key FROM job_applications a
        JOIN web_uploads u ON u.id = a.cv_upload_id WHERE a.reference = ${reference}`;
    signed.length = 0;
    const opened = await store.openCv(context('reviewing the CV'), app!.id);
    expect(opened.url).toBe('https://r2.example.test/signed');
    expect(signed).toEqual([
      {
        ref: { bucket: 'quarantine', key: app!.key },
        options: {
          expiresInSeconds: 90,
          responseContentType: 'application/pdf',
          responseContentDisposition: `attachment; filename="${reference}.pdf"`,
        },
      },
    ]);
    const [audit] = await owner<{ action: string; after: Record<string, unknown> }[]>`
      SELECT action, after FROM admin_audit_log
       WHERE target_id = ${app!.id} AND action = 'cms.application.cv_open'`;
    expect(audit!.action).toBe('cms.application.cv_open');

    // The scan regresses (a rescan found it infected): the CV stays closed.
    await owner`UPDATE web_uploads SET scan_status = 'infected' WHERE id = ${cleanCv}::uuid`;
    expect(await refusal(store.openCv(context('again'), app!.id))).toBe(
      'media_not_ready:The CV did not pass its scan.',
    );
    expect(await refusal(store.openCv(context('missing'), crypto.randomUUID()))).toBe('not_found:');
    expect(
      await refusal(postgresApplicationsStore(admin, null).openCv(context('no storage'), app!.id)),
    ).toBe('dependency_unavailable:');
  });

  test('P-1394: the CV is hashed with no transaction open; a scan record changed meanwhile keeps it closed', async () => {
    const jobId = await job();
    const cvId = await cv();
    const { reference } = await applyStore().apply(
      input(jobId, cvId, `p1394.${run}@example.test`),
      quiet,
    );
    const [app] = await owner<{ id: string }[]>`
      SELECT id::text AS id FROM job_applications WHERE reference = ${reference}`;
    const store = postgresApplicationsStore(admin, storage);
    const open: number[] = [];
    hooks.duringDigest = async () => {
      const [row] = (await admin.db.execute(sql`
        SELECT count(*)::int AS n FROM pg_stat_activity
         WHERE datname = current_database() AND usename = current_user
           AND xact_start IS NOT NULL AND pid <> pg_backend_pid()`)) as unknown as { n: number }[];
      open.push(row!.n);
    };
    try {
      await store.openCv(context('reviewing the CV'), app!.id);
      expect(open).toEqual([0]);
      // The upload's recorded hash changes while the object is hashed: what was checked is not what
      // would be signed, so the CV stays closed and nothing is audited for this open.
      hooks.duringDigest = async () => {
        await owner`UPDATE web_uploads SET sha256 = sha256(sha256) WHERE id = ${cvId}::uuid`;
      };
      signed.length = 0;
      expect(await refusal(store.openCv(context('again'), app!.id))).toBe(
        'media_not_ready:The stored CV is not the file that was scanned; it stays closed.',
      );
      expect(signed).toEqual([]);
      const [audits] = await owner<{ n: number }[]>`
        SELECT count(*)::int AS n FROM admin_audit_log
         WHERE target_id = ${app!.id} AND action = 'cms.application.cv_open'`;
      expect(audits!.n).toBe(1);
    } finally {
      hooks.duringDigest = undefined;
    }
  });

  // P-1053 (TRX-829): the object is checked against the scan's record before each open, through
  // the real storage port on the local stand-in (a HEAD on the size, then a streamed SHA-256).
  test('P-1053: a CV whose stored object was swapped since its scan stays closed: nothing signed, nothing audited', async () => {
    const local = startLocalS3();
    try {
      const r2 = createR2Storage({
        endpoint: local.endpoint,
        ...local.credentials,
        buckets: {
          quarantine: 'media-quarantine',
          originals: 'media-originals',
          variants: 'media-variants',
          exports: 'exports',
          backups: 'backups',
        },
      });
      const jobId = await job();
      const cvId = await cv();
      const { reference } = await applyStore().apply(
        input(jobId, cvId, `swap.${run}@example.test`),
        quiet,
      );
      const [app] = await owner<{ id: string; key: string }[]>`
        SELECT a.id::text AS id, u.storage_key AS key FROM job_applications a
          JOIN web_uploads u ON u.id = a.cv_upload_id WHERE a.reference = ${reference}`;
      const store = postgresApplicationsStore(admin, r2);
      const open = () => refusal(store.openCv(context('reviewing the CV'), app!.id));
      const SWAPPED =
        'media_not_ready:The stored CV is not the file that was scanned; it stays closed.';
      // The file the scan passed opens.
      local.seed('media-quarantine', app!.key, CV_BYTES, 'application/pdf');
      expect(await open()).toBe('accepted');
      // Same size, other bytes; another size; gone: each stays closed.
      local.seed('media-quarantine', app!.key, new Uint8Array(1024).fill(0x41), 'application/pdf');
      expect(await open()).toBe(SWAPPED);
      local.seed('media-quarantine', app!.key, new Uint8Array(2048).fill(0x25), 'application/pdf');
      expect(await open()).toBe(SWAPPED);
      local.objects.delete(`media-quarantine/${app!.key}`);
      expect(await open()).toBe(SWAPPED);
      const [audits] = await owner<{ n: number }[]>`
        SELECT count(*)::int AS n FROM admin_audit_log
         WHERE target_id = ${app!.id} AND action = 'cms.application.cv_open'`;
      expect(audits!.n).toBe(1);
    } finally {
      await local.stop();
    }
  });

  test('no field key: an application is refused (503), as nothing could tell the applicant', async () => {
    const jobId = await job();
    expect(
      await refusal(postgresApplyStore(member, null).apply(input(jobId, await cv()), quiet)),
    ).toBe('dependency_unavailable:');
  });
});
