import { sql } from 'drizzle-orm';
import type { Tx } from './transactions';

// The face check's and the phone step's writes (migration 0088, TRX-263; GAP-MOD06-28). The member
// API may no longer update `liveness_sessions` or insert `verification_records`; these call the
// 0088 SECURITY DEFINER functions, which check the caller (0007 actor guard) and the member's own
// rows. Call them inside the member's transaction (`withMemberTx` with the same member id).

/** Why a 0088 function refused, from its SQLSTATE and message (migration 0088's header). */
export type VerificationWriteRefusal =
  | 'actor_mismatch'
  | 'member_context_required'
  | 'session_not_found'
  | 'result_already_recorded'
  | 'invalid_result'
  | 'kind_not_recorded'
  | 'application_not_found'
  | 'session_mismatch';

export class VerificationWriteRefused extends Error {
  override readonly name = 'VerificationWriteRefused';
  constructor(
    readonly refusal: VerificationWriteRefusal,
    options?: { cause?: unknown },
  ) {
    super(`verification write refused: ${refusal}`, options);
  }
}

const BY_CODE: Record<string, VerificationWriteRefusal> = {
  P0002: 'session_not_found',
  '55000': 'result_already_recorded',
  '22023': 'invalid_result',
  '0A000': 'kind_not_recorded',
  '23503': 'application_not_found',
  '23514': 'session_mismatch',
};

const BY_GUARD_MESSAGE: Record<string, VerificationWriteRefusal> = {
  'actor mismatch': 'actor_mismatch',
  'member context required': 'member_context_required',
};

/** The PostgreSQL error under a driver or ORM wrapper, if any. */
const pgError = (error: unknown): { code?: string; message?: string } | undefined => {
  for (let e = error, depth = 0; e && typeof e === 'object' && depth < 4; depth += 1) {
    const candidate = e as { code?: unknown; message?: unknown; cause?: unknown };
    if (typeof candidate.code === 'string' && /^[0-9A-Z]{5}$/.test(candidate.code)) {
      return { code: candidate.code, message: String(candidate.message ?? '') };
    }
    e = candidate.cause;
  }
  return undefined;
};

/** The typed refusal of a 0088 function error, or null for any other error. */
export const verificationWriteRefusal = (error: unknown): VerificationWriteRefusal | null => {
  const pg = pgError(error);
  if (!pg?.code) return null;
  if (pg.code === '42501') return BY_GUARD_MESSAGE[pg.message ?? ''] ?? null;
  return BY_CODE[pg.code] ?? null;
};

const call = async <T>(run: () => Promise<T>): Promise<T> => {
  try {
    return await run();
  } catch (error) {
    const refusal = verificationWriteRefusal(error);
    if (refusal) throw new VerificationWriteRefused(refusal, { cause: error });
    throw error;
  }
};

/** A face check result the server may record (the vendor's answer, never the client's). */
export type LivenessResult = 'pass' | 'fail' | 'review';

/**
 * Records the face check result of the member's own pending session (`record_liveness_result`),
 * with `completed_at = now()`, once. Refusals: session_not_found, result_already_recorded,
 * invalid_result, and the guard's two.
 */
export const recordLivenessResult = (
  tx: Pick<Tx, 'execute'>,
  memberId: string,
  sessionId: string,
  status: LivenessResult,
): Promise<void> =>
  call(async () => {
    await tx.execute(
      sql`SELECT record_liveness_result(${memberId}::uuid, ${sessionId}::uuid, ${status}::verification_result_t)`,
    );
  });

/**
 * Sends the member's own face check session to manual review (`request_liveness_manual_review`);
 * a repeat changes nothing. Refusals: session_not_found and the guard's two.
 */
export const requestLivenessManualReview = (
  tx: Pick<Tx, 'execute'>,
  memberId: string,
  sessionId: string,
): Promise<void> =>
  call(async () => {
    await tx.execute(
      sql`SELECT request_liveness_manual_review(${memberId}::uuid, ${sessionId}::uuid)`,
    );
  });

export interface VerificationRecordInput {
  kind: 'phone' | 'liveness' | 'manual_review';
  vendor: string;
  vendorRef: string | null;
  /** 1 when omitted, as the column's default. */
  attemptNo?: number | null;
  result: LivenessResult | 'pending';
  score?: number | null;
  applicationId: string | null;
}

/**
 * Adds one `verification_records` row of the member (`record_verification`) and answers its id.
 * Refusals: kind_not_recorded, application_not_found, session_mismatch (a liveness or
 * manual_review row that does not match the member's session), and the guard's two.
 */
export const recordVerification = (
  tx: Pick<Tx, 'execute'>,
  memberId: string,
  input: VerificationRecordInput,
): Promise<string> =>
  call(async () => {
    const [row] = await tx.execute<{ id: string }>(sql`
      SELECT record_verification(${memberId}::uuid, ${input.kind}::verification_kind_t, ${input.vendor},
                                 ${input.vendorRef}::text, ${input.attemptNo ?? null}::integer,
                                 ${input.result}::verification_result_t, ${input.score ?? null}::numeric,
                                 ${input.applicationId}::uuid)::text AS id`);
    return String(row?.id);
  });
