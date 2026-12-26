import type { Database } from '@1minitman/db';
import {
  deleteObject,
  getObjectBytes,
  putObject,
  sha256Hex,
  type ObjectTarget,
} from '@1minitman/storage';
import { sql, type SQL } from 'drizzle-orm';
import { REVIEW_RENDITION } from '../jobs/media-process';
import type { MediaStorage, MediaTargets } from '../media/settings';

// The frozen copy of report and appeal evidence (P-1063; TRX-839; GAP-MOD09-101; migration 0316).
// A `report_evidence` row of kind `media` points at the reported member's live photo or clip; a
// `screenshot` row, and every `appeal_evidence` row, at the member's own evidence upload. MOD-09 and
// 1MM-DB-06 say the evidence is a frozen copy kept 12 months after resolution, so each row's file
// is copied once into `originals`, with the evidence token, under a key of the evidence's own:
//   * a processed photo or clip (any kind but `evidence`): its `review` rendition in `variants`
//     (`media.process`'s first rendition, the one the console signed), read with the media token;
//   * an evidence upload (kind `evidence`): its clean copy in `originals` at its `storage_key`
//     (`processEvidence`, P-0503), read with the evidence token when one is set;
// to `e/frozen/r/<report>/<evidence>` or `e/frozen/a/<appeal>/<evidence>`, then the row records
// the key, the type, the time and `copied`. A source gone (no object, no `review` rendition, no
// asset row) records `source_missing`, never retried. An asset still being processed
// (`quarantine`, `processing`) is left for a later run. Idempotent: a row is taken only while
// `frozen_state` is null, and the update re-checks it (`AND frozen_state IS NULL`), so a second run
// (or two at once, or erasure's freeze beside the job's) changes nothing: the run that finds the
// row already frozen counts it `alreadyFrozen`, never failed; its copy has the same key and bytes
// as the winner's, or, when the winner recorded `source_missing`, is deleted again. A storage failure leaves the row for the
// next run and is counted. Logs and errors carry counts only, never ids, keys or content.

/** Rows read per query; the run goes on, by id, until a short page or the signal. */
export const FREEZE_BATCH = 50;
/** The bound on one object read or write (a clip may be some megabytes). */
export const FREEZE_CALL_TIMEOUT_MS = 30_000;

export type FreezeTable = 'report_evidence' | 'appeal_evidence';

/** The frozen copy's key in `originals`: under `e/` (the evidence prefix, P-1055), never a member's. */
export const frozenKey = (table: FreezeTable, parentId: string, evidenceId: string) =>
  `e/frozen/${table === 'report_evidence' ? 'r' : 'a'}/${parentId}/${evidenceId}`;

export interface FreezeCounts {
  copied: number;
  sourceMissing: number;
  /** Rows another run froze between this run's read and its update: nothing to do, not a failure. */
  alreadyFrozen: number;
  /** Storage failures: the row stays unfrozen for the next run. */
  failed: number;
}

export interface FreezeOptions {
  signal?: AbortSignal;
  /** Only the evidence whose asset is this member's (erasure freezes before it purges). */
  memberId?: string;
  /** Tests only: rows per query. */
  batchSize?: number;
  /** Tests only: consider these evidence rows and no others (the suites share a database). */
  onlyIds?: readonly string[];
  /** Tests only: the bound on one storage call. */
  callTimeoutMs?: number;
}

/** An evidence row as the run reads it (exported for the race test). */
export interface FreezeCandidate {
  id: string;
  parent_id: string;
  asset_id: string | null;
  asset_kind: string | null;
  storage_key: string | null;
  mime_type: string | null;
  variants: unknown;
}

const PARENT: Record<FreezeTable, SQL> = {
  report_evidence: sql`e.report_id`,
  appeal_evidence: sql`e.appeal_id`,
};

const uuidLiteral = (ids: readonly string[] | undefined): string | null =>
  ids ? `{${ids.join(',')}}` : null;

const candidates = (
  database: Database,
  table: FreezeTable,
  after: string,
  size: number,
  memberId: string | null,
  scope: string | null,
) =>
  database.db.execute(sql`
    SELECT e.id::text AS id, ${PARENT[table]}::text AS parent_id, m.id::text AS asset_id,
           m.kind::text AS asset_kind, m.storage_key, m.mime_type, m.variants
      FROM ${sql.identifier(table)} e
      LEFT JOIN media_assets m ON m.id = e.media_id
     WHERE e.media_id IS NOT NULL AND e.frozen_state IS NULL
       AND e.id > ${after}::uuid
       AND (m.id IS NULL OR m.status NOT IN ('quarantine', 'processing'))
       AND (${memberId}::uuid IS NULL OR m.user_id = ${memberId}::uuid)
       AND (${scope}::uuid[] IS NULL OR e.id = ANY (${scope}::uuid[]))
     ORDER BY e.id
     LIMIT ${size}`) as unknown as Promise<FreezeCandidate[]>;

