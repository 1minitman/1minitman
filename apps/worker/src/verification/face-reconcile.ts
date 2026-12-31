import type { Database } from '@1minitman/db';
import type { FieldCipher, RekognitionClient } from '@1minitman/storage';
import type { FailureNotifier } from '../platform/failure-notifier';
import { defineJob } from '../platform/job';
import type { Logger } from '../platform/logger';
import { AWS_REKOGNITION_VENDOR, LIVENESS_FACE_REF_COLUMN } from './aws-face';
import { FACE_TEMPLATE_REF_COLUMN } from './liveness-template';

// P-1368 (TRX-1143; GAP-MOD06-19): `faces.reconcile`, daily (migration 0368). Every FaceId the
// member API indexes is kept on a row (`face_templates`, `liveness_sessions.vendor_face_ref_enc`,
// `orphan_face_id`) or deleted (P-1362, P-1363). If the database is down while the API holds a
// FaceId, no row records it. This lists the AWS face collection, compares it with every FaceId a
// row holds, and deletes each face no row knows that was indexed more than an hour ago, so the
// collection never holds an untracked face for more than a day (coordinator, 31 Dec 2026).
//
// AWS gives no index time in ListFaces, so the API stamps it as the face's ExternalImageId,
// `t<epoch seconds>`: a timestamp only, never member data. A face with no stamp counts as old. The
// hour keeps a face just indexed, whose row is not yet committed, from being taken for a stray.
//
// Fail-safe: the known set is read in full before anything is deleted. A row whose FaceId will not
// open, or rows to open with no field key, stop the run before any deletion: a face is never
// deleted because we could not read our own records.

export const FACE_RECONCILE_JOB = 'faces.reconcile';
/** A face no row knows is deleted only when it was indexed at least this long ago. */
export const FACE_RECONCILE_MIN_AGE_SECONDS = 60 * 60;
/** FaceIds per DeleteFaces call (AWS takes up to 4096). */
export const FACE_RECONCILE_DELETE_BATCH = 100;
/** Faces per ListFaces page (AWS's maximum is 4096). */
export const FACE_RECONCILE_PAGE = 1000;

/** The index time the API stamped (`t<epoch seconds>`), or null when there is none. */
export const indexedAtOf = (externalImageId: string | undefined): number | null => {
  const match = /^t(\d{1,12})$/.exec(externalImageId ?? '');
  return match ? Number(match[1]) : null;
};

export class FaceReconcileStoppedError extends Error {
  override readonly name = 'FaceReconcileStoppedError';
  constructor(readonly reason: 'no_field_key' | 'unreadable_ref') {
    super(`faces.reconcile stopped before deleting anything (${reason})`);
  }
}

/**
 * Every FaceId a row holds: templates, kept session refs, orphans. Throws rather than guess. Both
 * tables are read in one REPEATABLE READ snapshot (review of #1299): liveness.template moves a
 * ref from a session into face_templates in one transaction, so a move committed between the two
 * reads is seen either before (on the session) or after (in the template), never in neither.
 */
export const knownFaceIds = async (
  database: Database,
  cipher: FieldCipher | null,
  options: {
    /** Tests only: these members' rows and no others (the suites share a database). */
    onlyUsers?: readonly string[];
    /** Tests only: runs between the two reads, inside the snapshot. */
    betweenReads?: () => Promise<void>;
  } = {},
): Promise<Set<string>> => {
  const { templates, sessions } = await database.sql.begin(
    'isolation level repeatable read read only',
    async (tx) => {
      const scoped = options.onlyUsers
        ? tx`AND user_id = ANY(${[...options.onlyUsers]}::uuid[])`
        : tx``;
      const templates = await tx<{ id: string; ref: Uint8Array }[]>`
        SELECT user_id::text AS id, vendor_template_ref_enc AS ref FROM face_templates
         WHERE vendor = ${AWS_REKOGNITION_VENDOR} AND vendor_deleted_at IS NULL
           AND length(vendor_template_ref_enc) > 0 ${scoped}`;
      await options.betweenReads?.();
      const sessions = await tx<{ id: string; ref: Uint8Array | null; orphan: string | null }[]>`
        SELECT id::text AS id, vendor_face_ref_enc AS ref, orphan_face_id AS orphan
          FROM liveness_sessions
         WHERE (vendor_face_ref_enc IS NOT NULL OR orphan_face_id IS NOT NULL) ${scoped}`;
      return { templates: [...templates], sessions: [...sessions] };
    },
  );
  const known = new Set<string>();
  const open = async (column: string, rowId: string, sealed: Uint8Array) => {
    if (!cipher) throw new FaceReconcileStoppedError('no_field_key');
    try {
      return new TextDecoder().decode(await cipher.decrypt(column, rowId, sealed));
    } catch {
      throw new FaceReconcileStoppedError('unreadable_ref');
    }
  };
  for (const row of templates) known.add(await open(FACE_TEMPLATE_REF_COLUMN, row.id, row.ref));
  for (const row of sessions) {
    if (row.ref && row.ref.length > 0)
      known.add(await open(LIVENESS_FACE_REF_COLUMN, row.id, row.ref));
    if (row.orphan) known.add(row.orphan);
  }
  return known;
};

