import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0188_network_security_accepted_gaps.sql (MOD-17-DB-01, P-0594; TRX-379): the
// A32 job schedules (ruling R20; GAP-MOD17-12), the approval of a responded detection kept by a
// RESTRICT key (GAP-MOD17-10, TRX-288), the A32 grants of roles.sql (plan §4.4), and incident refs
// past SI-9999 (GAP-MOD01-33, coordinator 16 Dec 2026). Every written row is in a transaction rolled
// back; the incident sequence, which a rollback does not restore, is put back when no one else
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

/** 'ok', or the SQLSTATE the statement failed with (inside a savepoint, so the test goes on). */
const state = async (tx: Tx, run: (sp: Tx) => PromiseLike<unknown>) => {
  try {
    await tx.savepoint((sp) => run(sp as Tx));
    return 'ok';
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
};

const approval = async (tx: Tx) => {
  const [admin] = await tx<{ id: string }[]>`
    INSERT INTO admin_users (email, full_name, display_name)
    VALUES (${`a0188-${crypto.randomUUID()}@example.invalid`}, 'Synthetic Admin', 'Synthetic')
    RETURNING id::text`;
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO admin_approvals (permission_key, action, target_type, reason, requested_by)
    VALUES ('security.ip_lists', 'test.0188', 'ip_access_rule', 'Synthetic approval', ${admin!.id})
    RETURNING id::text`;
  return row!.id;
};

const detection = async (tx: Tx, status: 'open' | 'responded', approvalId: string | null) => {
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO security_detections (rule_key, subject_kind, subject_value, window_start,
                                     window_end, status, response_approval_id, resolved_at)
    VALUES ('credential_stuffing', 'ip_prefix', ${`198.51.100.0/24-${crypto.randomUUID()}`},
            now() - interval '5 minutes', now(), ${status}, ${approvalId},
            CASE WHEN ${status} = 'open' THEN NULL ELSE now() END)
    RETURNING id::text`;
  return row!.id;
};

describe.skipIf(!ready)('migration 0188: what MOD-17 rulings accept', () => {
  test('R20 (GAP-MOD17-12): the four A32 jobs carry their cron (UTC), flags unchanged', async () => {
    const rows = await owner<
      {
        name: string;
        cron: string | null;
        module: string;
        run_now: boolean;
        destructive: boolean;
      }[]
    >`
      SELECT name, cron, module, run_now_allowed AS run_now, is_destructive AS destructive
        FROM worker_jobs
       WHERE name IN ('security.detect', 'ip_rules.sync', 'edge.import', 'ip_rollups.purge')
       ORDER BY name`;
    expect(rows.map((row) => ({ ...row }))).toEqual([
      {
        name: 'edge.import',
        cron: '*/15 * * * *',
        module: 'A32',
        run_now: true,
        destructive: false,
      },
      {
        name: 'ip_rollups.purge',
        cron: '40 3 * * *',
        module: 'A32',
        run_now: false,
        destructive: true,
      },
      {
        name: 'ip_rules.sync',
        cron: '*/5 * * * *',
        module: 'A32',
        run_now: true,
        destructive: false,
      },
      {
        name: 'security.detect',
        cron: '* * * * *',
        module: 'A32',
        run_now: false,
        destructive: false,
      },
    ]);
  });

  test('GAP-MOD17-10: the key is RESTRICT, validated, and the only one on the column', async () => {
    const keys = await owner<{ name: string; on_delete: string; validated: boolean }[]>`
      SELECT c.conname AS name, c.confdeltype AS on_delete, c.convalidated AS validated
        FROM pg_constraint c
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
       WHERE c.conrelid = 'security_detections'::regclass AND c.contype = 'f'
         AND a.attname = 'response_approval_id'`;
    expect(keys.map((key) => ({ ...key }))).toEqual([
      { name: 'security_detections_response_approval_id_fkey', on_delete: 'r', validated: true },
    ]);
  });

  test("GAP-MOD17-10: a responded detection's approval cannot be deleted; a free one can", async () => {
    const outcome = await rolledBack(async (tx) => {
      const held = await approval(tx);
      const responded = await detection(tx, 'responded', held);
      const refused = await state(tx, (sp) => sp`DELETE FROM admin_approvals WHERE id = ${held}`);
      const [kept] = await tx<{ approval: string | null; status: string }[]>`
        SELECT response_approval_id::text AS approval, status FROM security_detections
         WHERE id = ${responded}`;
      // Once the detection is gone (13-month retention), the approval may go too.
      await tx`DELETE FROM security_detections WHERE id = ${responded}`;
      const afterwards = await state(
        tx,
        (sp) => sp`DELETE FROM admin_approvals WHERE id = ${held}`,
      );
      const free = await approval(tx);
      const unlinked = await state(tx, (sp) => sp`DELETE FROM admin_approvals WHERE id = ${free}`);
      // The CHECK still holds: a detection cannot be `responded` without its approval.
      const bare = await state(tx, (sp) => detection(sp, 'responded', null));
      const open = await state(tx, (sp) => detection(sp, 'open', null));
      return { refused, kept: { ...kept }, afterwards, unlinked, bare, open };
    });
    expect(outcome).toEqual({
      refused: '23503',
      kept: { approval: expect.any(String), status: 'responded' },
      afterwards: 'ok',
      unlinked: 'ok',
      bare: '23514',
      open: 'ok',
    });
  });

  test('roles.sql (plan §4.4): the member API reads IP rules and upserts IP rollups, nothing more of A32', async () => {
    const tables = [
      'ip_access_rules',
      'api_request_ip_rollups',
      'api_request_ip_rollups_default',
      'security_detections',
      'security_incidents',
      'edge_security_events',
      'edge_security_events_default',
    ];
    const held = await owner<{ role: string; tbl: string; privilege: string }[]>`
      SELECT r.role, t.tbl, p.privilege
        FROM (VALUES ('app_api'), ('app_admin_api'), ('app_worker')) r(role),
             unnest(${tables}::text[]) t(tbl),
             (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE')) p(privilege)
       WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r.role)
         AND has_table_privilege(r.role, t.tbl, p.privilege)`;
    const of = (role: string) =>
      Object.fromEntries(
        tables.map((table) => [
          table,
          held
            .filter((h) => h.role === role && h.tbl === table)
            .map((h) => h.privilege)
            .sort(),
        ]),
      );
    // No table privilege: the member API holds column grants on the IP rules and rollups only
    // (P-0595, GAP-MOD17-13; proved in network-member-grants.test.ts).
    expect(of('app_api')).toEqual({
      ip_access_rules: [],
      api_request_ip_rollups: [],
      api_request_ip_rollups_default: [],
      security_detections: [],
      security_incidents: [],
      edge_security_events: [],
      edge_security_events_default: [],
    });
    const all = ['DELETE', 'INSERT', 'SELECT', 'UPDATE'];
    for (const role of ['app_admin_api', 'app_worker']) {
      expect(of(role)).toEqual(Object.fromEntries(tables.map((table) => [table, all])));
    }
    const [sequence] = await owner<{ api: boolean; admin: boolean; worker: boolean }[]>`
      SELECT has_sequence_privilege('app_api', 'security_incident_ref_seq', 'USAGE') AS api,
             has_sequence_privilege('app_admin_api', 'security_incident_ref_seq', 'USAGE') AS admin,
             has_sequence_privilege('app_worker', 'security_incident_ref_seq', 'USAGE') AS worker`;
    expect({ ...sequence }).toEqual({ api: false, admin: true, worker: true });
  });

  test('GAP-MOD01-33: refs are at least four digits and never cut', async () => {
    const [refs] = await owner<Record<string, string>[]>`
      SELECT security_incident_ref(1) AS "1", security_incident_ref(42) AS "42",
             security_incident_ref(9999) AS "9999", security_incident_ref(10000) AS "10000",
             security_incident_ref(100000) AS "100000", security_incident_ref(1234567) AS "1234567"`;
    expect({ ...refs }).toEqual({
      '1': 'SI-0001',
      '42': 'SI-0042',
      '9999': 'SI-9999',
      '10000': 'SI-10000',
      '100000': 'SI-100000',
      '1234567': 'SI-1234567',
    });
    // Below 10,000 the old default wrote the same text; above it no two numbers share a ref.
    const [counts] = await owner<{ changed: number; refs: number; distinct: number }[]>`
      SELECT count(*) FILTER (WHERE n < 10000
                                AND security_incident_ref(n) <> 'SI-' || lpad(n::text, 4, '0'))::int AS changed,
             count(*)::int AS refs, count(DISTINCT security_incident_ref(n))::int AS "distinct"
        FROM generate_series(1::bigint, 200000::bigint) AS n`;
    expect({ ...counts }).toEqual({ changed: 0, refs: 200000, distinct: 200000 });
    const [column] = await owner<{ expr: string }[]>`
      SELECT pg_get_expr(d.adbin, d.adrelid) AS expr
        FROM pg_attrdef d
        JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
       WHERE d.adrelid = 'security_incidents'::regclass AND a.attname = 'public_ref'`;
    expect(column?.expr).toBe(
      "security_incident_ref(nextval('security_incident_ref_seq'::regclass))",
    );
  });

  test('GAP-MOD01-33: existing refs keep their text and are still found', async () => {
    // Every four-digit ref on record is what the new rule writes for its number.
    const [drift] = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM security_incidents
       WHERE public_ref ~ '^SI-[0-9]{4}$'
         AND public_ref <> security_incident_ref(substr(public_ref, 4)::bigint)`;
    expect(drift?.n).toBe(0);
    // An old-format ref (the sequence never issues 0) is stored and looked up as written.
    const found = await rolledBack(async (tx) => {
      await tx`INSERT INTO security_incidents (title, severity, category, public_ref)
               VALUES ('Synthetic old-format ref', 4, 'other', 'SI-0000')`;
      const [row] = await tx<{ ref: string }[]>`
        SELECT public_ref AS ref FROM security_incidents WHERE public_ref = 'SI-0000'`;
      return row?.ref;
    });
    expect(found).toBe('SI-0000');
  });

  test('GAP-MOD01-33: the 10,000th and 100,000th incidents get unique refs from the sequence', async () => {
    const [before] = await owner<{ last: string; called: boolean }[]>`
      SELECT last_value::text AS last, is_called AS called FROM security_incident_ref_seq`;
    let ours = '';
    try {
      const made = await rolledBack(async (tx) => {
        const next = async (from: number) => {
          await tx`SELECT setval('security_incident_ref_seq', ${from})`;
          const [row] = await tx<{ ref: string; n: string }[]>`
            INSERT INTO security_incidents (title, severity, category)
            VALUES ('Synthetic numbering check', 4, 'other')
            RETURNING public_ref AS ref, currval('security_incident_ref_seq')::text AS n`;
          return row!;
        };
        const tenThousandth = await next(9999);
        const hundredThousandth = await next(99999);
        ours = hundredThousandth.n;
        const [clash] = await tx<{ n: number }[]>`
          SELECT count(*)::int AS n FROM security_incidents
           WHERE public_ref IN (${tenThousandth.ref}, ${hundredThousandth.ref})`;
        return { tenThousandth, hundredThousandth, rows: clash!.n };
      });
      // Another suite may take a number between setval and the insert: the ref follows the number.
      expect(made.tenThousandth.ref).toBe(`SI-${made.tenThousandth.n}`);
      expect(made.hundredThousandth.ref).toBe(`SI-${made.hundredThousandth.n}`);
      expect(Number(made.tenThousandth.n)).toBeGreaterThanOrEqual(10000);
      expect(Number(made.hundredThousandth.n)).toBeGreaterThanOrEqual(100000);
      expect(made.rows).toBe(2);
    } finally {
      // setval is not rolled back: put the sequence back unless someone has used it since.
      await owner`
        SELECT setval('security_incident_ref_seq', ${before!.last}::bigint, ${before!.called})
         WHERE (SELECT last_value::text FROM security_incident_ref_seq) = ${ours}`;
    }
  });
});
