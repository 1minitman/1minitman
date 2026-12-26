import { withWorkerTx, type Database } from '@1minitman/db';
import {
  deleteObject,
  getObjectBytes,
  headObject,
  putObject,
  sha256Hex,
  type ObjectTarget,
} from '@1minitman/storage';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { MediaProviders } from '../media/ports';
import type { MediaStorage } from '../media/settings';
import { defineJob } from '../platform/job';

/*
 * `privacy_evidence.process` (P-0759; TRX-536; GAP-MOD16-58; migration 0222): a privacy request's
 * evidence file (rule 28's identity documents, A36), cleaned as `media.process` cleans member
 * evidence (`processEvidence`, P-0503). The admin API marks the row `processing` once it has
 * checked the upload in quarantine (size, type, SHA-256, signature); the API cannot reach pg-boss,
 * so the committed row is the job and the poller (media/privacy-evidence-poller.ts) sends it here
 * as `{ evidence_id }`. One attempt: read the upload from quarantine, have the transcoder clean it
 * (kind `evidence`: metadata stripped; a PDF is passed to the transcoder as member evidence PDFs
 * are, GAP-MOD04-43), store the clean copy in `originals` at the row's `storage_key`, delete the raw
 * upload, and mark the row `active`. A retry that finds the raw upload gone but the clean copy
 * stored only finishes the status change; a row no longer `processing` is left alone.
 *
 * Rejected: the transcoder port has no "refused" outcome (a failure throws, the attempt is
 * retried and the row keeps waiting, as for member evidence). The one file this job refuses is a
 * quarantine object whose SHA-256 is not the one the API checked on complete: it is not the file
 * that was verified, so it is deleted and the row turns `rejected`. Logs carry the row's id and
 * outcome, never file content, a key or a hash.
 */

export const PRIVACY_EVIDENCE_PROCESS_JOB = 'privacy_evidence.process' as const;

/** The payload (pg-boss stores it in plain text: the id only). Not in contracts: worker-internal. */
export const PrivacyEvidenceProcessJobSchema = z.object({ evidence_id: z.uuid() }).strict();
export type PrivacyEvidenceProcessJob = z.infer<typeof PrivacyEvidenceProcessJobSchema>;

/** A row the job still has to process. */
export const EVIDENCE_UNPROCESSED = sql`status = 'processing' AND deleted_at IS NULL`;

interface EvidenceRow {
  id: string;
  mime_type: string;
  storage_key: string;
  sha256: string;
}

const loadEvidence = async (database: Database, id: string): Promise<EvidenceRow | null> => {
  const [row] = await withWorkerTx(database, (tx) =>
    tx.execute<Record<string, unknown>>(sql`
      SELECT id::text AS id, mime_type, storage_key, sha256
        FROM privacy_evidence WHERE id = ${id}::uuid AND ${EVIDENCE_UNPROCESSED}`),
  );
  return (row as unknown as EvidenceRow | undefined) ?? null;
};

export type PrivacyEvidenceOutcome = 'active' | 'rejected' | 'skipped';

/** Cleans one row's upload; answers what became of the row. */
export const processPrivacyEvidence = async (
  database: Database,
  targets: { quarantine: ObjectTarget; originals: ObjectTarget },
  providers: MediaProviders,
  evidence: EvidenceRow,
  signal?: AbortSignal,
): Promise<PrivacyEvidenceOutcome> => {
  const options = signal ? { signal } : {};
  const upload = await getObjectBytes(targets.quarantine, evidence.storage_key, options);
  if (upload) {
    if (sha256Hex(upload) !== evidence.sha256) {
      await deleteObject(targets.quarantine, evidence.storage_key, options);
      const rejected = await withWorkerTx(database, (tx) =>
        tx.execute(sql`
          UPDATE privacy_evidence SET status = 'rejected', processed_at = now()
           WHERE id = ${evidence.id}::uuid AND ${EVIDENCE_UNPROCESSED}
          RETURNING id`),
      );
      return rejected.length > 0 ? 'rejected' : 'skipped';
    }
    const cleaned = await providers.transcoder.process({
      kind: 'evidence',
      mime: evidence.mime_type,
      bytes: upload,
    });
    const clean = cleaned.renditions[0];
    if (!clean) throw new Error('the transcoder made no clean copy');
    await putObject(
      targets.originals,
      evidence.storage_key,
      {
        file: new Blob([clean.bytes], { type: clean.mime }),
        sha256: sha256Hex(clean.bytes),
        contentType: clean.mime,
      },
      options,
    );
    await deleteObject(targets.quarantine, evidence.storage_key, options);
  } else if (!(await headObject(targets.originals, evidence.storage_key, options))) {
    throw new Error('the upload is in neither quarantine nor originals');
  }
  const done = await withWorkerTx(database, (tx) =>
    tx.execute(sql`
      UPDATE privacy_evidence SET status = 'active', processed_at = now()
       WHERE id = ${evidence.id}::uuid AND ${EVIDENCE_UNPROCESSED}
      RETURNING id`),
  );
  return done.length > 0 ? 'active' : 'skipped';
};

export interface PrivacyEvidenceProcessDeps {
  storage: () => MediaStorage;
  providers: () => MediaProviders;
}

export const createPrivacyEvidenceProcess = (deps: PrivacyEvidenceProcessDeps) =>
  defineJob({
    name: PRIVACY_EVIDENCE_PROCESS_JOB,
    payload: PrivacyEvidenceProcessJobSchema,
    async handle({ evidence_id: evidenceId }, { database, logger, signal }) {
      const evidence = await loadEvidence(database, evidenceId);
      if (!evidence) return;
      const storage = deps.storage();
      if (!storage.ok)
        throw new Error(`media storage is not configured: ${storage.missing.join(', ')}`);
      const outcome = await processPrivacyEvidence(
        database,
        // P-1055 (TRX-831): with the evidence token when one is set.
        storage.evidence ?? storage.targets,
        deps.providers(),
        evidence,
        signal,
      );
      logger.info('privacy evidence processed', { evidence_id: evidence.id, outcome });
    },
  });
