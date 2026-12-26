import { sql } from 'drizzle-orm';
import type { withWorkerTx } from '@1minitman/db';
import { readAgeCheckIdDays } from './age-check-id-days';

// The screenshot-asset release shared by the evidence parts of `retention.purge` (report evidence,
// MOD-16-WRK-03, P-0652; appeal evidence, P-0655). Run in the batch's transaction, after its
// evidence rows are deleted, so they no longer count as references. An asset (media kind
// `evidence`) that nothing else refers to any more is soft-deleted (status `deleted`, `deleted_at`
// and `purge_after` now), and the media part deletes its objects and then the row on a later run.
// The references other than report and appeal evidence are those 0114 lists for evidence uploads:
// an age check, and a report about the asset itself. No other asset is ever touched.
// An age check holds its ID only while it is open or decided within `retention.age_check_id_days`
// (P-1053; DB-06 §4: 12 months after the decision): past that the ID is the age-check part's to
// purge (age-check-ids.ts), so it no longer keeps the asset here either.

type WorkerTx = Parameters<Parameters<typeof withWorkerTx>[1]>[0];

const uuidLiteral = (ids: readonly string[]) => `{${ids.join(',')}}`;

/** Soft-deletes the evidence assets among `mediaIds` that nothing refers to; answers how many. */
export const releaseEvidenceAssets = async (
  tx: WorkerTx,
  mediaIds: readonly string[],
): Promise<number> => {
  const ids = [...new Set(mediaIds)];
  if (ids.length === 0) return 0;
  const ageCheckDays = await readAgeCheckIdDays(tx);
  const released = (await tx.execute(sql`
    UPDATE media_assets m SET status = 'deleted', deleted_at = now(), purge_after = now()
     WHERE m.id = ANY (${uuidLiteral(ids)}::uuid[])
       AND m.kind = 'evidence'
       AND NOT EXISTS (SELECT 1 FROM report_evidence re WHERE re.media_id = m.id)
       AND NOT EXISTS (SELECT 1 FROM appeal_evidence ae WHERE ae.media_id = m.id)
       AND NOT EXISTS (SELECT 1 FROM age_verification_requests av
                        WHERE av.media_id = m.id
                          AND (av.decided_at IS NULL
                               OR av.decided_at >= now() - make_interval(days => ${ageCheckDays}::int)))
       AND NOT EXISTS (SELECT 1 FROM reports rs
                        WHERE rs.subject_type = 'media' AND rs.subject_id = m.id)
    RETURNING m.id`)) as unknown as unknown[];
  return released.length;
};
