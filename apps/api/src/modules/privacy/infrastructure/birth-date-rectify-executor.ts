import type { Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { ProblemError, type ProblemDetails } from '../../../platform/errors';
import type { ApprovalExecutor, ApprovalRegistry } from '../../admin-access';
import { adultAtLock, lockBirthDate, rectifyBirthDate } from '../../member-administration';

// Birth-date rectification (MOD-16 plan rule 28 and §5; P-0757; TRX-534; migration 0221;
// 1MM-DB-06 §6: "Birth date is locked … and is changed only from a privacy request with evidence
// and approval"; coordinator rulings of 21 Dec 2026). An approval request under `privacy.rectify`
// against a privacy request of kind `rectify` for the field `birth_date`. Checked when asked and
// again when approved, under locks on the request and the profile:
//   * the request is live, names a member, and (rule 22) one not made in the app has the
//     requester's identity recorded;
//   * it carries evidence (`evidence_media_ids`; uploading it is GAP-MOD16-58) (ruling B);
//   * no legal hold, live or waiting for approval, covers the member (ruling C);
//   * no age check of the member is open: that case owns their age (ruling D);
//   * the new date differs, is after 1900-01-01 and not in the future, and makes the member at
//     least 18 on the day the birth date was locked; otherwise 409 `minor_at_sign_up`, and the
//     officer uses the age-check or ban path, which has its own approval: no ban from here
//     (ruling D).
// The edit is MOD-05's (`rectifyBirthDate`, plan rule 28); `PATCH /members/{id}` still refuses a
// birth date (MOD-05 rule 8). Executing also completes the request. Both dates stay masked in the
// audit rows; nothing is logged.

export const BIRTH_DATE_RECTIFY_ACTION = 'privacy.request.birth_date_rectify';
export const RECTIFY_PERMISSION = 'privacy.rectify';
const TARGET = 'privacy_requests';
const FIELD = 'birth_date';

const change = z.object({ birth_date: z.iso.date() }).strict();
export type BirthDateRectifyChange = z.infer<typeof change>;

type Refusal = { code: 'not_found' | 'illegal_state' | 'minor_at_sign_up'; detail: string };

interface LockedRequest {
  public_ref: string;
  kind: string;
  field: string | null;
  status: string;
  source: string;
  user_id: string | null;
  identity_verified_at: unknown;
  evidence: number;
}

const lockRequest = async (tx: Tx, id: string): Promise<LockedRequest | null> => {
  const [row] = (await tx.execute(sql`
    SELECT public_ref, kind::text AS kind, field, status, source, user_id::text AS user_id,
           identity_verified_at, cardinality(evidence_media_ids) AS evidence
      FROM privacy_requests WHERE id = ${id}::uuid FOR UPDATE`)) as unknown as LockedRequest[];
  return row ? { ...row, evidence: Number(row.evidence) } : null;
};

/** The first rule the request breaks, or null; locks the request and the profile. */
const refusalOf = async (tx: Tx, requestId: string, next: string): Promise<Refusal | null> => {
  const request = await lockRequest(tx, requestId);
  if (!request) return { code: 'not_found', detail: 'There is no such privacy request.' };
  if (request.kind !== 'rectify' || request.field !== FIELD) {
    return { code: 'illegal_state', detail: 'Only a rectify request for the birth date.' };
  }
  if (request.status !== 'open' && request.status !== 'in_progress') {
    return { code: 'illegal_state', detail: 'This request is closed.' };
  }
  const member = request.user_id;
  if (member === null) {
    return { code: 'illegal_state', detail: 'The request names no member account.' };
  }
  // Rule 22: a request not made in the app needs the requester's identity first.
  if (request.source !== 'app' && request.identity_verified_at === null) {
    return { code: 'illegal_state', detail: 'Record the requester’s identity first.' };
  }
  if (request.evidence < 1) {
    return { code: 'illegal_state', detail: 'Attach the evidence to the request first.' };
  }
  const current = await lockBirthDate(tx, member);
  if (current === null) return { code: 'illegal_state', detail: 'The member has no profile.' };
  const [state] = (await tx.execute(sql`
    SELECT has_legal_hold('user', ${member}::uuid) AS held,
           EXISTS (SELECT 1 FROM age_verification_requests a
                    WHERE a.user_id = ${member}::uuid AND a.status = 'open') AS age_check,
           ${next}::date > DATE '1900-01-01'
             AND ${next}::date <= (now() AT TIME ZONE 'UTC')::date AS plausible
  `)) as unknown as { held: boolean; age_check: boolean; plausible: boolean }[];
  if (state!.held) {
    return { code: 'illegal_state', detail: 'A legal hold covers this member.' };
  }
  if (state!.age_check) {
    return { code: 'illegal_state', detail: 'An age check of this member is open.' };
  }
  if (next === current) {
    return { code: 'illegal_state', detail: 'The birth date is already this date.' };
  }
  if (!state!.plausible) {
    return { code: 'illegal_state', detail: 'The date must be after 1900 and not in the future.' };
  }
  if (!(await adultAtLock(tx, member, next))) {
    return {
      code: 'minor_at_sign_up',
      detail: 'This date makes the member under 18 when they signed up: use the age check.',
    };
  }
  return null;
};

export const createBirthDateRectifyExecutor = (): ApprovalExecutor<BirthDateRectifyChange> => ({
  action: BIRTH_DATE_RECTIFY_ACTION,
  permissionKey: RECTIFY_PERMISSION,
  targetType: TARGET,
  parse: (value) => change.safeParse(value).data ?? null,

  // The touched field is the profile's birth date: a change to it in between refuses approval
  // (rule 34). The request's own progress (open → in progress) does not.
  async current(tx, targetId) {
    if (!targetId) return null;
    const request = await lockRequest(tx, targetId);
    if (!request?.user_id) return null;
    const birthDate = await lockBirthDate(tx, request.user_id);
    return birthDate === null ? null : { birth_date: birthDate };
  },

  async check(tx, targetId, next) {
    if (!targetId) return { code: 'not_found' };
    const refused = await refusalOf(tx, targetId, next.birth_date);
    return refused ? { code: refused.code, details: { detail: refused.detail } } : null;
  },

  // The new date is personal data: only a holder of `privacy.rectify`, who may decide, sees it in
  // the request. Both dates stay out of `plain`, so the audit rows show `[masked]`.
  maskFor: (reader) => (reader.has(RECTIFY_PERMISSION) ? [] : ['birth_date']),

  async execute(tx, { approvalId, targetId, change: next, requestedBy }) {
    if (!targetId) throw new Error('a rectification needs its privacy request');
    const refused = await refusalOf(tx, targetId, next.birth_date);
    if (refused) {
      throw new ProblemError(refused.code, { detail: refused.detail } as ProblemDetails);
    }
    const request = (await lockRequest(tx, targetId))!;
    const before = await lockBirthDate(tx, request.user_id!);
    if (!(await rectifyBirthDate(tx, request.user_id!, next.birth_date))) {
      throw new Error(`the profile of request ${targetId} is gone`);
    }
    await tx.execute(sql`
      UPDATE privacy_requests
         SET status = 'completed', completed_at = now(), handled_by = ${requestedBy}::uuid,
             notes = concat_ws(E'\\n', notes, ${`Birth date rectified under approval ${approvalId}.`}::text)
       WHERE id = ${targetId}::uuid`);
    return {
      before: { status: request.status, birth_date: before },
      after: {
        status: 'completed',
        birth_date: next.birth_date,
        public_ref: request.public_ref,
        field: FIELD,
      },
      plain: ['status', 'public_ref', 'field'],
    };
  },
});

/** Registers the executor with the MOD-01 engine; called once at start-up. */
export const registerBirthDateRectifyExecutor = (registry: ApprovalRegistry): void => {
  registry.register(createBirthDateRectifyExecutor());
};
