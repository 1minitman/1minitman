import { allowIdle, enqueueNotification, type Database } from '@1minitman/db';
import type { AppLocale } from '@1minitman/contracts';
import { sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { FIELD_CIPHER_IDLE_MS, type FieldCipher } from '../../../platform/crypto';
import { ProblemError } from '../../../platform/errors';
import type { Logger } from '../../../platform/logger';

// `POST /public/v1/careers/{id}/apply` behind the route (MOD-15-API-09 part a, P-0859; TRX-633;
// MOD-15 rule 20). The member and public API login holds nothing on `careers_jobs` or
// `job_applications` (0155): migration 0260's `submit_job_application()` checks the job, the
// 30-day rule and the CV, writes the application and attaches its CV in one call. In the same
// transaction the applicant's receipt (W06) and the hiring inbox's notice (W07) are queued, each
// address sealed for `notifications.recipient_enc` and hashed; nothing is queued for an
// application that was refused. No field key: the application is refused (503), as nothing could
// tell the applicant it arrived.

export const RECIPIENT_COLUMN = 'notifications.recipient_enc';
/** The column the applicant's name in the hiring notice is sealed for (`params.name_enc`). */
export const NAME_PARAM_COLUMN = 'notifications.params.name_enc';

export interface ApplicationInput {
  jobId: string;
  fullName: string;
  email: string;
  phone?: string;
  currentLocation?: string;
  cvUploadId: string;
  links?: string[];
  coverNote?: string;
  rightToWork?: string;
  heardFrom?: string;
  consentFutureRoles: boolean;
  locale: AppLocale;
}

export interface ApplyStore {
  /** The application's `J-n` reference; throws the route's problems for a refusal. */
  apply(input: ApplicationInput, logger: Pick<Logger, 'warn'>): Promise<{ reference: string }>;
}

/** SHA-256 of the trimmed, lower-cased address (`recipient_hash`, 32 bytes). */
export const addressDigest = (email: string) =>
  new Uint8Array(createHash('sha256').update(email.trim().toLowerCase(), 'utf8').digest());

const utf8 = (text: string) => new TextEncoder().encode(text);

const isInvalid = (error: unknown) => {
  const code =
    (error as { code?: string }).code ?? (error as { cause?: { code?: string } }).cause?.code;
  return code === '22023' || code === '23514' || code === '22P02' || code === '22001';
};

export const postgresApplyStore = (database: Database, cipher: FieldCipher | null): ApplyStore => ({
  async apply(input) {
    if (!cipher) throw new ProblemError('dependency_unavailable');
    const email = input.email.trim().toLowerCase();
    try {
      return await database.db.transaction(async (tx) => {
        await allowIdle(tx, FIELD_CIPHER_IDLE_MS, 'field encryption (KMS data key)');
        const [made] = (await tx.execute(sql`SELECT uuid_v7()::text AS id`)) as unknown as {
          id: string;
        }[];
        const id = made!.id;
        const body = {
          full_name: input.fullName,
          email,
          locale: input.locale,
          consent_future_roles: input.consentFutureRoles,
          ...(input.phone ? { phone: input.phone } : {}),
          ...(input.currentLocation ? { current_location: input.currentLocation } : {}),
          ...(input.links ? { links: input.links } : {}),
          ...(input.coverNote ? { cover_note: input.coverNote } : {}),
          ...(input.rightToWork ? { right_to_work: input.rightToWork } : {}),
          ...(input.heardFrom ? { heard_from: input.heardFrom } : {}),
        };
        const [result] = (await tx.execute(sql`
          SELECT outcome, reference, notify_email, role FROM submit_job_application(
            ${id}::uuid, ${input.jobId}::uuid, ${JSON.stringify(body)}::text::jsonb,
            ${input.cvUploadId}::uuid)`)) as unknown as {
          outcome: 'submitted' | 'job_closed' | 'duplicate_recent' | 'upload_not_clean';
          reference: string | null;
          notify_email: string | null;
          role: string | null;
        }[];
        switch (result!.outcome) {
          case 'job_closed':
            throw new ProblemError('expired', { detail: 'job_closed' });
          case 'duplicate_recent':
            throw new ProblemError('duplicate', { detail: 'duplicate_recent' });
          case 'upload_not_clean':
            throw new ProblemError('media_not_ready', { detail: 'upload_not_clean' });
          case 'submitted':
            break;
        }
        const reference = result!.reference!;
        await enqueueNotification(tx, {
          templateCode: 'W06',
          recipient: {
            kind: 'applicant',
            channel: 'email',
            addressEncrypted: await cipher.encrypt(RECIPIENT_COLUMN, id, utf8(email)),
            addressHash: addressDigest(email),
            sourceId: id,
          },
          locale: input.locale,
          params: { reference, role: result!.role ?? '' },
          dedupeKey: `application_ack:${id}`,
        });
        if (result!.notify_email) {
          const inbox = result!.notify_email.trim().toLowerCase();
          await enqueueNotification(tx, {
            templateCode: 'W07',
            recipient: {
              kind: 'contact',
              channel: 'email',
              // Sealed for the row's `recipient_ref_id` (the application), as delivery opens it.
              addressEncrypted: await cipher.encrypt(RECIPIENT_COLUMN, id, utf8(inbox)),
              addressHash: addressDigest(inbox),
              sourceId: id,
            },
            locale: 'en',
            // The applicant's name is personal data: sealed as `name_enc` (GAP-MOD11-13).
            params: {
              reference,
              role: result!.role ?? '',
              name_enc: Buffer.from(
                await cipher.encrypt(NAME_PARAM_COLUMN, id, utf8(input.fullName)),
              ).toString('base64'),
            },
            dedupeKey: `application_hiring_notice:${id}`,
          });
        }
        return { reference };
      });
    } catch (error) {
      if (error instanceof ProblemError) throw error;
      if (isInvalid(error)) {
        throw new ProblemError('validation', {
          errors: [{ path: 'body', code: 'invalid_format', message: 'Not a valid application' }],
        });
      }
      throw error;
    }
  },
});
