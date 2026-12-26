import { hasAnalyticsConsent, withMemberTx, type Database, type Tx } from '@1minitman/db';
import { analyticsEvents } from '@1minitman/db/schema';
import { trialIdentityKey, type TrialIdentitySettings } from '@1minitman/billing';
import { sql } from 'drizzle-orm';
import { ProblemError } from '../../platform/errors';

// MOD-10-API-06 (P-0513; TRX-300; BL7, B11; rule 12): the Premium trial over 0129's definers. The
// web trial takes no card and converts when the member subscribes (ruling Q1); store trials are
// sold only to members `eligibility` says may have one (GAP-MOD10-07) and recorded by billing.sync.

export const TRIAL_REASONS = [
  'verification_required',
  'subscription_exists',
  'identity_unavailable',
  'trial_already_used',
  'no_trial_price',
] as const;
export type TrialReason = (typeof TRIAL_REASONS)[number];

export type MemberTrial = {
  started_at: string;
  ends_at: string;
  /** #502's MemberTrial (one component; api-coordinator, 16 Dec 2026): null until converted. */
  converted_at: string | null;
  cancelled_at: string | null;
};

export type TrialStarted = {
  trial: 'starting' | 'active';
  started_at: string;
  ends_at: string;
};

export interface TrialEligibility {
  eligible: boolean;
  trial_days: number;
  reason: TrialReason | null;
  trial: MemberTrial | null;
}

/** MOD-06's B11 asks this (plan §4.2 item 6): may the member be offered the trial? */
export interface TrialEligibilityPort {
  eligibility(memberId: string): Promise<TrialEligibility>;
}

const iso = (column: string) =>
  sql`to_char(${sql.join(
    column.split('.').map((part) => sql.identifier(part)),
    sql`.`,
  )} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

const liveTrial = async (tx: Tx, memberId: string): Promise<MemberTrial | null> => {
  const [row] = await tx.execute<MemberTrial>(sql`
    SELECT ${iso('started_at')} AS started_at, ${iso('ends_at')} AS ends_at,
           ${iso('converted_at')} AS converted_at, ${iso('cancelled_at')} AS cancelled_at
      FROM trials
     WHERE user_id = ${memberId}::uuid AND converted_at IS NULL AND ends_at > now()
     ORDER BY started_at DESC
     LIMIT 1`);
  return row ?? null;
};

/** The SQLSTATEs start_trial() raises (0129), as the contract's problems; null for any other. */
export const refusalOf = (code: string | undefined): ProblemError | null => {
  switch (code) {
    case 'MT001':
      return new ProblemError('verification_required');
    case 'MT002':
      return new ProblemError('illegal_state', { detail: 'A Premium or Gold plan is live.' });
    case 'MT003':
      return new ProblemError('trial_already_used');
    case 'MT004':
      return new ProblemError('dependency_unavailable', { detail: 'Identity not available.' });
    case 'MT005':
      return new ProblemError(
        'dependency_unavailable',
        { detail: 'No trial on the price.' },
        { expected: true },
      );
    default:
      return null;
  }
};

const codeOf = (error: unknown): string | undefined => {
  const seen = error as { code?: string; cause?: { code?: string } };
  return seen.cause?.code ?? seen.code;
};

/** The caller's own live fingerprint (0129's definer), turned into the keyed identity here. */
const identityKey = async (tx: Tx, memberId: string, settings: TrialIdentitySettings) => {
  const [row] = await tx.execute<{ fingerprint: Uint8Array | null }>(
    sql`SELECT trial_identity_fingerprint(${memberId}::uuid) AS fingerprint`,
  );
  return trialIdentityKey(row?.fingerprint ?? null, settings);
};

export const createTrials = (database: Database, settings: TrialIdentitySettings) => {
  const eligibility = (memberId: string): Promise<TrialEligibility> =>
    withMemberTx(database, memberId, async (tx) => {
      const [row] = await tx.execute<{
        eligible: boolean;
        trial_days: number;
        reason: TrialReason | null;
      }>(
        sql`SELECT eligible, trial_days, reason
              FROM trial_eligibility(${memberId}::uuid, ${await identityKey(tx, memberId, settings)}::bytea)`,
      );
      return {
        eligible: row?.eligible === true,
        trial_days: Number(row?.trial_days ?? 0),
        reason: row?.reason ?? null,
        trial: await liveTrial(tx, memberId),
      };
    });

  /** `trial.refused_duplicate` (DDR B24), written with the member's analytics consent (rule 1). */
  const recordRefusal = (memberId: string) =>
    withMemberTx(database, memberId, async (tx) => {
      if (!(await hasAnalyticsConsent(tx, memberId))) return;
      await tx.insert(analyticsEvents).values({
        occurredAt: new Date(),
        userId: memberId,
        eventName: 'trial.refused_duplicate',
        properties: {},
      });
    });

  /** The web trial: recorded now, granted by billing.sync moments later (rule 4; ruled). */
  const start = async (memberId: string): Promise<TrialStarted> => {
    try {
      return await withMemberTx(database, memberId, async (tx) => {
        const key = await identityKey(tx, memberId, settings);
        const [row] = await tx.execute<TrialStarted>(sql`
          SELECT CASE WHEN EXISTS (SELECT 1 FROM entitlement_grants g
                                    WHERE g.user_id = ${memberId}::uuid AND g.source = 'trial'
                                      AND g.source_id = s.trial_id AND g.revoked_at IS NULL)
                      THEN 'active' ELSE 'starting' END AS trial,
                 ${iso('s.started_at')} AS started_at, ${iso('s.ends_at')} AS ends_at
            FROM start_trial(${memberId}::uuid, ${key}::bytea) s`);
        return row!;
      });
    } catch (error) {
      const code = codeOf(error);
      const refusal = refusalOf(code);
      if (!refusal) throw error;
      if (code === 'MT003') await recordRefusal(memberId);
      throw refusal;
    }
  };

  const cancel = (memberId: string): Promise<MemberTrial> =>
    withMemberTx(database, memberId, async (tx) => {
      const [row] = await tx.execute<{ trial_id: string }>(sql`
        SELECT trial_id FROM cancel_trial(${memberId}::uuid)`);
      if (!row) throw new ProblemError('not_found');
      const [trial] = await tx.execute<MemberTrial>(sql`
        SELECT ${iso('started_at')} AS started_at, ${iso('ends_at')} AS ends_at,
               ${iso('converted_at')} AS converted_at, ${iso('cancelled_at')} AS cancelled_at
          FROM trials WHERE id = ${row.trial_id}::uuid`);
      return trial!;
    });

  return { eligibility, start, cancel };
};

export type Trials = ReturnType<typeof createTrials>;
