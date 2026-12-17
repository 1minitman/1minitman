import type { AppLocale, ContactKind, WebSafetyCategory } from '@1minitman/contracts';
import type { Tx } from '@1minitman/db';
import { createHash } from 'node:crypto';
import type { FieldCipher } from '../../../platform/crypto';
import { ProblemError } from '../../../platform/errors';
import type { Logger } from '../../../platform/logger';
import {
  checkUploadList,
  planRouting,
  planUploads,
  type ContactForm,
  type ContactLimits,
  type UploadRow,
} from '../domain/rules';

// A website contact submission or safety report (MOD-14-API-07, P-0565; TRX-350; MOD-14 plan
// rules 15–22; rulings of api-coordinator, 15 Dec 2026), in one transaction: the row first (the
// source of truth), then its uploads, its routing through the two ports, and its acknowledgement
// through the outbox. Only ids are ever logged: never a name, address, message or detail.

/** The column the extra fields are sealed for, per row. */
export const PAYLOAD_COLUMN = 'contact_submissions.payload_enc';
/** The column an outbox address is sealed for, per source row. */
export const RECIPIENT_COLUMN = 'notifications.recipient_enc';
/** `routed_to` of a safety report sent over `public.forms`: stored, held for staff, not routed. */
export const HELD_RATE_LIMIT = 'held_rate_limit';

/** Opens a support ticket for a stored row (MOD-14's ticket desk; GAP-MOD14-31). */
export interface ContactTicketOpener {
  open(
    tx: Tx,
    input: { submissionId: string; kind: ContactKind | 'safety'; channel: 'web_form' | 'safety' },
  ): Promise<{ ticketId: string } | null>;
}

/** Opens a safety case for an urgent report, and alerts staff (MOD-09's port; GAP-MOD14-31, -35). */
export interface SafetyCaseOpener {
  open(
    tx: Tx,
    input: { submissionId: string; urgent: boolean },
  ): Promise<{ caseRef: string } | null>;
}

export interface NewSubmission {
  id: string;
  kind: ContactKind | 'safety';
  topic: string | null;
  name: string | null;
  email: string | null;
  message: string;
  payloadEnc: Uint8Array | null;
  sourcePage: string | null;
  locale: AppLocale;
  safetyCategory: WebSafetyCategory | null;
  ipPrefix: string | null;
  retentionMonths: number;
}

/** The statements of one submission, inside its transaction. */
export interface SubmissionTx {
  /** The transaction itself, for the routing ports. */
  readonly tx: Tx;
  newId(): Promise<string>;
  /** Writes the row; the trigger sets `reference` and, for a report, `priority` and `sla_due_at`. */
  insert(row: NewSubmission): Promise<{ reference: string; priority: 'normal' | 'urgent' }>;
  /** The listed uploads, locked for this transaction. */
  lockUploads(ids: readonly string[]): Promise<UploadRow[]>;
  attachUploads(
    submissionId: string,
    attach: readonly string[],
    record: readonly string[],
  ): Promise<void>;
  /** `routed_to = 'held_rate_limit'`; the row stays `new` for staff. */
  hold(submissionId: string): Promise<void>;
  /** `routed_to`, `status = 'routed'` and the ticket, when one was opened. */
  route(submissionId: string, outcome: { routedTo: string; ticketId?: string }): Promise<void>;
  queueAck(input: {
    templateCode: 'W04' | 'W05';
    submissionId: string;
    addressEncrypted: Uint8Array;
    addressHash: Uint8Array;
    locale: AppLocale;
    reference: string;
  }): Promise<void>;
}

export interface ContactStore {
  transaction<T>(fn: (tx: SubmissionTx) => Promise<T>): Promise<T>;
}

export interface ContactDeps {
  store: ContactStore;
  /** Null without a field key: extra fields are refused (503) and no acknowledgement is sent. */
  cipher: FieldCipher | null;
  tickets: ContactTicketOpener;
  cases: SafetyCaseOpener;
  limits: () => Promise<ContactLimits>;
}

export interface SubmissionInput {
  form: ContactForm;
  kind: ContactKind | 'safety';
  topic?: string;
  name?: string;
  email?: string;
  message: string;
  /** Sealed into `payload_enc`; absent or empty, nothing is sealed. */
  extra?: Record<string, unknown>;
  uploadIds: readonly string[];
  locale: AppLocale;
  sourcePage?: string;
  safetyCategory?: WebSafetyCategory;
  ipPrefix: string | null;
  /** Sent over `public.forms` on a form that flags instead of refusing. */
  held: boolean;
}

