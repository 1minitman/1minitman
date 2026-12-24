import { auditChainBounds, walkAuditChain } from '@1minitman/db';
import type { Sql, TransactionSql } from 'postgres';
import { z } from 'zod';

// The launch-state audit of MOD-19-QA-06 (P-0971, TRX-746): the checks of MOD-19 section 3.1 and
// the exit gate that a database can answer. The owner runs it against production with a list of
// expectations they confirm (`--expect`); nothing production-specific is written here. Every read
// runs in one READ ONLY transaction (`runLaunchAudit`), so the audit cannot write whatever login
// it is given. The entry point is ../launch-audit.ts.

export interface AuditCheck {
  name: string;
  ok: boolean;
  /** What was seen: counts, codes and ids, never a name, email or secret. */
  detail: string;
}

/** The owner-confirmed production expectations (`launch-audit.expect.example.json`). */
export const LaunchExpectationsSchema = z
  .object({
    markets: z
      .object({
        /** `CC:City` of each live city, e.g. `NG:Lagos`. */
        live: z.array(z.string().regex(/^[A-Z]{2}:.+$/)).min(1),
        /** Countries whose other shown cities are all `beta`. */
        beta: z.array(z.string().regex(/^[A-Z]{2}$/)),
        /** The status of every other shown city. */
        otherwise: z.enum(['beta', 'waitlist']),
      })
      .strict(),
    /** Feature flags that must be off at launch (MOD-19 section 2, "Deferred"). */
    flagsOff: z.array(z.string().min(1)),
  })
  .strict();
export type LaunchExpectations = z.infer<typeof LaunchExpectationsSchema>;

/** At most this many ids are shown for a failing check. */
const SHOWN = 5;
const sample = (ids: string[]) =>
  ids.slice(0, SHOWN).join(', ') + (ids.length > SHOWN ? `, … (${ids.length})` : '');

/**
 * A check whose read is refused (the login cannot see the object) fails; it does not crash. In a
 * transaction each check runs in its own savepoint, so one refusal does not abort the others.
 */
const guarded = async (
  name: string,
  sql: Sql,
  check: (sql: Sql) => Promise<AuditCheck>,
): Promise<AuditCheck> => {
  try {
    const tx = sql as unknown as Partial<TransactionSql>;
    return tx.savepoint
      ? ((await tx.savepoint((sp) => check(sp as unknown as Sql))) as AuditCheck)
      : await check(sql);
  } catch (error) {
    const code = (error as { code?: string }).code;
    return {
      name,
      ok: false,
      detail: code === '42501' ? 'cannot read (permission)' : `error ${code ?? 'unknown'}`,
    };
  }
};

export const roleDrift = (sql: Sql) =>
  guarded('v_role_drift is empty', sql, async (sql) => {
    const rows = await sql<{ user_id: string }[]>`SELECT user_id::text FROM v_role_drift`;
    return {
      name: 'v_role_drift is empty',
      ok: rows.length === 0,
      detail:
        rows.length === 0
          ? '0 members'
          : `${rows.length} members: ${sample(rows.map((r) => r.user_id))}`,
    };
  });

export const adminMfaGaps = (sql: Sql) =>
  guarded('v_admin_mfa_gaps is empty', sql, async (sql) => {
    const rows = await sql<{ admin_id: string }[]>`SELECT admin_id::text FROM v_admin_mfa_gaps`;
    return {
      name: 'v_admin_mfa_gaps is empty',
      ok: rows.length === 0,
      detail:
        rows.length === 0
          ? '0 admins'
          : `${rows.length} admins: ${sample(rows.map((r) => r.admin_id))}`,
    };
  });

/** No price on sale now carries a `TBD:` placeholder product id ([OD-08], [OD-12]). */
export const placeholderProductIds = (sql: Sql) =>
  guarded('no TBD: product id on anything sold', sql, async (sql) => {
    const rows = await sql<{ code: string; provider: string }[]>`
      SELECT p.code, pr.provider::text AS provider
        FROM prices pr JOIN products p ON p.id = pr.product_id
       WHERE pr.is_active AND p.is_active
         AND pr.valid_from <= now() AND (pr.valid_to IS NULL OR pr.valid_to > now())
         AND starts_with(pr.provider_product_id, 'TBD:')
       ORDER BY p.code, pr.provider`;
    return {
      name: 'no TBD: product id on anything sold',
      ok: rows.length === 0,
      detail:
        rows.length === 0
          ? '0 prices'
          : `${rows.length} prices: ${sample(rows.map((r) => `${r.code}/${r.provider}`))}`,
    };
  });

/**
 * Every country with a live or beta city has its emergency number set and verified by an admin
 * (MOD-19 section 3.1; beta cities have invited members: coordinator, 24 Dec 2026).
 */