/** Where the row's bytes are, or null when the asset has none to copy. */
const sourceOf = (
  row: FreezeCandidate,
  storage: { targets: MediaTargets; evidence: Pick<MediaTargets, 'originals'> },
): { target: ObjectTarget; key: string; mime: string } | null => {
  if (!row.asset_id) return null;
  if (row.asset_kind === 'evidence') {
    if (!row.storage_key) return null;
    return {
      target: storage.evidence.originals,
      key: row.storage_key,
      mime: row.mime_type ?? 'application/octet-stream',
    };
  }
  // The raw query hands jsonb back as text.
  const variants: unknown =
    typeof row.variants === 'string' ? JSON.parse(row.variants) : row.variants;
  const review =
    variants && typeof variants === 'object'
      ? (variants as Record<string, unknown>)[REVIEW_RENDITION]
      : undefined;
  if (!review || typeof review !== 'object') return null;
  const { key, mime } = review as { key?: unknown; mime?: unknown };
  if (typeof key !== 'string' || key.length === 0) return null;
  return {
    target: storage.targets.variants,
    key,
    mime: typeof mime === 'string' && mime.length > 0 ? mime : (row.mime_type ?? 'image/jpeg'),
  };
};

/**
 * Records the freeze, only while the row is still unfrozen. Answers false when another run froze
 * it first (the trigger would refuse a second freeze, so the re-check is what keeps the race quiet).
 */
const record = async (
  database: Database,
  table: FreezeTable,
  id: string,
  copy: { key: string; mime: string } | null,
): Promise<boolean> => {
  const rows = (await database.db.execute(sql`
    UPDATE ${sql.identifier(table)}
       SET frozen_key = ${copy?.key ?? null}, frozen_mime = ${copy?.mime ?? null},
           frozen_at = now(), frozen_state = ${copy ? 'copied' : 'source_missing'}
     WHERE id = ${id}::uuid AND frozen_state IS NULL
     RETURNING id`)) as unknown as unknown[];
  return rows.length > 0;
};

/** One row: copy the file, then record it. Answers the outcome (exported for the race test). */
export const freezeRow = async (
  database: Database,
  table: FreezeTable,
  row: FreezeCandidate,
  storage: { targets: MediaTargets; evidence: Pick<MediaTargets, 'originals'> },
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<'copied' | 'sourceMissing' | 'alreadyFrozen'> => {
  const source = sourceOf(row, storage);
  const bound = () => {
    const timeout = AbortSignal.timeout(timeoutMs);
    return { signal: signal ? AbortSignal.any([signal, timeout]) : timeout };
  };
  const bytes = source ? await getObjectBytes(source.target, source.key, bound()) : null;
  if (!source || !bytes) {
    return (await record(database, table, row.id, null)) ? 'sourceMissing' : 'alreadyFrozen';
  }
  const key = frozenKey(table, row.parent_id, row.id);
  await putObject(
    storage.evidence.originals,
    key,
    {
      file: new Blob([bytes], { type: source.mime }),
      sha256: sha256Hex(bytes),
      contentType: source.mime,
    },
    bound(),
  );
  if (await record(database, table, row.id, { key, mime: source.mime })) return 'copied';
  // Lost the race. The winner's copy, if any, has this very key: delete only when the row does not
  // name it (the winner found the source gone), so no unreferenced copy is left.
  const [winner] = (await database.db.execute(sql`
    SELECT frozen_key FROM ${sql.identifier(table)} WHERE id = ${row.id}::uuid`)) as unknown as {
    frozen_key: string | null;
  }[];
  if (winner?.frozen_key !== key) await deleteObject(storage.evidence.originals, key, bound());
  return 'alreadyFrozen';
};

/**
 * Freezes every unfrozen report and appeal evidence row (or only a member's, for erasure), page by
 * page. A storage failure is counted and the row left for the next run; the rest go on.
 */
export const freezeEvidence = async (
  database: Database,
  storage: Extract<MediaStorage, { ok: true }>,
  {
    signal,
    memberId,
    batchSize = FREEZE_BATCH,
    onlyIds,
    callTimeoutMs = FREEZE_CALL_TIMEOUT_MS,
  }: FreezeOptions = {},
): Promise<FreezeCounts> => {
  const stores = { targets: storage.targets, evidence: storage.evidence ?? storage.targets };
  const counts: FreezeCounts = { copied: 0, sourceMissing: 0, alreadyFrozen: 0, failed: 0 };
  const scope = uuidLiteral(onlyIds);
  for (const table of ['report_evidence', 'appeal_evidence'] as const) {
    let after = '00000000-0000-0000-0000-000000000000';
    for (;;) {
      if (signal?.aborted) return counts;
      const rows = await candidates(database, table, after, batchSize, memberId ?? null, scope);
      for (const row of rows) {
        if (signal?.aborted) return counts;
        after = row.id;
        try {
          counts[await freezeRow(database, table, row, stores, callTimeoutMs, signal)] += 1;
        } catch {
          counts.failed += 1;
        }
      }
      if (rows.length < batchSize) break;
    }
  }
  return counts;
};
