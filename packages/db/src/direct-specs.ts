import { sql } from 'drizzle-orm';
import { MessagingGuardError } from './messaging';
import type { Tx } from './transactions';

// Direct Specs and DM request answers (MOD-08-API-08, P-0452, TRX-264; migration 0089): typed
// wrappers of send_direct_spec(), accept_dm_request() and decline_dm_request(). A refusal is
// returned by name; the 0007 actor guard throws MessagingGuardError; anything else is thrown as
// it came. The note travels as a query parameter: callers wrap these calls so a failed query's
// message, which holds its parameters, is never logged (P-0468).

/** The PostgreSQL error code and message of a failed call, through drizzle's wrapper. */
const pgError = (error: unknown): { code: string; message: string; detail: string } | null => {
  for (let e: unknown = error; e; e = (e as { cause?: unknown }).cause) {
    const { code, message, detail } = e as { code?: unknown; message?: unknown; detail?: unknown };
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) {
      return {
        code,
        message: typeof message === 'string' ? message : '',
        detail: typeof detail === 'string' ? detail : '',
      };
    }
  }
  return null;
};

const guardOf = (error: unknown): void => {
  const pg = pgError(error);
  if (pg?.code !== '42501') return;
  if (pg.message === 'actor mismatch')
    throw new MessagingGuardError('actor_mismatch', { cause: error });
  if (pg.message === 'member context required')
    throw new MessagingGuardError('member_context_required', { cause: error });
};

export interface SendDirectSpecInput {
  /** The sender: the access token's subject, never a request value. */
  senderId: string;
  targetId: string;
  note: string;
  promptAnswerId: string | null;
  /** The API's spam score, 0 to 1 (P-0782), stored for staff; never shown to members. */
  spamScore: number | null;
  /** The score reached `dm_request.filter_min_score`: the request lands in Filtered (rule 18). */
  filtered: boolean;
  /** `direct_specs.per_week` (null: no limit). */
  weekLimit: number | null;
  /** `gold.new_account_abroad_ds_7d` (null: no limit). */
  abroadLimit: number | null;
  /** `dm_request.expiry_days`. */
  expiryDays: number;
}

export interface DirectSpecRow {
  id: string;
  conversationId: string;
  status: 'pending' | 'filtered';
  isCrossBorder: boolean;
  createdAt: Date;
  expiresAt: Date;
}

export type SendDirectSpecRefusal =
  | { refusal: 'unreachable' }
  | { refusal: 'restricted' }
  | { refusal: 'profile_paused' }
  | { refusal: 'conversation_exists' }
  | { refusal: 'week_limit'; used: number }
  | { refusal: 'abroad_limit'; used: number }
  | { refusal: 'prompt_answer_not_found' };

export type SendDirectSpecResult =
  ({ ok: true } & DirectSpecRow) | ({ ok: false } & SendDirectSpecRefusal);

const sendRefusalOf = (error: unknown): SendDirectSpecRefusal => {
  guardOf(error);
  const pg = pgError(error);
  if (pg?.code === 'P0002' && pg.message === 'unreachable') return { refusal: 'unreachable' };
  if (pg?.code === '42501' && pg.message === 'restricted') return { refusal: 'restricted' };
  // 0383 (P-1441): the sender paused their profile.
  if (pg?.code === '55000' && pg.message === 'profile paused') return { refusal: 'profile_paused' };
  // The function's own check, or the unique indexes when two sends race past it.
  if (pg?.code === '23505') return { refusal: 'conversation_exists' };
  if (pg?.code === '53400' && pg.message === 'week limit')
    return { refusal: 'week_limit', used: Number(pg.detail) || 0 };
  if (pg?.code === '53400' && pg.message === 'abroad limit')
    return { refusal: 'abroad_limit', used: Number(pg.detail) || 0 };
  if (pg?.code === '22023' && pg.message === 'prompt answer not found')
    return { refusal: 'prompt_answer_not_found' };
  throw error;
};

/** `send_direct_spec(...)` (migration 0089), POST /v1/direct-specs. */
export const sendDirectSpec = async (
  tx: Tx,
  input: SendDirectSpecInput,
): Promise<SendDirectSpecResult> => {
  try {
    const rows = await tx.transaction((savepoint) =>
      savepoint.execute<{
        o_id: string;
        o_conversation_id: string;
        o_status: 'pending' | 'filtered';
        o_is_cross_border: boolean;
        o_created_at: string | Date;
        o_expires_at: string | Date;
      }>(sql`
        SELECT * FROM send_direct_spec(${input.senderId}::uuid, ${input.targetId}::uuid,
                                       ${input.note}::text, ${input.promptAnswerId}::uuid,
                                       ${input.spamScore}::real, ${input.filtered}::boolean,
                                       ${input.weekLimit}::int, ${input.abroadLimit}::int,
                                       ${input.expiryDays}::int)`),
    );
    const row = rows[0]!;
    return {
      ok: true,
      id: row.o_id,
      conversationId: row.o_conversation_id,
      status: row.o_status,
      isCrossBorder: row.o_is_cross_border,
      createdAt: new Date(row.o_created_at),
      expiresAt: new Date(row.o_expires_at),
    };
  } catch (error) {
    return { ok: false, ...sendRefusalOf(error) };
  }
};

export type DmAnswerRefusal = 'not_found' | 'not_pending' | 'conversation_limit';

const answerRefusalOf = (error: unknown): DmAnswerRefusal => {
  guardOf(error);
  const pg = pgError(error);
  if (pg?.code === 'P0002' && pg.message === 'not found') return 'not_found';
  if (pg?.code === '55000' && pg.message === 'not pending') return 'not_pending';
  if (pg?.code === '53400' && pg.message === 'conversation limit') return 'conversation_limit';
  throw error;
};

export type DmAnswerResult =
  { ok: true; conversationId: string } | { ok: false; refusal: DmAnswerRefusal };

const answer = async (tx: Tx, query: ReturnType<typeof sql>): Promise<DmAnswerResult> => {
  try {
    const rows = await tx.transaction((savepoint) =>
      savepoint.execute<{ conversation_id: string }>(query),
    );
    return { ok: true, conversationId: rows[0]!.conversation_id };
  } catch (error) {
    return { ok: false, refusal: answerRefusalOf(error) };
  }
};

/** `accept_dm_request(...)` (migration 0089), POST /v1/requests/{id}/accept. */
export const acceptDmRequest = (
  tx: Tx,
  input: { requestId: string; memberId: string; slotLimit: number | null },
): Promise<DmAnswerResult> =>
  answer(
    tx,
    sql`SELECT accept_dm_request(${input.requestId}::uuid, ${input.memberId}::uuid,
                                 ${input.slotLimit}::int)::text AS conversation_id`,
  );

/** `decline_dm_request(...)` (migration 0089), POST /v1/requests/{id}/decline. */
export const declineDmRequest = (
  tx: Tx,
  input: { requestId: string; memberId: string },
): Promise<DmAnswerResult> =>
  answer(
    tx,
    sql`SELECT decline_dm_request(${input.requestId}::uuid, ${input.memberId}::uuid)::text AS conversation_id`,
  );