export const emergencyNumbers = (sql: Sql) =>
  guarded('emergency numbers verified where members are', sql, async (sql) => {
    const rows = await sql<{ iso2: string; number: boolean; verified: boolean }[]>`
      SELECT c.iso2::text AS iso2, c.emergency_number IS NOT NULL AS number,
             c.emergency_number_verified_at IS NOT NULL AS verified
        FROM countries c
       WHERE EXISTS (SELECT 1 FROM cities ci
                      WHERE ci.country = c.iso2 AND ci.market_status IN ('live', 'beta'))
       ORDER BY c.iso2`;
    const bad = rows.filter((r) => !r.number || !r.verified);
    return {
      name: 'emergency numbers verified where members are',
      ok: rows.length > 0 && bad.length === 0,
      detail:
        rows.length === 0
          ? 'no live or beta market'
          : bad.length === 0
            ? `${rows.length} countries verified: ${sample(rows.map((r) => r.iso2))}`
            : `not verified: ${sample(bad.map((r) => `${r.iso2}${r.number ? '' : ' (no number)'}`))}`,
    };
  });

/** The whole audit chain verifies: the walk `audit.verify_chain` runs, recording nothing. */
export const auditChain = (sql: Sql) =>
  guarded('the audit chain verifies', sql, async (sql) => {
    const bounds = await auditChainBounds(sql);
    const walk = await walkAuditChain(sql, {
      afterSeq: '-1',
      maxSeq: bounds.maxSeq,
      previousHash: null,
    });
    const [last] = await sql<{ result: string | null; age_hours: string | null }[]>`
      SELECT result, round(extract(epoch FROM now() - finished_at) / 3600)::text AS age_hours
        FROM admin_audit_chain_runs WHERE finished_at IS NOT NULL
       ORDER BY finished_at DESC LIMIT 1`;
    const job = last
      ? `last job run ${last.result ?? 'unknown'}, ${last.age_hours} h ago`
      : 'no job run yet';
    const problems = [
      ...(walk.firstBad ? [`breaks at chain_seq ${walk.firstBad.chainSeq}`] : []),
      ...(bounds.nullChainSeqRows > 0 ? [`${bounds.nullChainSeqRows} rows with no chain_seq`] : []),
    ];
    return {
      name: 'the audit chain verifies',
      ok: problems.length === 0,
      detail: `${problems.length === 0 ? `${walk.rowsChecked} rows ok` : problems.join('; ')}; ${job}`,
    };
  });

/** Market states equal the owner's list ([OD-09]); cities with no state are not shown. */
export const marketStates = (sql: Sql, expected: LaunchExpectations['markets']) =>
  guarded('market states as confirmed', sql, async (sql) => {
    const rows = await sql<{ city: string; country: string; status: string }[]>`
      SELECT country::text || ':' || name AS city, country::text AS country, market_status AS status
        FROM cities WHERE market_status IS NOT NULL ORDER BY country, name`;
    const live = new Set(expected.live);
    const beta = new Set(expected.beta);
    const want = (row: (typeof rows)[number]) =>
      live.has(row.city) ? 'live' : beta.has(row.country) ? 'beta' : expected.otherwise;
    const wrong = rows.filter((row) => row.status !== want(row));
    const missing = expected.live.filter((city) => !rows.some((row) => row.city === city));
    const problems = [
      ...wrong.map((row) => `${row.city} is ${row.status}, expected ${want(row)}`),
      ...missing.map((city) => `${city} not found`),
    ];
    return {
      name: 'market states as confirmed',
      ok: problems.length === 0,
      detail:
        problems.length === 0
          ? `${rows.length} cities; live: ${expected.live.join(', ')}`
          : sample(problems),
    };
  });

/** The deferred switches are off (MOD-19 section 2). A flag that does not exist fails. */
export const deferredFlags = (sql: Sql, flagsOff: string[]) =>
  guarded('deferred switches off', sql, async (sql) => {
    const rows = await sql<{ key: string; enabled: boolean }[]>`
      SELECT key, enabled FROM feature_flags WHERE key = ANY(${flagsOff}::text[])`;
    const on = rows.filter((row) => row.enabled).map((row) => `${row.key} on`);
    const missing = flagsOff
      .filter((key) => !rows.some((row) => row.key === key))
      .map((key) => `${key} missing`);
    const problems = [...on, ...missing];
    return {
      name: 'deferred switches off',
      ok: problems.length === 0,
      detail: problems.length === 0 ? `${flagsOff.length} off` : problems.join(', '),
    };
  });

/**
 * `fn` in one READ ONLY, REPEATABLE READ transaction: one snapshot, and PostgreSQL refuses any
 * write (25006) whatever the login may do.
 */
export const readOnly = async <T>(sql: Sql, fn: (reader: Sql) => Promise<T>): Promise<T> =>
  (await sql.begin('isolation level repeatable read read only', (tx) =>
    fn(tx as unknown as Sql),
  )) as T;

/** Every check, one after another (a transaction runs one statement at a time). */
export const auditChecks = async (sql: Sql, expected: LaunchExpectations) => {
  const results: AuditCheck[] = [];
  for (const check of [
    () => roleDrift(sql),
    () => adminMfaGaps(sql),
    () => placeholderProductIds(sql),
    () => emergencyNumbers(sql),
    () => auditChain(sql),
    () => marketStates(sql, expected.markets),
    () => deferredFlags(sql, expected.flagsOff),
  ]) {
    results.push(await check());
  }
  return results;
};

/** The audit: every check, read-only. */
export const runLaunchAudit = (sql: Sql, expected: LaunchExpectations): Promise<AuditCheck[]> =>
  readOnly(sql, (reader) => auditChecks(reader, expected));
