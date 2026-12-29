import type { Database } from '@1minitman/db';
import { getObjectBytes, putObject, type ObjectTarget } from '@1minitman/storage';
import { sql } from 'drizzle-orm';

// P-1258 (TRX-1032; GAP-MOD04-57; coordinator ruling, 29 Dec 2026): before `R2_BUCKET_EVIDENCE`
// is set on an environment that already holds evidence, its clean copies are copied from the media
// `originals` bucket into the evidence bucket, so they can still be read once the setting is on.
// The owner runs it (`pnpm --filter @1minitman/worker evidence:copy`). A dry run by default;
// `--apply` copies, never moves: each copy is checked against the source's SHA-256 (signed on the
// write, so the store checks it, then read back and compared) and listed in a manifest. Deleting
// the old copies is a separate step the owner chooses later; until then every evidence delete
// removes both (`deleteEvidenceObject`).

/** Every evidence clean copy the database knows of, each key once, in a stable order. */
export const evidenceKeys = async (database: Database): Promise<string[]> => {
  const rows = (await database.db.execute(sql`
    SELECT key FROM (
      -- Report and appeal screenshots and age-check documents (media kind evidence).
      SELECT storage_key AS key FROM media_assets WHERE kind = 'evidence'
      UNION
      -- P-1063: the frozen copies of report and appeal evidence.
      SELECT frozen_key FROM report_evidence WHERE frozen_key IS NOT NULL
      UNION
      SELECT frozen_key FROM appeal_evidence WHERE frozen_key IS NOT NULL
      UNION
      -- P-0759: privacy request evidence.
      SELECT storage_key FROM privacy_evidence
    ) k
    WHERE key IS NOT NULL
    ORDER BY key`)) as unknown as { key: string }[];
  return rows.map((row) => row.key);
};

export type CopyOutcome =
  /** Not in `originals` (never processed, or already purged): nothing to copy. */
  | 'absent'
  /** Already in the evidence bucket with the same bytes. */
  | 'present'
  /** Dry run: would be copied. */
  | 'would-copy'
  /** Copied, and the copy's SHA-256 matched the source's. */
  | 'copied'
  /** The evidence bucket holds different bytes under that key: left alone, for the owner to look at. */
  | 'conflict'
  /** The copy read back differently: reported; the source is untouched. */
  | 'mismatch';

export interface ManifestEntry {
  key: string;
  outcome: CopyOutcome;
  /** Hex SHA-256 of the source, when it exists. */
  sha256: string | null;
  bytes: number | null;
}

const sha256Of = (bytes: Uint8Array) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex');

export interface CopyEvidenceOptions {
  /** The media `originals`, with the media token. */
  source: ObjectTarget;
  /** The evidence bucket, with the evidence token when one is set. */
  destination: ObjectTarget;
  apply: boolean;
  /** Each key's result, in order, as it is decided (the manifest). */
  onEntry?: (entry: ManifestEntry) => void;
}

/** Copies each key's object from `source` to `destination` (or says what it would do). */
export const copyEvidence = async (
  keys: readonly string[],
  { source, destination, apply, onEntry }: CopyEvidenceOptions,
): Promise<Record<CopyOutcome, number>> => {
  const counts: Record<CopyOutcome, number> = {
    absent: 0,
    present: 0,
    'would-copy': 0,
    copied: 0,
    conflict: 0,
    mismatch: 0,
  };
  for (const key of keys) {
    const bytes = await getObjectBytes(source, key);
    let entry: ManifestEntry;
    if (!bytes) {
      entry = { key, outcome: 'absent', sha256: null, bytes: null };
    } else {
      const sha256 = sha256Of(bytes);
      const existing = await getObjectBytes(destination, key);
      const known = { key, sha256, bytes: bytes.byteLength };
      if (existing) {
        entry = { ...known, outcome: sha256Of(existing) === sha256 ? 'present' : 'conflict' };
      } else if (!apply) {
        entry = { ...known, outcome: 'would-copy' };
      } else {
        await putObject(destination, key, {
          file: new Blob([bytes]),
          sha256,
          contentType: 'application/octet-stream',
        });
        const copied = await getObjectBytes(destination, key);
        entry = {
          ...known,
          outcome: copied && sha256Of(copied) === sha256 ? 'copied' : 'mismatch',
        };
      }
    }
    counts[entry.outcome] += 1;
    onEntry?.(entry);
  }
  return counts;
};
