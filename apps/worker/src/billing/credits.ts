import type postgres from 'postgres';

// P-1329 (TRX-1103; GAP-MOD10-74; MOD-05 rule 12, MOD-09 rule 25). A paid-days credit
// (`billing_credits`) recorded while the member had no paid plan waits: `apply_billing_credit()`
// (0127) has nothing to extend and leaves it unapplied. `billing.sync` applies a member's waiting
// credits once an event it applied leaves them with an active (not trialing) Premium or Gold
// subscription, whichever provider or path started it. `apply_billing_credit()` locks each credit,
// returns at once for one already applied and runs credits back to back as `restriction_credit`
// grants of the member's plan, so a retried event or a later renewal grants nothing twice.
// Coordinator (30 Dec 2026): a credit failure never blocks the paid plan. The credits are applied
// under a savepoint; if that fails it is rolled back, the credits keep waiting, the event commits
// as usual and the caller raises one alert for the member. The member's next applied event tries
// again.

type Tx = postgres.TransactionSql;

export type CreditsOutcome = { applied: number } | { failed: string };

/** Applies the member's waiting credits when they now hold an active paid plan. */
export const applyWaitingCredits = async (tx: Tx, member: string): Promise<CreditsOutcome> => {
  const [paid] = await tx<{ one: number }[]>`
    SELECT 1 AS one FROM subscriptions
     WHERE user_id = ${member}::uuid AND status = 'active' AND plan_code IN ('premium', 'gold')
     LIMIT 1`;
  if (!paid) return { applied: 0 };
  const waiting = await tx<{ id: string }[]>`
    SELECT id::text AS id FROM billing_credits
     WHERE user_id = ${member}::uuid AND applied_at IS NULL
     ORDER BY created_at, id`;
  if (waiting.length === 0) return { applied: 0 };
  try {
    return await tx.savepoint(async (sp) => {
      let applied = 0;
      for (const credit of waiting) {
        const [done] = await sp<{ ok: boolean }[]>`
          SELECT apply_billing_credit(${credit.id}::uuid) AS ok`;
        if (done?.ok) applied += 1;
      }
      return { applied };
    });
  } catch (error) {
    const code = (error as { code?: string }).code ?? (error as Error).name ?? 'error';
    return { failed: code };
  }
};
