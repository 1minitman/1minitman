import type { Database } from '@1minitman/db';
import type postgres from 'postgres';
import { uuidList, type WebUploadObjectStore, type WebUploadStorage } from './storage';

// Test helpers of the MOD-14-WRK-01 jobs (P-0567): an in-memory quarantine bucket and synthetic
// rows. The suites share one database, so each test file keeps the ids it made, scopes every run
// to them (`onlyIds`) and deletes them at the end. `admin_audit_log` is append-only: its rows stay.

/**
 * An in-memory stand-in for the quarantine bucket: deleting a missing object succeeds, as on R2.
 * `failOn` makes every call on that key fail, as a storage outage would. `before` runs ahead of
 * each call (P-1406: a test looks at what is committed at that moment).
 */
export const memoryWebUploadStore = (
  options: {
    failOn?: string;
    before?: (call: 'get' | 'put' | 'delete', key: string) => Promise<void>;
  } = {},
) => {
  const objects = new Map<string, Uint8Array>();
  const deletes: string[] = [];
  const puts: string[] = [];
  const guard = async (key: string, call: 'get' | 'put' | 'delete') => {
    await options.before?.(call, key);
    if (options.failOn === key) throw new Error('storage answered 503');
  };
  const store: WebUploadObjectStore = {
    get: (key) => guard(key, 'get').then(() => objects.get(key) ?? null),
    put: (key, bytes) =>
      guard(key, 'put').then(() => {
        puts.push(key);
        objects.set(key, bytes);
      }),
    delete: (key) =>
      guard(key, 'delete').then(() => {
        deletes.push(key);
        objects.delete(key);
      }),
  };
  const storage = (): WebUploadStorage => ({ ok: true, store });
  return { store, storage, objects, deletes, puts };
};

/** The ids a test file made, for its scope and its clean-up. */
export const madeRows = () => ({
  uploads: [] as string[],
  submissions: [] as string[],
  /** P-1406: the uploads' keys, so their media_object_deletions rows go too. */
  keys: [] as string[],
});

export interface UploadSpec {
  mimeType?: string;
  /** The object's bytes; absent: no object (the file never arrived). */
  bytes?: Uint8Array;
  hoursAgo?: number;
  status?: 'pending' | 'clean' | 'infected' | 'rejected_type';
  /** A contact submission to attach to. */
  attachTo?: string;
  /** P-1179: the upload's purpose; safety evidence otherwise. */
  purpose?: 'safety_evidence' | 'contact_attachment' | 'story_photo';
}

/** A `web_uploads` row (and its object, when bytes are given), as the API's route leaves one. */
export const insertUpload = async (
  database: Database,
  made: ReturnType<typeof madeRows>,
  objects: Map<string, Uint8Array>,
  spec: UploadSpec = {},
) => {
  const mimeType = spec.mimeType ?? 'image/jpeg';
  const status = spec.status ?? 'pending';
  const purpose = spec.purpose ?? 'safety_evidence';
  const key = `web/${purpose}/${crypto.randomUUID()}`;
  const created = `${spec.hoursAgo ?? 0} hours`;
  const [row] = await database.sql<{ id: string }[]>`
    INSERT INTO web_uploads (purpose, storage_key, mime_type, bytes, scan_status, scanned_at,
                             upload_url_expires_at, created_at, attached_to_type, attached_to_id)
    VALUES (${purpose}, ${key}, ${mimeType}, 1024, ${status},
            CASE WHEN ${status} = 'pending' THEN NULL ELSE now() END,
            now() - ${created}::interval + interval '10 minutes', now() - ${created}::interval,
            ${spec.attachTo ? 'contact_submissions' : null}, ${spec.attachTo ?? null}::uuid)
    RETURNING id::text AS id`;
  made.uploads.push(row!.id);
  made.keys.push(key);
  if (spec.bytes) objects.set(key, spec.bytes);
  return { id: row!.id, key };
};

