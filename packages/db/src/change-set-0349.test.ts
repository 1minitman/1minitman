import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0349_legal_hold_ref_width.sql (P-1291, TRX-1065; GAP-MOD16-69): legal hold refs
// past LH-999, as 0188 did for incident refs (GAP-MOD01-33). Every written row is in a transaction
// rolled back; the hold sequence, which a rollback does not restore, is put back when no one else
// moved it meanwhile.
const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

class Rollback<T> extends Error {
  constructor(readonly value: T) {
    super('roll back the test rows');
  }
}
type Tx = postgres.TransactionSql;
/** Runs `fn` in a transaction, rolls it back and returns what `fn` returned. */
const rolledBack = <T>(fn: (tx: Tx) => Promise<T>): Promise<T> =>
  owner
    .begin(async (tx) => {
      throw new Rollback(await fn(tx));
    })
    .then(
      () => undefined as T,
      (e: unknown) => {
        if (e instanceof Rollback) return e.value as T;
        throw e;
      },
    );

/** A hold on a synthetic member, by a synthetic admin, inside `tx`. */
const hold = async (tx: Tx, ref?: string) => {
  const [admin] = await tx<{ id: string }[]>`
    INSERT INTO admin_users (email, full_name, display_name)
    VALUES (${`a0349-${crypto.randomUUID()}@example.invalid`}, 'Synthetic Admin', 'Synthetic')
    RETURNING id::text`;
  const [row] = await tx<{ ref: string; n: string }[]>`
    INSERT INTO legal_holds (scope_kind, scope_id, reason, requested_by, review_at
                             ${ref ? tx`, public_ref` : tx``})
    VALUES ('user', ${crypto.randomUUID()}, 'Synthetic numbering check', ${admin!.id},
            now() + interval '30 days' ${ref ? tx`, ${ref}` : tx``})
    RETURNING public_ref AS ref,
              ${ref ? tx`NULL` : tx`currval('legal_hold_ref_seq')`}::text AS n`;
  return row!;
};

describe.skipIf(!ready)('migration 0349: legal hold refs past LH-999 (GAP-MOD16-69)', () => {
  test('refs are at least three digits and never cut', async () => {
    const [refs] = await owner<Record<string, string>[]>`
      SELECT legal_hold_ref(1) AS "1", legal_hold_ref(42) AS "42", legal_hold_ref(999) AS "999",
             legal_hold_ref(1000) AS "1000", legal_hold_ref(10000) AS "10000",
             legal_hold_ref(1234567) AS "1234567"`;
    expect({ ...refs }).toEqual({
      '1': 'LH-001',
      '42': 'LH-042',
      '999': 'LH-999',
      '1000': 'LH-1000',
      '10000': 'LH-10000',
      '1234567': 'LH-1234567',
    });
    // Below 1,000 the old default wrote the same text; above it no two numbers share a ref.
    const [counts] = await owner<{ changed: number; refs: number; distinct: number }[]>`
      SELECT count(*) FILTER (WHERE n < 1000
                                AND legal_hold_ref(n) <> 'LH-' || lpad(n::text, 3, '0'))::int AS changed,
             count(*)::int AS refs, count(DISTINCT legal_hold_ref(n))::int AS "distinct"
        FROM generate_series(1::bigint, 200000::bigint) AS n`;
    expect({ ...counts }).toEqual({ changed: 0, refs: 200000, distinct: 200000 });
    const [column] = await owner<{ expr: string }[]>`
      SELECT pg_get_expr(d.adbin, d.adrelid) AS expr
        FROM pg_attrdef d
        JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
       WHERE d.adrelid = 'legal_holds'::regclass AND a.attname = 'public_ref'`;
    expect(column?.expr).toBe("legal_hold_ref(nextval('legal_hold_ref_seq'::regclass))");
  });

  test('not executable by PUBLIC; the three app logins may run it (a default runs as the inserter)', async () => {
    const [grants] = await owner<Record<string, boolean>[]>`
      SELECT has_function_privilege('public', 'legal_hold_ref(bigint)', 'EXECUTE') AS public,
             has_function_privilege('app_api', 'legal_hold_ref(bigint)', 'EXECUTE') AS api,
             has_function_privilege('app_admin_api', 'legal_hold_ref(bigint)', 'EXECUTE') AS admin,
             has_function_privilege('app_worker', 'legal_hold_ref(bigint)', 'EXECUTE') AS worker`;
    expect({ ...grants }).toEqual({ public: false, api: true, admin: true, worker: true });
  });

  test('existing refs keep their text and are still found', async () => {
    // Every three-digit ref on record is what the new rule writes for its number.
    const [drift] = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM legal_holds
       WHERE public_ref ~ '^LH-[0-9]{3}$'
         AND public_ref <> legal_hold_ref(substr(public_ref, 4)::bigint)`;
    expect(drift?.n).toBe(0);
    // An old-format ref (the sequence never issues 0) is stored and looked up as written.
    const found = await rolledBack(async (tx) => {
      await hold(tx, 'LH-000');
      const [row] = await tx<{ ref: string }[]>`
        SELECT public_ref AS ref FROM legal_holds WHERE public_ref = 'LH-000'`;
      return row?.ref;
    });
    expect(found).toBe('LH-000');
  });

  test('the 1,000th and 10,000th holds get unique refs from the sequence', async () => {
    const [before] = await owner<{ last: string; called: boolean }[]>`
      SELECT last_value::text AS last, is_called AS called FROM legal_hold_ref_seq`;
    let ours = '';
    try {
      const made = await rolledBack(async (tx) => {
        const next = async (from: number) => {
          await tx`SELECT setval('legal_hold_ref_seq', ${from})`;
          return hold(tx);
        };
        // Hold 100 first: before the fix, hold 1,000's 'LH-100' clashed with it.
        const hundredth = await next(99);
        const thousandth = await next(999);
        const tenThousandth = await next(9999);
        ours = tenThousandth.n;
        const [rows] = await tx<{ n: number }[]>`
          SELECT count(*)::int AS n FROM legal_holds
           WHERE public_ref IN (${hundredth.ref}, ${thousandth.ref}, ${tenThousandth.ref})`;
        return { hundredth, thousandth, tenThousandth, rows: rows!.n };
      });
      // Another suite may take a number between setval and the insert: the ref follows the number.
      for (const row of [made.hundredth, made.thousandth, made.tenThousandth]) {
        expect(row.ref).toBe(`LH-${row.n.padStart(3, '0')}`);
      }
      expect(Number(made.thousandth.n)).toBeGreaterThanOrEqual(1000);
      expect(Number(made.tenThousandth.n)).toBeGreaterThanOrEqual(10000);
      expect(made.rows).toBe(3);
    } finally {
      // setval is not rolled back: put the sequence back unless someone has used it since.
      await owner`
        SELECT setval('legal_hold_ref_seq', ${before!.last}::bigint, ${before!.called})
         WHERE (SELECT last_value::text FROM legal_hold_ref_seq) = ${ours}`;
    }
  });
});
