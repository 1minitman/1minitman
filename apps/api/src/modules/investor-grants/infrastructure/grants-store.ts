import { allowIdle, enqueueNotification, vendorIdleMs, type Database } from '@1minitman/db';
import type { AdminInvestorGrant, AppLocale, Environment } from '@1minitman/contracts';
import { TEMPLATE_COPY } from '@1minitman/i18n';
import { sql } from 'drizzle-orm';
import type { FieldCipher } from '../../../platform/crypto';
import { ProblemError } from '../../../platform/errors';
import type { ObjectStorage } from '../../../platform/storage/port';
import { withAuditedAdminTx, type AuditContext } from '../../admin-access';
import { addressHash, newToken, tokenHash } from '../../newsletter';

// Investor document grants (MOD-15-API-06 grants, P-0871; TRX-646; MOD-15 rule 17; [WEB §5.5]
// item 4; rulings of api-coordinator, 24 Dec 2026). Staff grant on the admin API's login, which
// holds `investor_document_grants`; the grant and its W09 are written in one audited transaction,
// the recipient's address sealed for the outbox and kept on the grant only as its hash, the link's
// token mailed sealed and stored only hashed. The recipient opens the file on the member and
// public API's login through migration 0291's `open_investor_grant()`, which counts each open.

/** The column W09's recipient is sealed for, per grant (`recipient_ref_id`). */
export const RECIPIENT_COLUMN = 'notifications.recipient_enc';
/** W09's link token (deep link `/investors/documents/open?token=:token`, migration 0291). */
export const TOKEN_COLUMN = 'notifications.params.token_enc';
/** How long a document download URL lasts, as a CV's. */
export const DOCUMENT_URL_SECONDS = 120;

export interface GrantsStore {
  /** Null when the document does not exist. */
  list(documentId: string): Promise<AdminInvestorGrant[] | null>;
  create(
    context: AuditContext,
    documentId: string,
    input: { recipientEmail: string; contactSubmissionId?: string },
  ): Promise<AdminInvestorGrant>;
  revoke(
    context: AuditContext,
    documentId: string,
    grantId: string,
    reason: string,
  ): Promise<AdminInvestorGrant>;
}

export interface OpenStore {
  /** A signed download of the granted file; 404 or 410 problems for a link it cannot open. */
  open(token: string): Promise<{ url: string; expiresAt: Date }>;
}

const utf8 = (text: string) => new TextEncoder().encode(text);
const bytes = (value: Uint8Array) => Buffer.from(value);
const ROW = sql`g.id::text AS id, g.document_id::text AS document_id,
  g.contact_submission_id::text AS contact_submission_id, s.reference AS contact_reference,
  g.approved_by::text AS approved_by,
  to_char(g.link_expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS link_expires_at,
  g.open_count,
  to_char(g.opened_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS opened_at,
  to_char(g.last_opened_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS last_opened_at,
  to_char(g.revoked_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS revoked_at, g.revoked_by::text AS revoked_by,
  to_char(g.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at`;

/**
 * W09's copy is a placeholder until the owner's text (GAP-MOD15-15): production grants nothing
 * while it is, as the recipient would get words nobody approved.
 */
export const grantsOpen = (appEnv: Environment) =>
  !(appEnv === 'production' && TEMPLATE_COPY.W09?.source === 'placeholder');