const utf8 = (text: string) => new TextEncoder().encode(text);

/** SHA-256 of the trimmed, lower-cased address (`recipient_hash`, 32 bytes). */
export const addressDigest = (email: string) =>
  new Uint8Array(createHash('sha256').update(email.trim().toLowerCase(), 'utf8').digest());

const hasFields = (extra: Record<string, unknown> | undefined): extra is Record<string, unknown> =>
  extra !== undefined && Object.keys(extra).length > 0;

export const submit = async (
  deps: ContactDeps,
  input: SubmissionInput,
  logger: Pick<Logger, 'warn'>,
): Promise<{ reference: string; submissionId: string }> => {
  const extra = hasFields(input.extra) ? input.extra : undefined;
  if (extra && !deps.cipher) throw new ProblemError('dependency_unavailable');
  const limits = await deps.limits();
  checkUploadList(input.form, input.uploadIds, limits);
  return deps.store.transaction(async (tx) => {
    const id = await tx.newId();
    const payloadEnc =
      extra && deps.cipher
        ? await deps.cipher.encrypt(PAYLOAD_COLUMN, id, utf8(JSON.stringify(extra)))
        : null;
    const { reference, priority } = await tx.insert({
      id,
      kind: input.kind,
      topic: input.topic ?? null,
      name: input.name ?? null,
      email: input.email ?? null,
      message: input.message,
      payloadEnc,
      sourcePage: input.sourcePage ?? null,
      locale: input.locale,
      safetyCategory: input.safetyCategory ?? null,
      ipPrefix: input.ipPrefix,
      retentionMonths: limits.retentionMonths,
    });
    if (input.uploadIds.length > 0) {
      const plan = planUploads(input.form, input.uploadIds, await tx.lockUploads(input.uploadIds));
      await tx.attachUploads(id, plan.attach, plan.record);
    }

    const plan = planRouting({
      form: input.form,
      kind: input.kind,
      hasEmail: input.email !== undefined,
      urgent: priority === 'urgent',
      held: input.held,
    });
    if (input.held) {
      await tx.hold(id);
      // No metrics counter exists in the API yet: the warning is the count (ids only).
      logger.warn('safety report held: over public.forms', {
        submission_id: id,
        reason: HELD_RATE_LIMIT,
      });
    }
    const ticket = plan.ticket
      ? await deps.tickets.open(tx.tx, { submissionId: id, kind: input.kind, channel: plan.ticket })
      : null;
    const safetyCase = plan.safetyCase
      ? await deps.cases.open(tx.tx, { submissionId: id, urgent: true })
      : null;
    if (safetyCase || ticket) {
      await tx.route(id, {
        routedTo: safetyCase ? 'safety_case' : 'support',
        ...(ticket ? { ticketId: ticket.ticketId } : {}),
      });
    }

    if (plan.ack && input.email !== undefined) {
      await acknowledge(deps.cipher, tx, logger, {
        templateCode: plan.ack,
        submissionId: id,
        email: input.email,
        locale: input.locale,
        reference,
      });
    }
    return { reference, submissionId: id };
  });
};

/**
 * Queues W04 or W05 to the address given, sealed for the submission (`recipient_ref_id`). Without
 * a usable field key the e-mail is skipped and logged; the submission still stands.
 */
const acknowledge = async (
  cipher: FieldCipher | null,
  tx: SubmissionTx,
  logger: Pick<Logger, 'warn'>,
  input: {
    templateCode: 'W04' | 'W05';
    submissionId: string;
    email: string;
    locale: AppLocale;
    reference: string;
  },
) => {
  let addressEncrypted: Uint8Array;
  try {
    if (!cipher) throw new Error('no field key');
    addressEncrypted = await cipher.encrypt(
      RECIPIENT_COLUMN,
      input.submissionId,
      utf8(input.email.trim().toLowerCase()),
    );
  } catch {
    logger.warn('contact acknowledgement not queued: no field key', {
      submission_id: input.submissionId,
    });
    return;
  }
  await tx.queueAck({
    templateCode: input.templateCode,
    submissionId: input.submissionId,
    addressEncrypted,
    addressHash: addressDigest(input.email),
    locale: input.locale,
    reference: input.reference,
  });
};