/** A website contact submission, kept until `retentionDays` from now (negative: past). */
export const insertSubmission = async (
  database: Database,
  made: ReturnType<typeof madeRows>,
  retentionDays = 30,
) => {
  const days = `${retentionDays} days`;
  const [row] = await database.sql<{ id: string }[]>`
    INSERT INTO contact_submissions (kind, name, email, message, retention_until)
    VALUES ('support', 'Synthetic', ${`p0567-${crypto.randomUUID()}@example.invalid`},
            'Synthetic message', now() + ${days}::interval)
    RETURNING id::text AS id`;
  made.submissions.push(row!.id);
  return row!.id;
};

/** Lists uploads in a submission's `attachment_ids`, as the API does for clean ones. */
export const listAttachments = async (database: Database, submission: string, ids: string[]) => {
  await database.sql`UPDATE contact_submissions SET attachment_ids = ${uuidList(ids)}::uuid[]
                      WHERE id = ${submission}::uuid`;
};

export const attachmentIds = async (database: Database, submission: string) => {
  const [row] = await database.sql<{ ids: string[] }[]>`
    SELECT attachment_ids::text[] AS ids FROM contact_submissions WHERE id = ${submission}::uuid`;
  return row?.ids ?? null;
};

/** Deletes the file's rows; audit rows stay (append-only). */
export const removeRows = async (database: Database, made: ReturnType<typeof madeRows>) => {
  await database.sql`DELETE FROM media_object_deletions WHERE storage_key = ANY (${made.keys}::text[])`;
  await database.sql`DELETE FROM web_uploads WHERE id = ANY (${uuidList(made.uploads)}::uuid[])`;
  await database.sql`
    DELETE FROM contact_submissions WHERE id = ANY (${uuidList(made.submissions)}::uuid[])`;
};

/** The newest audit row id of an action, so a test reads only the rows its own run wrote. */
export const auditMark = async (database: Database, action: string) => {
  const [row] = await database.sql<{ id: string }[]>`
    SELECT coalesce(max(id), 0)::text AS id FROM admin_audit_log WHERE action = ${action}`;
  return row!.id;
};

/** The audit rows of an action written after `mark`, as a plain array. */
export const auditSince = async (database: Database, action: string, mark: string) => {
  const rows = await database.sql<
    { after: Record<string, unknown>; actor_kind: string; target_id: string | null }[]
  >`
    SELECT after, actor_kind::text AS actor_kind, target_id FROM admin_audit_log
     WHERE action = ${action} AND id > ${mark}::bigint ORDER BY id`;
  return [...rows];
};

/**
 * Legal holds on contact submissions, placed with the migration login (as the media purge test
 * does): a synthetic staff account requests them; `release` lifts every hold and removes both.
 */
export const legalHolds = (owner: postgres.Sql) => {
  let admin: string | null = null;
  const holds: string[] = [];
  return {
    place: async (submission: string) => {
      if (!admin) {
        const [a] = await owner<{ id: string }[]>`
          INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
          VALUES (${`p0567.hold.${crypto.randomUUID().slice(0, 8)}@example.com`}, 'Test Admin',
                  'hold', 'active', 'not-a-real-hash')
          RETURNING id::text AS id`;
        admin = a!.id;
      }
      const [hold] = await owner<{ id: string }[]>`
        INSERT INTO legal_holds (scope_kind, scope_id, reason, requested_by, review_at, status)
        VALUES ('contact_submission', ${submission}::uuid, 'Synthetic hold', ${admin}::uuid,
                now() + interval '30 days', 'live')
        RETURNING id::text AS id`;
      holds.push(hold!.id);
    },
    release: async () => {
      if (holds.length > 0) {
        await owner`DELETE FROM legal_holds WHERE id = ANY (${uuidList(holds)}::uuid[])`;
        holds.length = 0;
      }
      if (admin) await owner`DELETE FROM admin_users WHERE id = ${admin}::uuid`;
      admin = null;
    },
  };
};

/** P-1406: the media_object_deletions rows listing these keys, as the retry sees them. */
export const listedFor = async (database: Database, keys: readonly string[]) =>
  database.sql<{ id: string; bucket: string; source: string; attempts: number; key: string }[]>`
    SELECT id::text AS id, bucket, source, attempts, storage_key AS key
      FROM media_object_deletions WHERE storage_key = ANY (${keys}::text[])
     ORDER BY storage_key`;