interface ListFacesResult {
  Faces?: { FaceId?: string; ExternalImageId?: string }[];
  NextToken?: string;
}

export interface FaceReconcileOutcome {
  listed: number;
  /** Faces no row knows, of any age. */
  unknown: number;
  deleted: number;
}

export const reconcileFaces = async (
  deps: {
    database: Database;
    client: RekognitionClient;
    cipher: FieldCipher | null;
    notifier?: FailureNotifier;
    logger?: Logger;
  },
  options: {
    now?: () => Date;
    signal?: AbortSignal;
    onlyUsers?: readonly string[];
    /** Tests only: runs between the known set's two reads. */
    betweenReads?: () => Promise<void>;
  } = {},
): Promise<FaceReconcileOutcome> => {
  const now = options.now ?? (() => new Date());
  const known = await knownFaceIds(deps.database, deps.cipher, {
    ...(options.onlyUsers ? { onlyUsers: options.onlyUsers } : {}),
    ...(options.betweenReads ? { betweenReads: options.betweenReads } : {}),
  });
  const cutoff = Math.floor(now().getTime() / 1000) - FACE_RECONCILE_MIN_AGE_SECONDS;
  const outcome: FaceReconcileOutcome = { listed: 0, unknown: 0, deleted: 0 };
  const strays: string[] = [];
  let token: string | undefined;
  do {
    if (options.signal?.aborted) return outcome;
    const page: ListFacesResult = await deps.client.call<ListFacesResult>('ListFaces', {
      CollectionId: deps.client.collectionId,
      MaxResults: FACE_RECONCILE_PAGE,
      ...(token ? { NextToken: token } : {}),
    });
    for (const face of page.Faces ?? []) {
      if (!face.FaceId) continue;
      outcome.listed += 1;
      if (known.has(face.FaceId)) continue;
      outcome.unknown += 1;
      const indexedAt = indexedAtOf(face.ExternalImageId);
      if (indexedAt === null || indexedAt <= cutoff) strays.push(face.FaceId);
    }
    token = page.NextToken;
  } while (token);
  for (let i = 0; i < strays.length; i += FACE_RECONCILE_DELETE_BATCH) {
    if (options.signal?.aborted) break;
    const batch = strays.slice(i, i + FACE_RECONCILE_DELETE_BATCH);
    const deleted = await deps.client.call<{ DeletedFaces?: string[] }>('DeleteFaces', {
      CollectionId: deps.client.collectionId,
      FaceIds: batch,
    });
    outcome.deleted += deleted.DeletedFaces?.length ?? 0;
  }
  if (strays.length > 0 && deps.notifier) {
    // One alert per run that found any: by the run's UTC date, never a FaceId.
    await deps.notifier.jobFailed({
      job: FACE_RECONCILE_JOB,
      jobId: `reconcile:${now().toISOString().slice(0, 10)}`,
      reason: 'item_stuck',
    });
  }
  return outcome;
};

export interface FaceReconcileDeps {
  /** Null while the face collection is not set: the run does nothing. */
  client: RekognitionClient | null;
  cipher: FieldCipher | null;
}

export const createFacesReconcile = (options: {
  deps: (database: Database) => FaceReconcileDeps;
  notifier: (database: Database) => FailureNotifier;
  /** Tests only: these members' rows and no others (the suites share a database). */
  onlyUsers?: readonly string[];
}) =>
  defineJob({
    name: FACE_RECONCILE_JOB,
    // Never at the same time as the other nightly jobs that destroy data (coordinator, 31 Dec 2026).
    exclusive: 'data-destruction',
    async handle(_payload, { database, logger, signal }) {
      const { client, cipher } = options.deps(database);
      if (!client) {
        logger.info('faces.reconcile skipped: no face collection');
        return;
      }
      const outcome = await reconcileFaces(
        { database, client, cipher, notifier: options.notifier(database), logger },
        {
          ...(signal ? { signal } : {}),
          ...(options.onlyUsers ? { onlyUsers: options.onlyUsers } : {}),
        },
      );
      logger.info('faces.reconcile finished', { ...outcome });
    },
  });
