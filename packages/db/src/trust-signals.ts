import { sql } from 'drizzle-orm';
import type { Tx } from './transactions';

// MOD-09-API-02 (P-0482; MOD-09 rule 33; TRX-275; GAP-MOD09-28): the trust-signal writer.
// `trust_signals` [SQL] holds the inputs of the internal trust score; it is never shown to members,
// so the member API may only insert (roles.sql takes back its SELECT, UPDATE and DELETE). The
// weight is never a caller's value: it is read from `remote_config.trust.signal_weights` in the
// same statement. The API (reports, MOD-09-API-04), the events module (EV6) and the worker
// (carrier results) share this function.

/** `trust_signals.signal` CHECK [SQL], in its order. */
export const TRUST_SIGNAL_KINDS = [
  'no_show',
  'didnt_feel_right',
  'money_report',
  'scam_report',
  'carrier_clear',
  'sim_swap',
  'verified',
  'long_tenure',
  'blocked_by_many',
  // P-1467 (migration 0384): a new face check's face is like a banned account's kept face.
  'banned_face_match',
] as const;

export type TrustSignalKind = (typeof TRUST_SIGNAL_KINDS)[number];

export interface TrustSignalInput {
  userId: string;
  signal: TrustSignalKind;
  /** The row the signal comes from (a report, a meetup feedback, a carrier check), when there is one. */
  sourceRef?: string | null;
}

/** `trust.signal_weights` has no numeric weight for the signal: nothing is written. */
export class TrustSignalWeightMissing extends Error {
  constructor(readonly signal: TrustSignalKind) {
    super(`trust.signal_weights has no weight for ${signal}`);
    this.name = 'TrustSignalWeightMissing';
  }
}

/**
 * Writes one trust signal for the member with the configured weight, in the caller's
 * transaction. Returns nothing: the member API cannot read the table back (rule 33).
 */
export const recordTrustSignal = async (tx: Tx, input: TrustSignalInput): Promise<void> => {
  const rows = await tx.execute<{ written: number }>(sql`
    WITH weight AS (
      SELECT (value -> ${input.signal})::text::real AS w
        FROM remote_config
       WHERE key = 'trust.signal_weights' AND jsonb_typeof(value -> ${input.signal}) = 'number'
    ), written AS (
      INSERT INTO trust_signals (user_id, signal, weight, source_ref)
      SELECT ${input.userId}::uuid, ${input.signal}, w, ${input.sourceRef ?? null}::uuid FROM weight
      RETURNING 1
    )
    SELECT count(*)::int AS written FROM written`);
  if ((rows[0]?.written ?? 0) !== 1) throw new TrustSignalWeightMissing(input.signal);
};