export const postgresGrantsStore = (deps: {
  database: Database;
  cipher: FieldCipher | null;
  appEnv: Environment;
}): GrantsStore => {
  const { database } = deps;
  const one = async (
    tx: Parameters<Parameters<Database['db']['transaction']>[0]>[0],
    id: string,
  ) => {
    const [row] = (await tx.execute(sql`
      SELECT ${ROW} FROM investor_document_grants g
        LEFT JOIN contact_submissions s ON s.id = g.contact_submission_id
       WHERE g.id = ${id}::uuid`)) as unknown as AdminInvestorGrant[];
    return { ...row!, open_count: Number(row!.open_count) };
  };
  return {
    async list(documentId) {
      const [document] = (await database.db.execute(sql`
        SELECT 1 AS found FROM investor_documents WHERE id = ${documentId}::uuid`)) as unknown as {
        found: number;
      }[];
      if (!document) return null;
      const rows = (await database.db.execute(sql`
        SELECT ${ROW} FROM investor_document_grants g
          LEFT JOIN contact_submissions s ON s.id = g.contact_submission_id
         WHERE g.document_id = ${documentId}::uuid
         ORDER BY g.created_at DESC, g.id DESC LIMIT 200`)) as unknown as AdminInvestorGrant[];
      return rows.map((row) => ({ ...row, open_count: Number(row.open_count) }));
    },

    async create(context, documentId, input) {
      if (!grantsOpen(deps.appEnv)) {
        throw new ProblemError(
          'dependency_unavailable',
          {
            detail: 'W09 has placeholder copy; grants wait for the owner’s text (GAP-MOD15-15).',
          },
          { expected: true },
        );
      }
      const cipher = deps.cipher;
      // Without a field key nothing could be sealed or sent: nothing is granted.
      if (!cipher) throw new ProblemError('dependency_unavailable');
      const email = input.recipientEmail.trim().toLowerCase();
      return withAuditedAdminTx(database, context, async (tx, audit) => {
        const [document] = (await tx.execute(sql`
          SELECT d.visibility, d.status::text AS status, d.live_revision_id IS NOT NULL AS live,
                 m.status AS file_status,
                 m.archived_at IS NOT NULL OR (m.expires_at IS NOT NULL AND m.expires_at <= now())
                   AS file_withdrawn
            FROM investor_documents d LEFT JOIN media_library m ON m.id = d.file_id
           WHERE d.id = ${documentId}::uuid FOR UPDATE OF d`)) as unknown as {
          visibility: string;
          status: string;
          live: boolean;
          file_status: string | null;
          file_withdrawn: boolean | null;
        }[];
        if (!document) throw new ProblemError('not_found');
        const live =
          document.status !== 'archived' && (document.status === 'published' || document.live);
        // P-1054 (TRX-830, M10): nor is a file that is archived or past its licence or consent.
        if (
          document.visibility !== 'gated' ||
          !live ||
          document.file_status !== 'ready' ||
          document.file_withdrawn === true
        ) {
          throw new ProblemError('illegal_state', {
            detail:
              'Only a live, on-request (gated) document with a ready, current file is granted (MOD-15 rule 17).',
          });
        }
        let locale: AppLocale = 'en';
        if (input.contactSubmissionId) {
          const [submission] = (await tx.execute(sql`
            SELECT locale::text AS locale FROM contact_submissions
             WHERE id = ${input.contactSubmissionId}::uuid`)) as unknown as {
            locale: AppLocale;
          }[];
          if (!submission) {
            throw new ProblemError('validation', {
              errors: [
                {
                  path: 'contact_submission_id',
                  code: 'invalid_format',
                  message: 'No such enquiry',
                },
              ],
            });
          }
          locale = submission.locale;
        }
        const token = newToken();
        const [made] = (await tx.execute(sql`
          INSERT INTO investor_document_grants
            (document_id, contact_submission_id, recipient_email_hash, approved_by,
             link_expires_at, token_hash)
          VALUES (${documentId}::uuid, ${input.contactSubmissionId ?? null}::uuid,
                  ${bytes(addressHash(email))}::sha256_hash, ${context.actorKind === 'admin' ? context.adminId : null}::uuid,
                  now() + make_interval(days => config_int('investors.grant_link_days', 7)),
                  ${bytes(tokenHash(token))}::sha256_hash)
          RETURNING id::text AS id`)) as unknown as { id: string }[];
        const id = made!.id;
        // P-1390: the two seals below may each call KMS (a new data key) inside this transaction.
        await allowIdle(tx, vendorIdleMs('vendors.aws.timeout_ms', 2), 'address and token seals');
        await enqueueNotification(tx, {
          templateCode: 'W09',
          recipient: {
            kind: 'investor_contact',
            channel: 'email',
            // Sealed for the row's `recipient_ref_id` (the grant), as delivery opens it.
            addressEncrypted: await cipher.encrypt(RECIPIENT_COLUMN, id, utf8(email)),
            addressHash: addressHash(email),
            sourceId: id,
          },
          locale,
          params: {
            token_enc: Buffer.from(await cipher.encrypt(TOKEN_COLUMN, id, utf8(token))).toString(
              'base64',
            ),
          },
          dedupeKey: `investor_grant:${id}`,
        });
        const grant = await one(tx, id);
        await audit({
          action: 'cms.investor_document.grant',
          targetType: 'investor_document_grants',
          targetId: id,
          after: {
            document_id: documentId,
            contact_submission_id: grant.contact_submission_id,
            link_expires_at: grant.link_expires_at,
          },
          plain: ['document_id', 'contact_submission_id', 'link_expires_at'],
        });
        return grant;
      });
    },

    async revoke(context, documentId, grantId, reason) {
      return withAuditedAdminTx(database, context, async (tx, audit) => {
        const [found] = (await tx.execute(sql`
          SELECT revoked_at IS NOT NULL AS revoked FROM investor_document_grants
           WHERE id = ${grantId}::uuid AND document_id = ${documentId}::uuid
           FOR UPDATE`)) as unknown as { revoked: boolean }[];
        if (!found) throw new ProblemError('not_found');
        if (found.revoked) {
          throw new ProblemError('illegal_state', { detail: 'The grant is already revoked.' });
        }
        await tx.execute(sql`
          UPDATE investor_document_grants
             SET revoked_at = now(), revoke_reason = ${reason},
                 revoked_by = ${context.actorKind === 'admin' ? context.adminId : null}::uuid
           WHERE id = ${grantId}::uuid`);
        await audit({
          action: 'cms.investor_document.grant_revoke',
          targetType: 'investor_document_grants',
          targetId: grantId,
          before: { revoked: false },
          after: { revoked: true },
          plain: ['revoked'],
        });
        return one(tx, grantId);
      });
    },
  };
};

const EXTENSIONS: Record<string, string> = {
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
};

export const postgresOpenStore = (
  database: Database,
  storage: Pick<ObjectStorage, 'presignDownload'> | null,
): OpenStore => ({
  async open(token) {
    if (!storage) throw new ProblemError('dependency_unavailable');
    const [row] = (await database.db.execute(sql`
      SELECT outcome, storage_key, mime_type, file_name
        FROM open_investor_grant(${bytes(tokenHash(token))}::sha256_hash)`)) as unknown as {
      outcome: 'opened' | 'not_found' | 'expired';
      storage_key: string | null;
      mime_type: string | null;
      file_name: string | null;
    }[];
    if (row!.outcome === 'not_found') {
      throw new ProblemError('not_found', { detail: 'token_invalid' });
    }
    if (row!.outcome === 'expired') {
      throw new ProblemError('expired', { detail: 'token_expired' });
    }
    const type = row!.mime_type ?? 'application/octet-stream';
    const extension = EXTENSIONS[type] ?? 'bin';
    const download = storage.presignDownload(
      { bucket: 'quarantine', key: row!.storage_key! },
      {
        expiresInSeconds: DOCUMENT_URL_SECONDS,
        responseContentType: type,
        responseContentDisposition: `attachment; filename="${row!.file_name}.${extension}"`,
      },
    );
    return { url: download.url, expiresAt: download.expiresAt };
  },
});
