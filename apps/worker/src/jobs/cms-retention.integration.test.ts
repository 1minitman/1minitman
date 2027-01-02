import { holdFixture } from '../platform/test-holds';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import postgres from 'postgres';
import {
  databaseTestsReady,
  lockingSiteQueue,
  migrationUrl,
  SITE_QUEUE_WAIT_MS,
  workerUrl,
} from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { auditMark, auditSince, memoryWebUploadStore } from '../web-uploads/test-support';
import {
  APPLICATIONS_PURGE_JOB,
  createApplicationsPurge,
  purgeApplications,
} from './applications-purge';
import { closeCareers, createCareersClose } from './careers-close';
import { createStoriesWithdraw, withdrawStories } from './stories-withdraw';

// MOD-15-WRK-02b (P-0858; TRX-632; plan §8 row 13 "Each job idempotent") on PostgreSQL as
// app_worker: `stories.withdraw`, `careers.close` and `applications.purge`, each run twice. Rows are
// made by the migration login (live rows with triggers off, as a publish would leave them) and every
// run is scoped to this file's rows (`onlyIds`): the suites share one database.

const ready = databaseTestsReady && Boolean(migrationUrl);

describe.skipIf(!ready)('MOD-15-WRK-02b jobs (P-0858)', () => {
  let worker: Database;
  let owner: postgres.Sql;
  const run = crypto.randomUUID().slice(0, 8);
  const stories: string[] = [];
  const jobs: string[] = [];
  const applications: string[] = [];
  const uploads: string[] = [];

  beforeAll(() => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
    owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
  });
  afterAll(async () => {
    const entities = [...stories, ...jobs];
    await owner`DELETE FROM cms_publish_runs WHERE entity_id = ANY(${entities}::text[])`;
    await owner`DELETE FROM job_applications WHERE id = ANY(${applications}::uuid[])`;
    await owner`DELETE FROM web_uploads WHERE id = ANY(${uploads}::uuid[])`;
    await owner.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`DELETE FROM content_revisions WHERE entity_id = ANY(${entities}::text[])`;
      await tx`DELETE FROM story_consents WHERE story_id = ANY(${stories}::uuid[])`;
      await tx`DELETE FROM stories WHERE id = ANY(${stories}::uuid[])`;
      await tx`DELETE FROM careers_jobs WHERE id = ANY(${jobs}::uuid[])`;
    });
    await Promise.all([worker.close(), owner.end()]);
  });

  /** A row made with triggers off: `live` gives it a live revision id, as a publish would. */
  const replica = async <T>(query: (tx: postgres.TransactionSql) => Promise<T>) =>
    owner.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      return query(tx);
    });
  const story = async (
    status: string,
    opts: { group?: string; locale?: string; marked?: boolean } = {},
  ) => {
    const [row] = await replica(
      (tx) => tx<{ id: string }[]>`
        INSERT INTO stories (slug, locale, title, body_md, status, published_at, live_revision_id,
                             translation_group_id, consent_ref, both_consented_at, consent_status,
                             withdrawn_at)
        VALUES (${`p0858-${run}-${stories.length}`}, ${opts.locale ?? 'en'}, 'Synthetic', 'Body',
                ${status}::content_status_t, now(),
                ${status === 'published' ? crypto.randomUUID() : null}::uuid,
                ${opts.group ?? null}::uuid, 'consent-synthetic', now(),
                ${opts.marked ? 'withdrawn' : 'active'},
                ${opts.marked ? new Date().toISOString() : null}::timestamptz)
        RETURNING id::text AS id`,
    );
    stories.push(row!.id);
    return row!.id;
  };
  const consent = async (storyId: string, withdrawn: boolean) => {
    await owner`
      INSERT INTO story_consents (story_id, partner_no, first_name, email_hash, confirmed_at,
                                  text_approved_version, withdrawn_at)
      VALUES (${storyId}::uuid, 1, 'Ada', decode(${'ab'.repeat(32)}, 'hex'), now(), 1,
              CASE WHEN ${withdrawn}::boolean THEN now() END)`;
    // Withdrawn at the confirmation's own instant: 0261's CHECK takes no withdrawal before it.
  };
  const stateOf = async (table: string, id: string) => {
    const [row] = await owner<Record<string, unknown>[]>`
      SELECT status::text AS status, live_revision_id IS NOT NULL AS live
        FROM ${owner(table)} WHERE id = ${id}::uuid`;
    return row!;
  };
  const runsOf = async (id: string) => [
    ...(await owner<{ trigger: string }[]>`
      SELECT trigger FROM cms_publish_runs WHERE entity_id = ${id}`),
  ];

  test(
    'stories.withdraw: a partner withdrawal takes the story and its other locales offline, with a revision and a run; run again, nothing',
    lockingSiteQueue('shared', async () => {
      const group = crypto.randomUUID();
      const en = await story('published', { group });
      const fr = await story('published', { group, locale: 'fr' });
      const consented = await story('published');
      const repair = await story('draft', { marked: true });
      await consent(en, true);
      await consent(consented, false);
      const scope = [en, fr, consented, repair];

      expect(await withdrawStories(worker, { onlyIds: scope })).toEqual({
        stories: 3,
        unpublished: 2,
      });
      for (const id of [en, fr]) {
        expect(await stateOf('stories', id)).toEqual({ status: 'archived', live: false });
        expect(await runsOf(id)).toEqual([{ trigger: 'unpublish' }]);
      }
      const [withdrawn] = await owner<{ consent_status: string; withdrawn: boolean }[]>`
      SELECT consent_status, withdrawn_at IS NOT NULL AS withdrawn FROM stories WHERE id = ${fr}::uuid`;
      expect(withdrawn).toEqual({ consent_status: 'withdrawn', withdrawn: true });
      const [revision] = await owner<{ kind: string; status: string }[]>`
      SELECT kind, status::text AS status FROM content_revisions
       WHERE entity_type = 'stories' AND entity_id = ${en}`;
      expect(revision).toEqual({ kind: 'unpublish', status: 'archived' });
      // Q3, the repair case: withdrawn but not archived; it was not live, so no run.
      expect((await stateOf('stories', repair)).status).toBe('archived');
      expect(await runsOf(repair)).toEqual([]);
      expect((await stateOf('stories', consented)).status).toBe('published');

      expect(await withdrawStories(worker, { onlyIds: scope })).toEqual({
        stories: 0,
        unpublished: 0,
      });
      expect(await runsOf(en)).toHaveLength(1);
      const logger = recordingLogger();
      // P-1179: the job also deletes withdrawn shares' photos; scoped to none here.
      await createStoriesWithdraw({
        onlyIds: scope,
        onlySubmissions: [],
        storage: memoryWebUploadStore().storage,
        appEnv: 'local',
      }).handle({}, { database: worker, logger });
    }),
    SITE_QUEUE_WAIT_MS,
  );

  const job = async (closesIn: string, status = 'published') => {
    const [row] = await replica(
      (tx) => tx<{ id: string }[]>`
        INSERT INTO careers_jobs (slug, title, team, location, employment_type, description_md,
                                  status, published_at, live_revision_id, closes_at, archived_at)
        VALUES (${`p0858-job-${run}-${jobs.length}`}, 'Synthetic role', 'Ops', 'Lagos', 'full_time',
                'Body', ${status}::content_status_t, now(),
                ${status === 'published' ? crypto.randomUUID() : null}::uuid,
                now() + ${closesIn}::interval,
                ${status === 'archived' ? new Date().toISOString() : null}::timestamptz)
        RETURNING id::text AS id`,
    );
    jobs.push(row!.id);
    return row!.id;
  };
  const application = async (
    jobId: string,
    futureRoles = false,
    retentionIn: string | null = null,
  ) => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO job_applications (job_id, full_name, email, consent_at, consent_future_roles,
                                    retention_until)
      VALUES (${jobId}::uuid, 'Synthetic Applicant', ${`p0858-${crypto.randomUUID()}@example.invalid`},
              now(), ${futureRoles},
              CASE WHEN ${retentionIn}::text IS NULL THEN NULL ELSE now() + ${retentionIn}::interval END)
      RETURNING id::text AS id`;
    applications.push(row!.id);
    return row!.id;
  };
  const retentionOf = async (id: string) => {
    const [row] = await owner<{ months: number | null }[]>`
      SELECT round(extract(epoch FROM a.retention_until - coalesce(j.archived_at, j.closes_at))
                   / 86400 / 30.44)::int AS months
        FROM job_applications a JOIN careers_jobs j ON j.id = a.job_id WHERE a.id = ${id}::uuid`;
    return row!.months;
  };

  test(
    'careers.close: a live job past closes_at is archived with a run; its applications get 12 or 24 months; run again, nothing',
    lockingSiteQueue('shared', async () => {
      const closed = await job('-1 hour');
      const open = await job('7 days');
      const regular = await application(closed);
      const future = await application(closed, true);
      const openApplication = await application(open);
      const scope = [closed, open];

      expect(await closeCareers(worker, { onlyIds: scope })).toEqual({
        closed: 1,
        refused: 0,
        stamped: 2,
      });
      expect(await stateOf('careers_jobs', closed)).toEqual({ status: 'archived', live: false });
      expect(await runsOf(closed)).toEqual([{ trigger: 'unpublish' }]);
      expect((await stateOf('careers_jobs', open)).status).toBe('published');
      expect(await retentionOf(regular)).toBe(12);
      expect(await retentionOf(future)).toBe(24);
      expect(await retentionOf(openApplication)).toBeNull();

      expect(await closeCareers(worker, { onlyIds: scope })).toEqual({
        closed: 0,
        refused: 0,
        stamped: 0,
      });
      await createCareersClose({ onlyIds: scope }).handle(
        {},
        { database: worker, logger: recordingLogger() },
      );
    }),
    SITE_QUEUE_WAIT_MS,
  );

  test('applications.purge: past retention goes with its CV (object first, then rows) and one count-only audit row; future kept; run again, nothing', async () => {
    const jobId = await job('-30 days', 'archived');
    const { store, objects, deletes } = memoryWebUploadStore();
    const key = `web/cv/${crypto.randomUUID()}`;
    const [cv] = await owner<{ id: string }[]>`
      INSERT INTO web_uploads (purpose, storage_key, mime_type, bytes, scan_status, scanned_at,
                               upload_url_expires_at)
      VALUES ('cv', ${key}, 'application/pdf', 1024, 'clean', now(), now() + interval '10 minutes')
      RETURNING id::text AS id`;
    uploads.push(cv!.id);
    objects.set(key, new TextEncoder().encode('%PDF synthetic'));
    const past = await application(jobId, false, '-1 day');
    await owner`UPDATE job_applications SET cv_upload_id = ${cv!.id}::uuid WHERE id = ${past}::uuid`;
    const kept = await application(jobId, true, '30 days');
    const mark = await auditMark(worker, APPLICATIONS_PURGE_JOB);

    expect(await purgeApplications(worker, store, { onlyIds: [past, kept] })).toEqual({
      applications: 1,
      uploads: 1,
      objectsPending: 0,
    });
    expect(deletes).toEqual([key]);
    const left = await owner<{ id: string }[]>`
      SELECT id::text AS id FROM job_applications WHERE id = ANY(${[past, kept]}::uuid[])`;
    expect(left.map((r) => r.id)).toEqual([kept]);
    expect((await owner`SELECT 1 FROM web_uploads WHERE id = ${cv!.id}::uuid`).length).toBe(0);
    const audit = await auditSince(worker, APPLICATIONS_PURGE_JOB, mark);
    expect(audit).toEqual([
      {
        actor_kind: 'system',
        target_id: null,
        after: { applications: 1, uploads: 1, objects_pending: 0 },
      },
    ]);
    expect(JSON.stringify(audit)).not.toContain(past);

    expect(await purgeApplications(worker, store, { onlyIds: [past, kept] })).toEqual({
      applications: 0,
      uploads: 0,
      objectsPending: 0,
    });
  });

  test('P-1058: applications.purge keeps an application under a legal hold; another one past retention goes', async () => {
    const holds = holdFixture();
    try {
      const jobId = await job('-30 days', 'archived');
      const { store } = memoryWebUploadStore();
      const held = await application(jobId, false, '-1 day');
      const free = await application(jobId, false, '-1 day');
      await holds.hold('job_application', held);
      expect(await purgeApplications(worker, store, { onlyIds: [held, free] })).toEqual({
        applications: 1,
        uploads: 0,
        objectsPending: 0,
      });
      const left = await owner<{ id: string }[]>`
        SELECT id::text AS id FROM job_applications WHERE id = ANY(${[held, free]}::uuid[])`;
      expect(left.map((r) => r.id)).toEqual([held]);
    } finally {
      await holds.cleanup();
    }
  });

  // P-1406 (TRX-1181): the CV's object goes after the application's transaction commits; a failed
  // delete lists it (applications_purge) for the retry instead of keeping the application.
  test('P-1406: applications.purge deletes the CV object only once the rows are gone and committed; a failed delete lists it', async () => {
    const jobId = await job('-30 days', 'archived');
    const key = `web/cv/${crypto.randomUUID()}`;
    const [cv] = await owner<{ id: string }[]>`
      INSERT INTO web_uploads (purpose, storage_key, mime_type, bytes, scan_status, scanned_at,
                               upload_url_expires_at, attached_to_type, attached_to_id)
      VALUES ('cv', ${key}, 'application/pdf', 1024, 'clean', now(), now() + interval '10 minutes',
              NULL, NULL)
      RETURNING id::text AS id`;
    uploads.push(cv!.id);
    const past = await application(jobId, false, '-1 day');
    await owner`UPDATE job_applications SET cv_upload_id = ${cv!.id}::uuid WHERE id = ${past}::uuid`;
    const seen: { application: number; cv: number; listed: number }[] = [];
    const failing = memoryWebUploadStore({
      failOn: key,
      before: async (call, k) => {
        if (call !== 'delete' || k !== key) return;
        seen.push({
          application: (await owner`SELECT 1 FROM job_applications WHERE id = ${past}::uuid`)
            .length,
          cv: (await owner`SELECT 1 FROM web_uploads WHERE id = ${cv!.id}::uuid`).length,
          listed: (await owner`SELECT 1 FROM media_object_deletions WHERE storage_key = ${key}`)
            .length,
        });
      },
    });
    try {
      expect(
        await purgeApplications(worker, failing.store, { onlyIds: [past], deleteTimeoutMs: 1_000 }),
      ).toEqual({ applications: 1, uploads: 1, objectsPending: 1 });
      expect(seen).toEqual([{ application: 0, cv: 0, listed: 1 }]);
      const listed = await owner<{ bucket: string; source: string; attempts: number }[]>`
        SELECT bucket, source, attempts FROM media_object_deletions WHERE storage_key = ${key}`;
      expect([...listed]).toEqual([
        { bucket: 'quarantine', source: 'applications_purge', attempts: 1 },
      ]);
    } finally {
      await owner`DELETE FROM media_object_deletions WHERE storage_key = ${key}`;
    }
  });

  test('applications.purge as a job: the store from storage; none configured skips locally and fails elsewhere', async () => {
    const jobId = await job('-30 days', 'archived');
    const past = await application(jobId, false, '-1 day');
    const { store } = memoryWebUploadStore();
    const logger = recordingLogger();
    // P-1336: the run's output counts the deleted application under the registry rule.
    expect(
      await createApplicationsPurge({
        storage: () => ({ ok: true, store }),
        appEnv: 'local',
        onlyIds: [past],
      }).handle({}, { database: worker, logger }),
    ).toEqual({ rows_affected: { applications_contacts: 1 } });
    expect((await owner`SELECT 1 FROM job_applications WHERE id = ${past}::uuid`).length).toBe(0);
    const missing = () => ({ ok: false as const, missing: ['R2_BUCKET_WEB_UPLOADS'] });
    // Skipped without storage: nothing purged, no rule counted.
    expect(
      await createApplicationsPurge({ storage: missing, appEnv: 'local', onlyIds: [] }).handle(
        {},
        { database: worker, logger },
      ),
    ).toEqual({ rows_affected: {} });
    await expect(
      createApplicationsPurge({ storage: missing, appEnv: 'staging', onlyIds: [] }).handle(
        {},
        { database: worker, logger },
      ),
    ).rejects.toThrow('applications.purge is not configured');
  });

  // P-1054 (TRX-830, M10 stage 1): the couple's photos go with their consent.
  test(
    'a withdrawn story archives its photos',
    lockingSiteQueue('shared', async () => {
      const media: string[] = [];
      const photo = async (archived = false) => {
        const id = crypto.randomUUID();
        await owner`
        INSERT INTO media_library (id, storage_key, kind, mime_type, bytes, alt_text_key, licence,
                                   licence_ref, status, consent_ref, archived_at)
        VALUES (${id}::uuid, ${`cms/${id}/f.jpg`}, 'image', 'image/jpeg', 1, 'alt.synthetic',
                'owned', 'LOG-1', 'ready', 'consent-synthetic',
                ${archived ? new Date(Date.now() - 86_400_000).toISOString() : null}::timestamptz)`;
        media.push(id);
        return id;
      };
      try {
        const [image, first, second, earlier, unrelated] = [
          await photo(),
          await photo(),
          await photo(),
          await photo(true),
          await photo(),
        ];
        const id = await story('published');
        await replica(
          (tx) => tx`
          UPDATE stories SET image_id = ${image}::uuid,
                 photo_ids = ARRAY[${first}, ${second}, ${earlier}]::uuid[],
                 consent_scopes = '{text,photos}'
           WHERE id = ${id}::uuid`,
        );
        await consent(id, true);
        const before = await owner<{ id: string; archived_at: Date | null; version: number }[]>`
        SELECT id::text AS id, archived_at, version FROM media_library WHERE id = ANY(${media}::uuid[])`;
        expect(await withdrawStories(worker, { onlyIds: [id] })).toEqual({
          stories: 1,
          unpublished: 1,
        });
        const after = new Map(
          (
            await owner<{ id: string; archived_at: Date | null; version: number }[]>`
            SELECT id::text AS id, archived_at, version FROM media_library
             WHERE id = ANY(${media}::uuid[])`
          ).map((row) => [row.id, row]),
        );
        const was = new Map(before.map((row) => [row.id, row]));
        for (const archived of [image, first, second]) {
          expect(after.get(archived)!.archived_at).not.toBeNull();
          expect(after.get(archived)!.version).toBe(was.get(archived)!.version + 1);
        }
        // Archived before: kept as it was. Not the story's: untouched.
        expect(after.get(earlier)).toEqual(was.get(earlier)!);
        expect(after.get(unrelated)!.archived_at).toBeNull();
      } finally {
        await replica(
          (tx) =>
            tx`UPDATE stories SET image_id = NULL, photo_ids = '{}' WHERE id = ANY(${stories}::uuid[])`,
        );
        await owner`DELETE FROM media_library WHERE id = ANY(${media}::uuid[])`;
      }
    }),
    SITE_QUEUE_WAIT_MS,
  );

  test('a story archived before the withdrawal (by erasure, or by an editor before a partner withdrew) still has its photos archived (P-1054)', async () => {
    const media: string[] = [];
    const photo = async () => {
      const id = crypto.randomUUID();
      await owner`
        INSERT INTO media_library (id, storage_key, kind, mime_type, bytes, alt_text_key, licence,
                                   licence_ref, status, consent_ref)
        VALUES (${id}::uuid, ${`cms/${id}/f.jpg`}, 'image', 'image/jpeg', 1, 'alt.synthetic',
                'owned', 'LOG-1', 'ready', 'consent-synthetic')`;
      media.push(id);
      return id;
    };
    const archivedOf = async (ids: string[]) =>
      (
        await owner<{ archived: boolean }[]>`
          SELECT archived_at IS NOT NULL AS archived FROM media_library
           WHERE id = ANY(${ids}::uuid[])`
      ).map((row) => row.archived);
    try {
      // Erasure's shape: the story archived and marked withdrawn, its photos left in use. Both are
      // archived (with their date, as 0001's CHECK needs) when their photos are set, below.
      const erased = await story('draft', { marked: true });
      const erasedPhotos = [await photo(), await photo()];
      // An editor archived it first; a partner withdrew afterwards.
      const edited = await story('draft');
      const editedPhotos = [await photo()];
      for (const [id, [image, ...rest]] of [
        [erased, erasedPhotos],
        [edited, editedPhotos],
      ] as const) {
        await replica(
          (tx) => tx`
            UPDATE stories SET image_id = ${image!}::uuid, photo_ids = ${rest}::uuid[],
                   consent_scopes = '{text,photos}', status = 'archived', archived_at = now()
             WHERE id = ${id}::uuid`,
        );
      }
      await consent(edited, true);
      // Neither was live, so nothing is unpublished; the editor's story is marked withdrawn now.
      expect(await withdrawStories(worker, { onlyIds: [erased, edited] })).toEqual({
        stories: 1,
        unpublished: 0,
      });
      expect(await archivedOf([...erasedPhotos, ...editedPhotos])).toEqual([true, true, true]);
      const [marked] = await owner<{ consent_status: string }[]>`
        SELECT consent_status FROM stories WHERE id = ${edited}::uuid`;
      expect(marked!.consent_status).toBe('withdrawn');
      // Done: a second run finds nothing due.
      expect(await withdrawStories(worker, { onlyIds: [erased, edited] })).toEqual({
        stories: 0,
        unpublished: 0,
      });
    } finally {
      await replica(
        (tx) =>
          tx`UPDATE stories SET image_id = NULL, photo_ids = '{}' WHERE id = ANY(${stories}::uuid[])`,
      );
      await owner`DELETE FROM media_library WHERE id = ANY(${media}::uuid[])`;
    }
  });
});
